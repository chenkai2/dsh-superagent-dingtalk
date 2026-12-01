/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rmdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, TicketProject,
  Trigger } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { runAsWorker, sameDirectory, verifyDirectory } from '../infra/environment.ts'
import { isChinese } from '../infra/text.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { worktreePath, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'
import { gitRunner, Worktrees, WorkspaceError } from './worktrees.ts'

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
/**
 * The DSH Session of a Ticket's worker. It carries the Ticket's `sessionEpoch`, because DSH fixes a Session's working directory
 * when it is created: a Session made before the directory moved would run in the old one, so a move gives the next run an id of
 * its own rather than resuming that Session.
 * @param ticket - The Ticket, whose execution record names the epoch.
 * @returns The worker Session id.
 */
export const workerSessionId = (ticket: Pick<Ticket, 'id' | 'execution'>): string =>
  `worker-${ticket.id}${ticket.execution?.sessionEpoch ? `-e${ticket.execution.sessionEpoch}` : ''}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
/**
 * The Ticket a worker Session id belongs to, without the epoch a move appended.
 * @param sessionId - A Session id.
 * @returns The Ticket id, or `undefined` when the Session is not a worker's.
 */
export const ticketOfSession = (sessionId: string): string | undefined =>
  /^worker-(.+?)(?:-e\d+)?$/.exec(sessionId)?.[1]
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How often worktrees no open ticket uses are swept: at startup, then this often, since a ticket's end only starts the wait. */
const SWEEP_INTERVAL_MS = 6 * 3600_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** How many stored Sessions one launch may step over before it accepts the id it reached: each exists only for one directory. */
const MAX_SESSION_BUMPS = 32
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
/**
 * Internal error thrown when a ticket's workspace cannot be prepared, such as a worktree that cannot be created or a
 * directory that belongs to another ticket. Like `PrepareFailed` it fails the ticket at once instead of retrying: the
 * directory is the reason, and an automatic retry would find the same one.
 */
class WorkspaceFailed extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs, and the interruption notice it owes a conversation. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted' | 'reply'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds' | 'directory'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  /**
   * Resolves the project `ticket` works in when the ticket records none, such as for a ticket accepted before projects
   * were recorded; the project index supplies it. Without it a ticket's own `project` decides, and none keeps the ticket
   * in an empty directory.
   */
  project?(ticket: Ticket): TicketProject | undefined
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to the rule scope, which is a small internal change or the repository
 * administration the matched rule names; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is either a small change '
    + 'internal to one module or the repository administration the accepted rule names. If it requires public-interface or behavior changes, new '
    + 'interaction, product decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  // A project's Ticket reads the whole project and writes only in its own worktree: the Session starts in the main copy, so the
  // worker sees the code it must judge, and every write lands under `.worktrees`, where the cleanup and the checks look.
  const writeRoot = ticket.project ? worktreePath(stateDir, name, ticket.project) : undefined
  const directory = ticket.project?.path ?? worktreePath(stateDir, name)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text. Where the work goes and
  // the branch it must come from come first: a message cut at the inline limit would otherwise lose them, and a worker that
  // forgets the branch reports ready with its commits left in a detached worktree.
  // A Ticket without a Project works as it always did: an empty directory its worker may fill, and no worktree to bind.
  const project = ticket.project
    ? `Project: ${ticket.project.name} at ${ticket.project.path}. Your working directory is that project root, and it is READ-ONLY: read and search it freely, never edit, add, commit or build there.\n`
      + `Do every write — edits, git add and git commit, build output — in this ticket's worktree at ${writeRoot}; the main copy's git status is checked when you report ready, and changes left there fail the ticket.\n`
      + `Before your first commit run: git -C ${writeRoot} switch -c agent/$DSH_SUPERAGENT_NAME 2>/dev/null || git -C ${writeRoot} switch agent/$DSH_SUPERAGENT_NAME`
      + ' — an existing branch is normal (retry, resume, rebuilt worktree); the pull request comes from it.\n'
    : ''
  const rest = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  const assignment = `${project}${rest}`.trim()
  // A project's ticket works in that project's own `.worktrees` directory, so its checkout sits with the repository it belongs
  // to; a ticket without a project gets an empty directory in the state directory's worktrees root.
  return { name, directory, ...(writeRoot ? { writeRoot } : {}), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped: the host tells the conversation the ticket ended, so write the summary\'s first line as what the person '
  + 'should read. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/**
 * The notice a person reads in the conversation their ticket started in, in the language of the message that started it as
 * `isChinese` decides. It names the interruption no result will explain, and says the queued work continues on the next
 * start, so neither is left to guesswork. Neither the reply that stops it nor a delivery time is promised: a person's words
 * reach the worker, and the main Session decides a stop, while a stop leaves the notice for the next start.
 */
function stoppedNotice(request: string): string {
  return isChinese(request)
    ? '这条工单被主机重启打断：本次没有产出结果。重启后会自动继续；需要停止就回复「取消」。'
    : 'This ticket was interrupted by the host restart: this run produced no result. The work continues automatically after the restart; reply cancel if you want it stopped.'
}
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** The cleanups of tickets' directories that run, by ticket, which a launch of the ticket waits for. */
  private readonly cleaning = new Map<string, Promise<void>>()
  /** The stored Sessions' Ticket ids and directories, read before each cleanup decision (see `refreshSessions`). */
  private sessions: { tickets: Set<string>; directories: Set<string> } | undefined
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** The timers of workers that go on after a passing failure, and of the worktree sweeps, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** The worktrees tickets work in: created before a worker starts, and removed once nothing needs them. */
  private readonly worktrees: Worktrees
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.worktrees = new Worktrees({ stateDir: host.machine.stateDir, run: gitRunner(host.context.subprocess, host.machine.stateDir),
      log: message => host.context.logger.warn('%s', message), kept: (directory, ticket) => this.keepDirectory(directory, ticket) })
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /**
   * The Session a Ticket's worker runs in: the one its id names, unless that Session was created in another directory. DSH fixes
   * a Session's working directory at creation, so resuming one made for a path the Ticket no longer works in would run the worker
   * somewhere else. The directory decides, not the epoch: a Ticket that moved under a version which recorded no epoch kept its id,
   * and only the Session's own directory can say it is out of date.
   * @param ticket - The Ticket about to run.
   * @returns The Ticket, with a moved epoch recorded when it needed one, and the Session id that goes with it.
   */
  private async sessionFor(ticket: Ticket): Promise<{ ticket: Ticket; sessionId: string }> {
    const directory = ticket.execution?.directory
    let current = ticket
    let sessionId = workerSessionId(current)
    for (let bump = 0; directory && bump < MAX_SESSION_BUMPS; bump++) {
      const cwd = await this.host.sessions.directory(sessionId)
      // A Session that records no directory says nothing against this one, and no Session at all is the ordinary first run.
      if (cwd === undefined || sameDirectory(cwd, directory)) break
      const previous = sessionId
      current = { ...current, execution: { ...current.execution!, sessionEpoch: (current.execution?.sessionEpoch ?? 0) + 1 } }
      this.host.store.tickets.save(current)
      sessionId = workerSessionId(current)
      this.host.context.logger.warn('dsh-superagent moved ticket %s to Session %s: %s was created in %s, and the ticket works in %s',
        ticket.id, sessionId, previous, cwd, directory)
    }
    return { ticket: current, sessionId }
  }
  /**
   * The managed directory a Ticket worked in before it moved to its Project: `<stateDir>/worktrees/<name>` under the worktrees
   * root, which the move replaced with the Project's own `.worktrees` directory.
   * @param ticket - The Ticket whose record names the directory it works in now.
   * @returns The path, or `undefined` when the Ticket has no Project or still works there.
   */
  private legacyDirectory(ticket: Ticket): string | undefined {
    const execution = ticket.execution
    if (!execution?.name || !ticket.project) return undefined
    const neutral = worktreePath(this.host.machine.stateDir, execution.name)
    const current = [execution.directory, execution.writeRoot].filter((path): path is string => !!path)
    return current.some(path => sameDirectory(path, neutral)) ? undefined : neutral
  }
  /**
   * Clears a directory the Ticket no longer works in instead of maintaining it: only the current directory and worktree are ever
   * created, and an empty leftover goes. One that holds work stays where it is, logged, so a leftover is visible rather than
   * silently kept — and never mistaken for the directory the Ticket works in.
   * @param ticket - The Ticket whose leftover directory is released.
   */
  private async releaseLegacy(ticket: Ticket): Promise<void> {
    const legacy = this.legacyDirectory(ticket)
    // Only a directory this module creates, a direct child of the worktrees root, is ever removed.
    if (!legacy || !this.worktrees.owns(legacy) || !existsSync(legacy)) return
    const entries = await readdir(legacy).catch(() => ['?'])
    if (entries.length) {
      this.host.context.logger.warn('dsh-superagent left the legacy directory %s of ticket %s in place: the ticket works in %s now, '
        + 'and the leftover holds %d entries', legacy, ticket.id, ticket.execution?.directory ?? '', entries.length)
      return
    }
    // A directory removal, not a recursive delete: work that appeared meanwhile keeps it, and the next run reports it.
    await rmdir(legacy).catch(() => { /* Something is there now: the next run reports it as a leftover. */ })
  }
  /**
   * Makes sure the Ticket's directory exists before a worker Session runs in it again. A Ticket's end cleans its directory away,
   * and the Session that resumes afterwards would point at nothing: a project's worktree is rebuilt through the Worktrees' own
   * healing path, and a neutral directory is created empty. A launch needs none of this, because `prepareDirectory` runs there.
   * @throws WorkspaceError when a project's worktree cannot be rebuilt.
   */
  private async ensureDirectory(ticket: Ticket): Promise<void> {
    await this.releaseLegacy(ticket)
    const execution = ticket.execution
    const directory = execution?.directory ?? ''
    const writeRoot = execution?.writeRoot ?? directory
    // The Session's own directory is the project's main copy for a Ticket with a project: a missing one is reported, never
    // invented, because a directory created in its place would hide that the project moved.
    if (directory && !existsSync(directory)) {
      if (ticket.project) throw new WorkspaceError(`The project directory ${directory} of ${ticket.project.name} does not exist`)
      await mkdir(directory, { recursive: true })
    }
    // The worktree is what the cleanup removes, so a resume after it rebuilds it, through the same healing path a launch uses.
    if (writeRoot !== directory && !existsSync(writeRoot)) {
      if (!ticket.project) throw new WorkspaceError(`The ticket directory ${writeRoot} does not exist`)
      await this.worktrees.create(ticket.project, writeRoot)
      await mkdir(writeRoot, { recursive: true })
    }
  }
  /**
   * Prepares the directory a worker starts in: creates the project's worktree when the ticket has a project, runs the
   * configured prepare command for a directory that does not exist yet, then checks that the directory is this ticket's
   * to use and that its git configuration is one the agent's git may read.
   * @throws WorkspaceFailed when the directory holds another worktree or the worktree cannot be created.
   * @throws PrepareFailed, with the command's output, when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    await this.releaseLegacy(ticket)
    const execution = ticket.execution
    const directory = execution?.directory ?? ''
    const writeRoot = execution?.writeRoot ?? directory
    // A Ticket whose directory was frozen before worktrees moved keeps it, and no project is resolved for it: a worktree
    // built at that path would sit in the old work root, which the cleanup below the worktrees root never touches. Nor is one
    // resolved once the Ticket has launched, because the directory then holds whatever its worker put there.
    const resolvable = this.worktrees.owns(writeRoot, ticket.project) && !ticket.assignments.some(assignment => assignment.startedAt)
    const project = ticket.project ?? (resolvable ? this.host.project?.(ticket) : undefined)
    // A project's `.worktrees` directory sits inside the project, so it is hidden from that project's `git status` before the
    // directory that holds it exists.
    if (project) await this.worktrees.exclude(project)
    // A project's Session starts in the main copy, which has to be that project's own checkout and is never created here. A
    // Ticket woken from before project resolution keeps its old directory instead (see `adoptProject`), and that one is left as
    // it is: it is not the Project's checkout, and the worker is told where the code is.
    if (project && directory === project.path) await this.worktrees.verifyCheckout(directory, project)
    await mkdir(dirname(writeRoot), { recursive: true })
    const standing = await this.worktrees.standing(writeRoot, project)
      .catch((error: unknown) => { throw new WorkspaceFailed(`The ticket directory ${writeRoot} could not be inspected: ${String(error)}`) })
    // A directory that holds another worktree would mix this ticket's changes into that one's, so it is refused rather
    // than reset: only a path with nothing of its own is ever created over.
    if (standing.state === 'foreign') throw new WorkspaceFailed(`The ticket directory ${writeRoot} cannot be used: ${standing.why}`)
    if (standing.state === 'absent') {
      // With a project the worktree is the workspace: create it here, and fail the ticket rather than fall back to an
      // empty directory, where the worker would find none of the project's code.
      if (project) await this.worktrees.create(project, writeRoot)
      await this.prepareCommand(ticket, writeRoot, project)
      await mkdir(writeRoot, { recursive: true })
    }
    // Checked on every launch, not only when a directory was created: one that merely exists may be another ticket's
    // worktree, or what a failed attempt left behind.
    await this.worktrees.verify(writeRoot, project)
    await verifyDirectory(writeRoot, this.host.context.subprocess, this.host.lifetime)
  }
  /**
   * Runs the configured `executor.prepare` command in the ticket directory's parent with the ticket's execution
   * environment variables. A failure removes what the attempt left, so a retry prepares the directory again.
   */
  private async prepareCommand(ticket: Ticket, directory: string, project?: TicketProject): Promise<void> {
    const command = this.host.store.settings().executor.prepare.trim()
    if (!command) return
    const env = Object.fromEntries(this.host.environment(project ? { ...ticket, project } : ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        await this.worktrees.remove(directory, project).catch(() => { /* The next sweep reports what is left. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    this.slots.reserve(ticketId, 'launch')
    try { await this.launch(ticket, assignment); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed || error instanceof WorkspaceFailed) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    // A cleanup the ticket's end started finishes first, so the directory this delivery works in is not removed under it.
    await this.cleaned(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticket)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          await this.ensureDirectory(ticket)
          // Recreate the worker session if it was externally deleted.
          if (!this.host.context.agents.get(sessionId as SessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker')
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
      // The worktree goes here, outside the ending transaction: `tickets.end` runs inside it and cannot delete files, and
      // a rollback must leave the worktree the worker still has. A cleanup that fails is logged and keeps nothing waiting.
      this.clean(ticket.id)
    })
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticket: Pick<Ticket, 'id' | 'execution'>, reason: string, keepInbox = false): void {
    this.track(ticket.id, stopBackground(this.host.context, workerSessionId(ticket), reason, keepInbox))
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * Removes the directory of a ticket that ended, unless something about it is worth keeping. It runs after the ending
   * transaction and is tracked per ticket, so a launch of a resumed ticket waits for it instead of racing it.
   */
  private clean(ticketId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    const work = (this.cleaning.get(ticketId) ?? Promise.resolve()).then(() => this.refreshSessions()).then(() => this.worktrees.release(ticket))
      .catch((error: unknown) => { this.host.context.logger.warn('dsh-superagent could not clean a ticket\'s worktree: %s', String(error)) })
    this.cleaning.set(ticketId, work)
    void work.finally(() => { if (this.cleaning.get(ticketId) === work) this.cleaning.delete(ticketId) })
  }
  /** Waits for a cleanup of this ticket's directory that runs, so a launch prepares the directory after it. */
  private async cleaned(ticketId: string): Promise<void> {
    const cleaning = this.cleaning.get(ticketId)
    if (cleaning) await until(cleaning, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: mark the Assignments whose workers were still on them as interrupted and tell their
   * conversations; then stop each loaded worker's background work, keeping its inbox; then end the collecting of the jobs left
   * to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    this.interrupt()
    const agents = this.host.store.tickets.list().map(ticket => this.host.context.agents.get(workerSessionId(ticket) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /**
   * Marks each Assignment whose worker was still on it as interrupted, the way a restart does, and tells the conversation
   * its ticket started in. The domain ends that Assignment and queues the replacement with its recovery note, so the next
   * start launches the work instead of finding a worker that vanished mid-turn, and a person who sends the request again
   * continues the same ticket. An Assignment the worker had handed off — a result, a question, or a report that it waits for a
   * person — is left as it is: the person already owes the next move, and a restart asks its question again (see
   * `Assignments.interrupted`). The notice is queued before that, so a person reads why the work stopped before the question
   * it left open. A stop that runs again finds no running Assignment and tells nobody twice.
   */
  private interrupt(): void {
    for (const ticket of this.host.store.tickets.open()) {
      const assignment = runningAssignment(ticket)
      if (!assignment || !this.inFlight(ticket)) continue
      try { this.host.engine.reply({ purpose: 'interrupted', ticketId: ticket.id, assignmentId: assignment.id, text: stoppedNotice(sourceTrigger(this.host, ticket)?.text ?? '') }) }
      catch {
        /* A ticket whose conversations can receive no message keeps the interrupted Assignment, which the panel shows. */
      }
      this.host.engine.assignmentInterrupted(ticket.id, assignment.id)
    }
  }
  /**
   * Whether a ticket's worker was still on its Assignment when the host stopped: it had not handed the ticket to a person with
   * a result, a question, or a report that waits, and no Input reached it after that last word.
   */
  private inFlight(ticket: Ticket): boolean {
    const assignment = runningAssignment(ticket)
    if (!assignment) return false
    const report = assignment.report
    // An Input that reached the worker after its last word is work it took on since, whatever that word was.
    if (report && assignment.deliveredAt && assignment.deliveredAt >= report.at) return true
    return !report || report.state === 'progress'
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    return this.host.context.agents.get(workerSessionId(ticket) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error))
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  /**
   * Gives a Ticket accepted before projects were recorded the project its own words name, when it runs again. The Ticket keeps
   * its old directory unless that directory is one this module owns and holds nothing: a directory with work in it is where a
   * person would look for that work, so it stays and the worker is told where the code is instead.
   * @returns The Ticket as it stands and, when this run adopted a project, what its worker must know about it.
   */
  private async adoptProject(ticket: Ticket): Promise<{ ticket: Ticket; notice?: string }> {
    if (ticket.project) return { ticket }
    const project = this.host.project?.(ticket)
    if (!project) return { ticket }
    const execution = ticket.execution
    if (!execution) return { ticket }
    // A directory frozen in the old work root belongs to whoever put it there; giving that
    // ticket a project would create a worktree it was never meant to have.
    if (!this.worktrees.owns(execution.directory)) return { ticket }
    const writeRoot = worktreePath(this.host.machine.stateDir, execution.name, project)
    const moveable = await this.empty(execution.directory)
    // A moved directory means a Session of its own: DSH fixes a Session's working directory when it is created, so an id for the
    // old directory would keep resuming a Session that runs where the Ticket no longer works.
    const moved = moveable ? { directory: project.path, sessionEpoch: (execution.sessionEpoch ?? 0) + 1 } : {}
    const next: Ticket = { ...ticket, project, execution: { ...execution, writeRoot, ...moved } }
    this.host.store.tickets.save(next)
    // An Assignment still running in the old directory cannot go on there; the engine starts a fresh one for the new Session.
    if (moveable) for (const assignment of next.assignments) {
      if (assignment.state === 'running') this.host.engine.assignmentInterrupted(ticket.id, assignment.id)
    }
    const notice = moveable
      ? `This ticket was accepted before its project was recorded. It now works in ${project.name}: its working directory is `
        + `${project.path}, which is READ-ONLY, and every write belongs in ${writeRoot}.`
      : `This ticket still works in its old directory ${execution.directory}; the code of ${project.name} is at ${writeRoot}, `
        + `and every write belongs there.`
    return { ticket: next, notice }
  }
  /** Whether a directory holds nothing, so a Ticket that keeps it would leave no work behind. */
  private async empty(directory: string): Promise<boolean> {
    if (!directory || !existsSync(directory)) return true
    return (await readdir(directory).catch(() => [''])).length === 0
  }
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    // A Ticket from before projects were recorded learns its project here, so the worker finally works beside the code it asks
    // about instead of in a directory nobody chose.
    const adopted = await this.adoptProject(ticket)
    ticket = adopted.ticket
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    // A cleanup the ticket's end started finishes first, so the directory is not deleted under this launch.
    await this.cleaned(ticket.id)
    if (!current()) return
    // Prepared on every launch: whether an existing directory may be used is what its identity decides, not its existence.
    await this.prepareDirectory(ticket)
    if (!current()) return
    const session = await this.sessionFor(ticket)
    ticket = session.ticket
    const sessionId = session.sessionId
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const adoption = adopted.notice ? { note: adopted.notice } : {}
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried, ...adoption })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried, ...adoption })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }
  /**
   * The project main copy's `git status --porcelain` lines: what this Ticket's worker left in the copy it may only read. A
   * Ticket without a project has no main copy, and an empty list is the clean state a project Ticket must leave.
   * @param ticket - The Ticket whose project main copy is read.
   */
  async mainCopyChanges(ticket: Ticket): Promise<string[]> {
    const project = ticket.project
    if (!project) return []
    return this.worktrees.status(project).catch((error: unknown) => {
      throw new WorkspaceFailed(`The main copy of ${project.name} could not be read: ${String(error)}`)
    })
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') { this.settling.get(ticketOfSession(agent.id) ?? '')?.abort(); return }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId !== undefined && message.source.kind === 'user') this.personal.set(ticketId, now())
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      void this.background(Promise.resolve().then(() => { this.failed(ticket.id, String(error)) }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  /**
   * Whether a stored Session still needs a directory: one of the Ticket's own, at any of its epochs, or any Session whose working
   * directory is that path. A Ticket that completed keeps its worktree while its Session can still be opened, because resuming
   * that Session would otherwise run in a path that is not there.
   * @param directory - The directory a cleanup or the sweep would remove.
   * @param ticket - The Ticket that records it, when one does.
   */
  private async keepDirectory(directory: string, ticket?: Ticket): Promise<boolean> {
    const sessions = this.sessions
    // A Session store that was not read, or could not be, cannot prove that nothing needs the directory: it is kept.
    if (!sessions) return true
    if (ticket && sessions.tickets.has(ticket.id)) return true
    return sessions.directories.has(resolve(directory))
  }
  /**
   * Reads the stored Sessions' Ticket ids and working directories, once before each cleanup decision so a sweep does not read the
   * store for every directory it judges. A store that cannot be read leaves them unknown, and then nothing is deleted.
   */
  private async refreshSessions(): Promise<void> {
    const stored = await this.host.context.sessionPersistence.list().catch((error: unknown) => {
      this.host.context.logger.warn('dsh-superagent could not list stored sessions: %s', String(error))
      return undefined
    })
    this.sessions = stored ? { tickets: new Set(stored.flatMap(snapshot => {
      const ticketId = ticketOfSession(snapshot.header.id)
      return ticketId === undefined ? [] : [ticketId]
    })), directories: new Set(stored.flatMap(snapshot => snapshot.header.cwd ? [resolve(snapshot.header.cwd)] : [])) } : undefined
  }
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.host.context.agents.get(workerSessionId(ticket) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket, 'dsh-superagent restarted', true)
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
    // A directory the cleanup removed while the process ran would leave the Ticket's Session pointing at nothing, so every open
    // Ticket's directory is made to exist again before one is opened.
    void this.reconcile()
    this.sweep()
  }
  /** Rebuilds the directory of every open Ticket that lost it: nothing else creates one for a Ticket that never launches again. */
  private async reconcile(): Promise<void> {
    for (const ticket of this.host.store.tickets.open()) {
      // A Ticket whose launch never started has no directory by the Executor's own doing: a retry prepares one afresh, and
      // creating an empty one here would make that retry skip its prepare command.
      if (!ticket.assignments.some(assignment => assignment.startedAt)) continue
      try { await this.ensureDirectory(ticket) } catch (error) {
        this.host.context.logger.warn('dsh-superagent could not restore the directory of ticket %s: %s', ticket.id, String(error))
      }
    }
  }
  /**
   * Removes the worktrees no open ticket uses, now and every few hours: a ticket's end starts a wait for some of them, so
   * the sweep has to run again after it, and a process that stays up would otherwise accumulate them.
   */
  private sweep(): void {
    const run = (): void => {
      if (this.host.closing()) return
      // The reader re-reads the store: the list below is a snapshot, and a ticket a person resumed after it was taken must
      // keep its worktree.
      void this.refreshSessions().then(() => this.worktrees.sweep(this.host.store.tickets.list().map(ticket => {
        const directory = ticket.execution?.directory
        // The same rule as a launch: a frozen directory is never given a project, so the sweep cannot be told one either.
        const project = ticket.project ?? (directory && this.worktrees.owns(directory) ? this.host.project?.(ticket) : undefined)
        return project && project !== ticket.project ? { ...ticket, project } : ticket
      }), undefined, id => this.host.store.tickets.get(id))).catch((error: unknown) => {
        this.host.context.logger.warn('dsh-superagent could not sweep the worktrees: %s', String(error))
      })
      this.after(SWEEP_INTERVAL_MS, run)
    }
    run()
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticket)
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue')
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => { this.failed(ticketId, String(failure)) }))
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}
