/**
 * Automation rules (`executor.routines`): a person's message that matches a rule runs a command and reports the result
 * into a conversation, and never becomes a request for work. A rule that states `confirm` waits for a person's word
 * before running its second command, quoted by the run's per-rule number.
 */
import { spawn } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import { key, type ChannelRef, type ReceiveResult, type Trigger } from '../core/index.ts'
import type { HealthEntry } from '../infra/health.ts'
import { IM_WORDS, escapeRegExp, sameName, wordCount } from '../infra/text.ts'
import { actorAliases, type Routine } from '../policy.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

/**
 * How a routine run stands: its command is running or finished, then it waits for a confirmation, which ran, failed or
 * expired. A confirmation from someone other than the run's initiator changes nothing, so it produces no state.
 */
export type RoutineRunStatus = 'running' | 'succeeded' | 'failed' | 'pending' | 'confirmed' | 'expired'
/** What one command of a routine produced, as the run record and the report keep it. */
export interface RoutineOutcome {
  /** Whether the command exited zero and printed something: an empty output leaves a person nothing to read. */
  ok: boolean
  exitCode: number | null
  timedOut: boolean
  /** The output's beginning, already cut to what one message carries. */
  summary: string
  /** Why the command failed, in the words the report used. */
  error?: string
}
/** One routine run: the message that matched a rule, the command it ran, and what became of it. */
export interface RoutineRun {
  /** Stable key of the rule and the message, so one message starts at most one run. */
  id: string
  /** The rule's ID; a rule edited under the same ID keeps answering for these runs. */
  routine: string
  /** The rule's name at the time of the run, which the reports and the records quote. */
  routineName: string
  /** The report number people read; unique within its rule and never reused. A confirmation no longer needs it. */
  number: number
  /**
   * The short token a person quotes to confirm this run: `r3f9`, unique among every run of this installation. A run
   * recorded before tokens existed has none, and its report still asks with `<keyword> #<number>`.
   */
  token?: string
  /** ID of the message that started the run, as the Source recorded it. */
  message: string
  /** Source kind that received the message, whose Channel carries the report. */
  source: string
  /** Conversation the message was written in. */
  group: string
  /** Conversation the report went to; a confirmation is written there. */
  report: string
  status: RoutineRunStatus
  startedAt: string
  endedAt?: string
  outcome?: RoutineOutcome
  /** When a run waiting for its confirmation stops being confirmable. */
  expiresAt?: string
  /**
   * The IDs the message's sender is known by, as the Source recorded them. Only one of them confirms the run, unless the
   * rule also lists `confirmers`. A run recorded by an earlier process, before confirmations named an initiator, has none.
   */
  requestedBy?: string[]
  /** The sender's display name at the time, which a refusal quotes; it never decides who may confirm. */
  requestedName?: string
  /** The person who confirmed, and the command their confirmation ran; `outcome` is absent while it still runs. */
  confirmed?: { at: string; by: string; outcome?: RoutineOutcome }
}
/** A run as the overview lists it: the record with the status read at that moment, because a lapsed wait is expired. */
export interface RoutineRunRow {
  id: string
  routine: string
  routineName: string
  number: number
  message: string
  group: string
  report: string
  status: RoutineRunStatus
  startedAt: string
  endedAt?: string
  exitCode?: number | null
  summary: string
  /** When a confirmation is still accepted until. */
  expiresAt?: string
  confirm?: { at: string; by: string; ok?: boolean }
  /** Why the run failed: its own command's reason, or the confirmation command's when that is what failed. */
  error?: string
}

/** One command's captured result, before it is turned into a report. */
interface ShellOutcome { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string }
/** How much of a command's output is kept: a report quotes a summary, not a log. */
const MAX_OUTPUT = 64 * 1024
/** How long a command that ignored SIGTERM is given before it is killed outright. */
const KILL_GRACE_MS = 2_000
/** How long shutdown waits for the commands it aborted before it records the runs it still owns as failed and returns. */
const STOP_TIMEOUT_MS = 10_000
/** How long one message's match may take before its rule is disabled: a slow expression blocks every Source on this thread. */
const SLOW_MATCH_MS = 100
/** How long one person's refusal of another's confirmation is answered once, so a group cannot be flooded by retries. */
const REFUSAL_REPLY_MS = 60_000
/** How the shutdown of this orchestrator reads as a command's outcome. */
const STOPPED = '命令没有跑完：orchestrator 已停止'
/** How a run a previous process left `running` reads, and one this process gave up waiting for. */
const INTERRUPTED = 'orchestrator 重启或停止，命令没有跑完'
/** How a confirmation a previous process claimed but never finished reads: the write it started has no outcome. */
const CONFIRM_INTERRUPTED = '确认命令没有跑完：orchestrator 重启或停止'
const nowIso = (ms: number): string => new Date(ms).toISOString()
/**
 * The variables a routine command inherits: enough to find its tools, write temporary files, read its locale and reach a
 * proxy, and no credential of this process. A command that needs one reads it from a file.
 */
const COMMAND_ENVIRONMENT = ['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR', 'USER',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'] as const

/**
 * The environment a routine command runs in. A report is posted into a group, so a command must not be able to echo this
 * process's own settings: a command that needs a credential reads it from a file, such as `~/.nevis/token`.
 * @param source The environment to read the kept variables from, `process.env` by default.
 * @returns Only the kept variables that are set.
 */
export function routineEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {}
  for (const name of COMMAND_ENVIRONMENT) {
    const value = source[name]
    if (value !== undefined) kept[name] = value
  }
  return kept
}

/**
 * Runs one configured command line through `/bin/sh -c`, in its own process group and a minimal environment, feeding
 * `stdin` and stopping the command at `timeoutMs`. Output is captured up to `MAX_OUTPUT` and then dropped, because a
 * report quotes a summary.
 * @param command The command line as the rule configured it; it is trusted configuration, run with this process's rights.
 * @param options The text for stdin (absent leaves it empty), the time limit, the signal that stops the work, and the
 *   variables this one command adds to the minimal environment.
 * @returns The captured output and how the command ended.
 */
export function shell(command: string, options: { stdin?: string | undefined; timeoutMs: number; signal: AbortSignal; env?: NodeJS.ProcessEnv }):
  Promise<ShellOutcome> {
  return new Promise(resolve => {
    // A process group of its own: a timeout or a shutdown then stops the command's children too. Killing the shell alone
    // leaves a pipeline's `sleep` holding the output pipes, so `close` waits for it instead of for the timeout.
    const child = spawn('/bin/sh', ['-c', command],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...routineEnvironment(), ...options.env }, detached: true })
    let stdout = '', stderr = '', timedOut = false, stopped = false, settled = false
    let kill: ReturnType<typeof setTimeout> | undefined
    // The group is the shell's own PID, so one signal reaches the shell and everything it started.
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try { process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch { /* The command already ended. */ } }
    }
    const append = (current: string, chunk: Buffer): string =>
      current.length >= MAX_OUTPUT ? current : current + chunk.toString('utf8').slice(0, MAX_OUTPUT - current.length)
    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(kill)
      options.signal.removeEventListener('abort', stop)
      // A command shutdown killed reports that, even when its close arrives before the fallback timer: the exit code a
      // killed process reports says nothing a person could act on.
      const reason = error ?? (stopped ? STOPPED : undefined)
      resolve({ exitCode, stdout: stdout.trim(), stderr: stderr.trim(), timedOut, ...reason === undefined ? {} : { error: reason } })
    }
    const timer = setTimeout(() => {
      timedOut = true
      signalGroup('SIGTERM')
      kill = setTimeout(() => { signalGroup('SIGKILL') }, KILL_GRACE_MS)
      kill.unref()
    }, options.timeoutMs)
    // Shutdown kills the command and resolves without waiting for its end, so a stopped orchestrator never hangs on it.
    const stop = (): void => {
      stopped = true
      signalGroup('SIGKILL')
      kill = setTimeout(() => { finish(null, STOPPED) }, KILL_GRACE_MS)
      kill.unref()
    }
    child.stdout.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })
    child.on('error', error => { finish(null, error.message) })
    child.on('close', code => { finish(code) })
    // A command that exits before reading its input makes writing to it fail; that is the command's outcome, not ours.
    child.stdin.on('error', () => { /* The command closed stdin before it was written. */ })
    if (options.signal.aborted) stop()
    else options.signal.addEventListener('abort', stop, { once: true })
    child.stdin.end(options.stdin === undefined ? '' : `${options.stdin.replace(/\s+$/, '')}\n`)
  })
}

/** The prefix a command's one copyable line carries: a person copies what follows it, not the prefix itself. */
const COPY_PREFIX = '[copy] '
/** Full-width backticks stand in for a fence inside a body line, so only this message's own fences remain. */
const BODY_FENCE = /```+/g
/** A body line kept literal: `====` and `#` stay text, and three backticks cannot end a fence the report opened. */
const unfenced = (line: string): string => line.replace(BODY_FENCE, '｀｀｀')

/** One command output split into the line a person copies and the lines they read. */
/** How a body line may be read: `标签: 值` becomes one table row, and anything else stays a paragraph. */
const LABEL_LINE = /^([^\s:：]{1,20})[:：]\s*(.*)$/
/** A line Markdown already treats as structure keeps it, rather than becoming a table row. */
const STRUCTURED = /^(?:```|[-*+]\s|\d+[.)]\s)/
/** How many rows one table may hold; a longer run continues as text. */
const TABLE_ROWS = 20
/** One block of a report body: consecutive labeled lines as a table, or lines that read as paragraphs. */
type ReportBlock = { kind: 'table'; rows: { label: string; value: string }[] } | { kind: 'text'; lines: string[] }

/** A table cell keeps its own text: a `|` would end the cell. */
const cell = (text: string): string => text.replace(/\|/g, '\\|')

/**
 * Groups body lines into tables and paragraphs.
 *
 * A quote collapses in the conversation, so the report uses the two shapes Markdown renders reliably: consecutive
 * `标签: 值` lines become table rows, and every other line stays a paragraph of its own. A run of rows longer than
 * `TABLE_ROWS` puts its first rows in a table and the rest in text, and a line that is not `标签: 值` closes the table.
 * @param lines The body lines, in order, already cut to the budget.
 * @returns The blocks in the order the command printed them.
 */
export function reportBlocks(lines: readonly string[]): ReportBlock[] {
  const blocks: ReportBlock[] = []
  let rows: { label: string; value: string }[] = []
  let text: string[] = []
  let overflow = false
  const flushRows = (): void => {
    if (rows.length) blocks.push({ kind: 'table', rows })
    rows = []
  }
  const flushText = (): void => {
    if (text.length) blocks.push({ kind: 'text', lines: text })
    text = []
  }
  for (const line of lines) {
    const labeled = STRUCTURED.test(line) ? null : LABEL_LINE.exec(line)
    if (labeled && !overflow && rows.length < TABLE_ROWS) {
      flushText()
      rows.push({ label: labeled[1]!, value: labeled[2]!.trim() })
      continue
    }
    if (labeled && (overflow || rows.length >= TABLE_ROWS)) {
      // A longer run keeps the rows it has and continues as text; it does not open a second table.
      flushRows()
      overflow = true
      text.push(line)
      continue
    }
    flushRows()
    overflow = false
    text.push(line)
  }
  flushRows()
  flushText()
  return blocks
}

/**
 * Renders body blocks as Markdown: a table with its header row, then each remaining line as a paragraph of its own.
 * @param blocks The blocks `reportBlocks` grouped.
 * @returns The report body, or the empty string when there is nothing to show.
 */
export function renderBlocks(blocks: readonly ReportBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.kind === 'table') {
      parts.push(['| 项 | 值 |', '| --- | --- |', ...block.rows.map(row => `| ${cell(row.label)} | ${cell(row.value)} |`)].join('\n'))
      continue
    }
    parts.push(...block.lines.map(line => unfenced(line)))
  }
  return parts.filter(part => part.trim().length > 0).join('\n\n')
}

interface ReportBody {
  /** What the `[copy] ` line said, without its prefix; `undefined` when the command printed none. */
  copy?: string
  /** The other lines, in order, cut to the budget. */
  lines: string[]
  /** Whether lines were dropped. */
  cut: boolean
}

/**
 * Splits a command output into the line a person copies and the lines they read, dropping blank lines first.
 *
 * Only lines cut at a line boundary, never in the middle: a half line reads as a broken sentence, and `开售:…` is the
 * case that taught this. The copy line is kept whole — it is the one thing a person may need to copy.
 * @param text The text, such as a command's output.
 * @param budget The words the readable lines may use.
 * @param copyable Whether a `[copy] ` line is a plan to copy here. A confirmation already wrote the values, so an old
 *   script's copy line is ordinary text: offering it again would read as a plan still waiting for a decision.
 * @returns The copy line, the lines that fit, and whether anything was dropped.
 */
export function reportBody(text: string, budget: number, copyable = true): ReportBody {
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim().length > 0)
  const copyAt = copyable ? lines.findIndex(line => line.startsWith(COPY_PREFIX)) : -1
  const copy = copyAt < 0 ? undefined : lines[copyAt]!.slice(COPY_PREFIX.length).trim()
  let used = copy === undefined ? 0 : wordCount(copy)
  const kept: string[] = []
  for (const [index, line] of lines.entries()) {
    if (index === copyAt) continue
    const words = wordCount(line)
    if (used + words > budget) return { ...copy === undefined ? {} : { copy }, lines: kept, cut: true }
    kept.push(line)
    used += words
  }
  return { ...copy === undefined ? {} : { copy }, lines: kept, cut: false }
}

/**
 * What each Source kind calls the conversation a message was written in: the key of its Trigger's `meta`, and the key of
 * its Channel address a report to that conversation is written under. A kind this installation does not name is read by the
 * chat Sources' own vocabulary, `conversationId`.
 */
const CONVERSATIONS: Readonly<Record<string, { meta: string; address: string }>> = {
  dingtalk: { meta: 'conversationId', address: 'conversationId' },
  feishu: { meta: 'chatId', address: 'chatId' },
}
/** The two keys the Source of `source` names one of its conversations by. */
const conversationKeys = (source: string): { meta: string; address: string } =>
  CONVERSATIONS[source] ?? { meta: 'conversationId', address: 'conversationId' }

/** The conversation a Trigger was written in, as its Source recorded it; empty when the Source names none. */
function conversationOf(trigger: Trigger): string {
  const keys = conversationKeys(trigger.source)
  // `meta` names the conversation the message was written in; the address may name another one its replies answer in.
  const id = trigger.meta[keys.meta] ?? trigger.channel?.address[keys.address]
  return typeof id === 'string' ? id : ''
}

/** Every ID the message's sender is known by, as the Source recorded them. A display name is not one: people change those. */
function senderIds(trigger: Trigger): string[] {
  return [trigger.actor.id, ...actorAliases(trigger.meta)].filter(id => id.length > 0)
}

/** Whether `sender` names the message's sender by one of their platform IDs. */
function senderIs(trigger: Trigger, sender: string): boolean {
  return senderIds(trigger).some(id => sameName(id, sender))
}

/** Whether no process is finishing a run any more: one left `running`, or a confirmation whose command recorded no outcome. */
function unfinished(run: RoutineRun): boolean {
  return run.status === 'running' || (run.status === 'confirmed' && !run.confirmed?.outcome)
}

/** A person's confirmation: the number the older form quotes, the rule it names, and what else the message said. */
interface ConfirmAttempt { number?: number; routine?: Routine; note?: string }

/** What one message quotes: the token that names a run, when it carries one, and the words left after it. */
export interface ExtractedToken { token?: string; rest: string }

/**
 * A short token a person can quote in a chat reply.
 * @param prefix A letter naming what the token decides.
 * @param taken Tokens already in use.
 * @param random The source of the three random base-36 characters.
 * @returns A token `taken` does not hold.
 */
export function newToken(prefix: string, taken: ReadonlySet<string>, random: () => number = Math.random): string {
  for (;;) {
    const body = Math.floor(random() * 46_656).toString(36).padStart(3, '0')
    const token = `${prefix}${body}`
    if (!taken.has(token)) return token
  }
}

/**
 * Strip the leading `@mention` runs a group message may carry, treating a no-break space — which a copied token chip
 * often brings — as an ordinary gap, so `#abc 答复` parses exactly like `#abc 答复`.
 * @param text The message text.
 * @returns The text without its leading mentions.
 */
export function stripMentions(text: string): string {
  const unified = text.replace(/\u00A0/gu, ' ')
  return unified.replace(/^(?:\s*@\S+\s*)+/u, '').trim()
}

/**
 * Read the token a reply quotes: `#` and a letter, then up to four letters or digits.
 * @param text The message text, with its leading mentions stripped.
 * @returns The token, lowercased, and the remaining text without it.
 */
export function extractToken(text: string): ExtractedToken {
  const match = /#([a-z][0-9a-z]{1,4})\b/i.exec(text)
  if (match === null) return { rest: text.trim() }
  const rest = `${text.slice(0, match.index)} ${text.slice(match.index + match[0].length)}`.trim()
  return { token: match[1]!.toLowerCase(), rest }
}

/**
 * Reads `text` as the older confirmation form of one of `rules`: `<keyword> #N`, `<keyword> <name> #N`, or the keyword
 * alone while one run waits. A token, when the message quotes one, is read before this.
 * @param rules The rules whose reports go to the conversation the text was written in.
 * @param text The message text, with its leading mentions stripped and its whitespace normalized.
 * @returns What the message confirms, or `undefined` when it is not a confirmation at all.
 */
export function confirmAttempt(rules: readonly Routine[], text: string): ConfirmAttempt | undefined {
  for (const routine of rules) {
    const found = new RegExp(`^${escapeRegExp(routine.confirm!.keyword)}\\s+${escapeRegExp(routine.name)}\\s*(?:#|＃)?\\s*(\\d{1,9})$`, 'i').exec(text)
    if (found) return { number: Number(found[1]), routine }
  }
  for (const routine of rules) {
    const keyword = escapeRegExp(routine.confirm!.keyword)
    const found = new RegExp(`^${keyword}\\s*(?:#|＃)?\\s*(\\d{1,9})$`, 'i').exec(text)
    if (found) return { number: Number(found[1]) }
    if (new RegExp(`^${keyword}$`, 'i').test(text)) return {}
  }
  return undefined
}

/**
 * The note a confirmation carries: what the message said besides the instruction — no token (already removed), no
 * confirmation word, and no `#N`, which only the older form needs.
 * @param rest The text left after the token was removed.
 * @param keyword The confirmation word of the run's rule.
 * @returns The remaining words, with whitespace normalized.
 */
export function confirmationNote(rest: string, keyword: string): string {
  return rest
    .replace(new RegExp(`^(?:${escapeRegExp(keyword)}\\s*)+`, 'i'), '')
    .replace(/(?:^|\s)(?:#|＃)\s*\d{1,9}(?=\s|$)/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}


/** What `Routines` reads and writes: the runs, the rules in force, the report Channel, and the health it reports to. */
export interface RoutineHost {
  readonly store: Pick<Store, 'routines'>
  readonly outbox: Pick<Outbox, 'send'>
  /** Reports a failed run as a system problem, and a run that succeeded as healthy again. */
  readonly health: HealthEntry
  /** The rules in force, read on every message so a saved change takes effect without a restart. */
  readonly rules: () => readonly Routine[]
  /** The current time in milliseconds. */
  readonly now: () => number
  /** Where a confirmation from someone other than the run's initiator is reported; the run itself keeps waiting. */
  readonly logger: Pick<Context['logger'], 'warn'>
  /** Aborted when the orchestrator stops: a running command is killed and its run recorded as failed. */
  readonly lifetime: AbortSignal
}

/**
 * Answers matching messages with a configured command and reports the result, independently of Tickets.
 * `Runtime` hands every Trigger to `handle` before the Engine sees it, and the commands run in the background, so a
 * Source's read loop never waits for one.
 */
export class Routines {
  /** The commands this process owns, by the run each writes, so shutdown can wait for them and record the ones it gave up on. */
  private readonly running = new Map<string, Promise<void>>()
  /** Each rule's compiled match pattern, reused for every message: a rule is matched on every message a Source reads. */
  private readonly patterns = new Map<string, RegExp>()
  /**
   * Rules this process stopped matching, by rule ID, with the expression that was too slow. A saved expression that differs
   * is a different match, so the rule is tried again without restarting the process.
   */
  private readonly disabled = new Map<string, string>()
  /** When each `(run, person)` refusal was last answered, so repeated attempts by one person are logged but not posted. */
  private readonly refusedAt = new Map<string, number>()
  /** Set once shutdown stopped waiting for a command: nothing may write to the Store or the health board after that. */
  private closing = false
  /**
   * @param host What the rules read and write.
   * @param slowMatchMs How long one message's match may take before its rule is disabled: a number, or a function read
   *   before every match, which a case uses to change the budget between matches without rebuilding the rule set. A
   *   negative budget treats every match as over it.
   */
  constructor(private readonly host: RoutineHost, private readonly slowMatchMs: number | (() => number) = SLOW_MATCH_MS) {}

  /**
   * Takes a message that a rule answers, or that confirms one, so the Engine never judges it as a request for work.
   * @param trigger The message a Source received.
   * @returns Whether the message belongs to a routine; a `false` message continues to the Engine unchanged.
   */
  handle(trigger: Trigger): boolean {
    if (this.host.lifetime.aborted) return false
    // A routine answers a person. A bot's message, or the agent's own report read back, would otherwise let a rule answer itself.
    if (!trigger.human) return false
    const enabled = this.host.rules().filter(rule => rule.enabled)
    // A rule disabled for a slow match still confirms its waiting runs: the pattern decides which messages start a run,
    // not whether a person may finish one.
    const rules = enabled.filter(rule => !this.isDisabled(rule))
    if (!rules.length) return false
    const conversation = conversationOf(trigger)
    const text = trigger.text.replace(/\u00A0/gu, ' ').replace(/\s+/g, ' ').trim()
    if (!conversation || !text) return false
    // A token names exactly one waiting run, so a message that quotes one is a confirmation wherever it was written; a
    // leading mention is how a person addresses the robot, not part of what they said.
    const quoted = extractToken(stripMentions(text))
    if (quoted.token !== undefined) { this.confirmByToken(trigger, quoted, conversation, enabled); return true }
    // Without a token the older form still works: `<keyword> #N`, which a waiting run in this conversation decides.
    const pending = enabled.some(rule => rule.confirm) ? this.host.store.routines.pending(conversation) : []
    const confirmable = enabled.filter(rule => rule.confirm
      && (rule.report.to === conversation || pending.some(run => run.routine === rule.id)))
    const attempt = confirmable.length ? confirmAttempt(confirmable, quoted.rest) : undefined
    if (attempt) { this.confirm(trigger, attempt, conversation, pending); return true }
    const routine = rules.find(rule => this.matches(rule, trigger, conversation, text))
    if (!routine) return false
    this.start(routine, trigger, conversation)
    return true
  }

  /**
   * Confirms the one run a token names, and answers a token nothing waits for: a person who replied to the instruction
   * must never be left wondering whether it was heard.
   * @param trigger The message quoting the token.
   * @param quoted The token and the words around it.
   * @param conversation The conversation the reply was written in, where the answer goes.
   * @param rules The rules in force, whose confirmation words a note may quote.
   */
  private confirmByToken(trigger: Trigger, quoted: ExtractedToken, conversation: string, rules: readonly Routine[]): void {
    const answer = (text: string): void => {
      this.send({ source: trigger.source, report: conversation }, key('routine-confirm', trigger.id), text)
    }
    const run = this.host.store.routines.byToken(quoted.token!)
    // A run that already ended, or a token no run recorded, is answered the same way: nothing waits for that token now.
    if (run?.status !== 'pending') return answer(`#${quoted.token} 这条已经处理过或已过期。`)
    const keyword = rules.find(rule => rule.id === run.routine)?.confirm?.keyword ?? '确认'
    this.accept(run, trigger, rules, answer, confirmationNote(quoted.rest, keyword))
  }

  /**
   * Converges the runs a previous process left unfinished: one it started but never ended, and one whose confirmation it
   * claimed but never ran to an outcome. A restarted process owns none of those commands, and a run left as it was would
   * read as live or as confirmed in the panel. A run still waiting for its confirmation is left waiting: a person may
   * confirm it. Every message stays recorded, so a Source that rereads one starts no second run.
   * @returns How many runs were converged.
   */
  converge(): number {
    const stale = this.host.store.routines.unfinished()
    let newest: RoutineRun | undefined
    for (const run of stale) {
      newest = this.abandon(run)
      this.host.store.routines.save(newest)
    }
    // One health line for the restart, not one per run: a person reads the problem, not the history.
    if (newest) this.problem(newest, `failed: ${newest.outcome?.error ?? INTERRUPTED}`)
    return stale.length
  }

  /**
   * Waits for the commands this process started, after shutdown aborted them.
   *
   * The wait is bounded: a command that outlasts `STOP_TIMEOUT_MS` must not hold the Store open or block shutdown, so its
   * run is recorded as failed and the wait ends. Every command was already killed with its process group.
   */
  async stop(): Promise<void> {
    if (!this.running.size) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<boolean>(resolve => { timer = setTimeout(() => { resolve(false) }, STOP_TIMEOUT_MS); timer.unref() })
    const settled = await Promise.race([Promise.allSettled([...this.running.values()]).then(() => true), deadline])
    clearTimeout(timer)
    if (settled) return
    // Nothing waited for these commands any more, so their runs are recorded here. The Store closes next, and whatever
    // the commands do afterwards must not write to it.
    for (const id of [...this.running.keys()]) this.interrupt(id)
    this.closing = true
  }

  /** Records a run this process gave up waiting for as failed; its message stays recorded, so it never runs twice. */
  private interrupt(id: string): void {
    const run = this.host.store.routines.get(id)
    if (!run || !unfinished(run)) return
    const failed = this.abandon(run)
    this.host.store.routines.save(failed)
    this.problem(failed, `failed: ${failed.outcome?.error ?? INTERRUPTED}`)
  }

  /** A run no process is finishing, recorded as failed with the reason that fits what stopped it. */
  private abandon(run: RoutineRun): RoutineRun {
    // A confirmation's command is the one that did not finish, and its reason says so.
    return this.failed(run, run.status === 'confirmed' ? CONFIRM_INTERRUPTED : INTERRUPTED)
  }

  /** One run as failed at `now`, keeping whatever its command had printed, with the reason a person reads. */
  private failed(run: RoutineRun, error: string): RoutineRun {
    return { ...run, status: 'failed', endedAt: nowIso(this.host.now()),
      outcome: { ok: false, exitCode: run.outcome?.exitCode ?? null, timedOut: false, summary: run.outcome?.summary ?? '', error } }
  }

  /** Records a run for a matching message and answers it in the background. */
  private start(routine: Routine, trigger: Trigger, conversation: string): void {
    const run = this.host.store.routines.start({
      id: key('routine-run', routine.id, trigger.id), routine: routine.id, routineName: routine.name, message: trigger.id,
      // The token names this run for every later message: unique among every run this installation recorded, so a person
      // never has to repeat the rule's name to say which one they mean.
      token: newToken('r', new Set(this.host.store.routines.tokens())),
      source: trigger.source, group: conversation, report: routine.report.to, status: 'running', startedAt: nowIso(this.host.now()),
      requestedBy: senderIds(trigger),
      ...(typeof trigger.meta.senderName === 'string' && trigger.meta.senderName ? { requestedName: trigger.meta.senderName } : {}),
    })
    // A message that already started a run is that run's: a Source that rereads it after a restart runs nothing again.
    if (!run) return
    this.track(run.id, this.execute(routine, trigger, run))
  }

  /** Runs a rule's command for a started run, then records and reports its outcome. */
  private async execute(routine: Routine, trigger: Trigger, run: RoutineRun): Promise<void> {
    const raw = await this.command(routine.run.command, routine.run.stdin === 'message' ? trigger.text : undefined,
      routine.run.timeoutSeconds * 1000)
    // Shutdown stopped waiting for this command and recorded its run already; the Store is closing.
    if (this.closing) return
    const built = this.compose(raw, routine.run.timeoutSeconds,
      routine.confirm ? this.confirmInstruction(routine, run) : '',
      found => found.ok ? `例行任务「${routine.name}」#${run.number} 执行成功（退出码 0）`
        : `例行任务「${routine.name}」#${run.number} 执行失败：${found.error ?? ''}`)
    const ended = this.host.now()
    const done: RoutineRun = { ...run, endedAt: nowIso(ended), outcome: built.outcome,
      // A failed run waits for nobody: there is nothing a person would confirm.
      status: built.ok ? routine.confirm ? 'pending' : 'succeeded' : 'failed',
      ...built.ok && routine.confirm
        ? { expiresAt: nowIso(ended + routine.confirm.ttlHours * 3_600_000) } : {} }
    this.host.store.routines.save(done)
    this.send({ source: run.source, report: run.report }, key('routine-report', run.id), built.text)
    this.problem(done, built.ok ? 'succeeded' : `failed: ${built.outcome.error ?? ''}`)
  }

  /**
   * Takes the one run a confirmation names out of `pending`, and answers with the command it ran or why it ran none.
   * @param pending The runs waiting in this conversation, which `handle` already read.
   */
  private confirm(trigger: Trigger, attempt: ConfirmAttempt, conversation: string, pending: readonly RoutineRun[]): void {
    const rules = this.host.rules()
    const answer = (text: string): void => {
      this.send({ source: trigger.source, report: conversation }, key('routine-confirm', trigger.id), text)
    }
    const keywordOf = (run: RoutineRun | undefined): string => rules.find(rule => rule.id === run?.routine)?.confirm?.keyword ?? '确认'
    if (attempt.number === undefined) {
      // Without a number, only one run may be waiting: several would leave the word ambiguous.
      if (pending.length === 1) return this.accept(pending[0]!, trigger, rules, answer, attempt.note)
      if (pending.length === 0) return answer('现在没有待确认的例行任务。')
      return answer(`有多条待确认（${pending.map(run => `#${run.number}`).join('、')}），请回复「${keywordOf(pending[0])} #编号」。`)
    }
    const number = attempt.number
    const waiting = pending.filter(run => run.number === number)
    const subject = attempt.routine ? waiting.find(run => run.routine === attempt.routine!.id) : waiting.length === 1 ? waiting[0] : undefined
    if (subject) return this.accept(subject, trigger, rules, answer, attempt.note)
    // A number is allocated per rule, so #3 may wait in two rules at once; the message then has to name one of them.
    if (waiting.length > 1) {
      return answer(`#${number} 在多个例行任务里待确认（${waiting.map(run => run.routineName).join('、')}），`
        + `请回复「${keywordOf(waiting[0])} <任务名> #${number}」。`)
    }
    // The number names a run that no longer waits: its wait is over, or a person already confirmed it.
    const known = this.host.store.routines.numbered(conversation, number)
    const asked = known.find(run => run.routine === attempt.routine?.id) ?? known[0]
    if (asked?.status === 'confirmed') return answer(`确认 #${number} 未执行：这条已经确认过了。`)
    if (asked && (asked.status === 'expired' || this.lapsed(asked))) {
      return answer(`确认 #${number} 未执行：已过期（「${asked.routineName}」的等待已结束）。`)
    }
    return answer(`没有待确认的 #${number}；请核对编号。`)
  }

  /**
   * Confirms one waiting run: it must still be in time, the person must be the one who started it, and only the first
   * confirmation of it runs the command.
   */
  private accept(subject: RoutineRun, trigger: Trigger, rules: readonly Routine[], answer: (text: string) => void, note = ''): void {
    const routine = rules.find(rule => rule.id === subject.routine)
    if (!routine?.confirm) {
      this.host.store.routines.save({ ...subject, status: 'expired' })
      return answer(`确认 #${subject.number} 未执行：例行任务「${subject.routineName}」已经不再配置确认。`)
    }
    if (this.lapsed(subject)) {
      const expired: RoutineRun = { ...subject, status: 'expired' }
      this.host.store.routines.save(expired)
      this.problem(expired, 'expired without confirmation')
      return answer(`确认 #${subject.number} 未执行：${routine.confirm.ttlHours} 小时内没有确认，已过期。`)
    }
    // Only the run's initiator confirms it, or an ID the rule lists beside them. Anyone else is answered without touching
    // the run: a refusal that ended the wait would let any member of the report group void a run its initiator still wants.
    const allowed = [...(subject.requestedBy ?? []), ...(routine.confirmers ?? [])]
    if (!senderIds(trigger).some(id => allowed.some(entry => sameName(entry, id)))) {
      this.host.logger.warn('dsh-superagent: routine run %s (#%s) was confirmed by %s, who is not its initiator; the run still waits',
        subject.id, subject.number, trigger.actor.id)
      // One answer per person per run per window: everyone in the group may try, and none of those replies may flood it.
      if (this.throttled(subject, trigger)) return
      const initiator = subject.requestedName ?? subject.requestedBy?.[0]
      // A rule's `confirmers` are allowed beside the initiator, so the answer names them too. They are stored as platform
      // IDs and the run records no name for them, so the ID is what a person reads.
      const confirmers = routine.confirmers ?? []
      const who = [initiator ? `发起人 ${initiator}` : '发起人', ...confirmers.length ? [`白名单成员 ${confirmers.join('、')}`] : []]
        .join(' 或')
      const reply = confirmers.length ? '请发起人或白名单成员回复' : '请发起人回复'
      return answer(`只有${who} 可以确认 #${subject.number}；这条仍在等待，${reply}「确认 #${subject.number}」。`)
    }
    const claimed: RoutineRun = { ...subject, status: 'confirmed', confirmed: { at: nowIso(this.host.now()), by: trigger.actor.id } }
    // The claim is a compare-and-set: two confirmations of one number race, and exactly one of them runs the command.
    if (!this.host.store.routines.claim(claimed)) return answer(`确认 #${subject.number} 未执行：这条已经确认过了。`)
    this.track(claimed.id, this.perform(routine, claimed, trigger, note))
  }

  /**
   * The lines that ask a person to confirm, with the instruction alone in a fence of its own so it can be copied whole.
   *
   * The instruction is the run's token, which names this run and no other: a person replies with it alone, or with it and
   * the changes they want applied. A run recorded before tokens existed still asks with its rule's number.
   * @param routine The rule whose run waits for a confirmation.
   * @param run The run the instruction names.
   * @returns One explanatory line, a blank line, and a fence holding only the instruction.
   */
  private confirmInstruction(routine: Routine, run: RoutineRun): string {
    const { keyword, ttlHours } = routine.confirm!
    const instruction = run.token === undefined ? `${keyword} #${run.number}` : `#${run.token}`
    return `回复下面的指令确认执行；${ttlHours} 小时内有效。\n\n\`\`\`\n${instruction}\n\`\`\``
  }

  /**
   * Runs the confirmed command of `run` and records and reports its outcome.
   * @param note What the confirmation said besides the instruction, passed to the command as `ROUTINE_CONFIRM_TEXT` and
   *   quoted in the report so the conversation can match it with what the command applied.
   */
  private async perform(routine: Routine, claimed: RoutineRun, trigger: Trigger, note: string): Promise<void> {
    const raw = await this.command(routine.confirm!.command, routine.run.stdin === 'message' ? trigger.text : undefined,
      routine.run.timeoutSeconds * 1000, { ROUTINE_CONFIRM_TEXT: note })
    if (this.closing) return
    const built = this.compose(raw, routine.run.timeoutSeconds, note ? `按你的调整：${note}` : '',
      found => found.ok ? `例行任务「${routine.name}」#${claimed.number} 已确认执行（退出码 0）`
        : `例行任务「${routine.name}」#${claimed.number} 已确认执行失败：${found.error ?? ''}`, false)
    // A confirmation that failed is the run's failure too: a panel that showed the write as confirmed would hide it.
    const done: RoutineRun = { ...claimed, status: built.ok ? 'confirmed' : 'failed',
      confirmed: { ...claimed.confirmed!, outcome: built.outcome } }
    this.host.store.routines.save(done)
    this.send({ source: claimed.source, report: claimed.report }, key('routine-confirm-report', claimed.id), built.text)
    this.problem(done, built.ok ? 'confirmed' : `failed: ${built.outcome.error ?? ''}`)
  }

  /** The compiled pattern of one rule, reused for every message: a rule is matched on every message a Source reads. */
  private pattern(source: string): RegExp {
    const cached = this.patterns.get(source)
    if (cached) return cached
    const compiled = new RegExp(source)
    this.patterns.set(source, compiled)
    return compiled
  }

  /**
   * Whether this person's refusal of this run was answered inside the reply window. A repeated attempt is only logged.
   * @param subject The run being confirmed.
   * @param trigger The message that tried to confirm it.
   * @returns Whether the reply is throttled, which also records this attempt.
   */
  private throttled(subject: RoutineRun, trigger: Trigger): boolean {
    const key = `${subject.id}\0${trigger.actor.id}`
    const now = this.host.now()
    for (const [entry, at] of this.refusedAt) if (now - at >= REFUSAL_REPLY_MS) this.refusedAt.delete(entry)
    if (this.refusedAt.has(key)) return true
    this.refusedAt.set(key, now)
    return false
  }

  /**
   * Whether a message belongs to a rule: its conversation, optionally its sender, and its text.
   *
   * The match is timed because it runs on this thread: an expression the save-time checks let through can still backtrack on
   * one message, and a rule that did would block every Source and every turn. Such a rule is disabled for the rest of the
   * process, this message is treated as not its own, and the panel reads the problem.
   * @param routine The rule to match.
   * @param trigger The message a Source received.
   * @param conversation The conversation the message was written in.
   * @param text The message text, with its whitespace normalized.
   * @returns Whether the message belongs to the rule.
   */
  private matches(routine: Routine, trigger: Trigger, conversation: string, text: string): boolean {
    if (routine.when.group !== conversation) return false
    if (routine.when.sender && !senderIs(trigger, routine.when.sender)) return false
    const source = routine.when.matches
    if (!source) return true
    const started = Date.now()
    const matched = this.pattern(source).test(text)
    const elapsed = Date.now() - started
    if (elapsed <= this.matchBudget()) return matched
    this.disable(routine, elapsed)
    return false
  }

  /** The match budget that holds now, read before every match so a case can change it without rebuilding the rule set. */
  private matchBudget(): number { return typeof this.slowMatchMs === 'function' ? this.slowMatchMs() : this.slowMatchMs }

  /** Disables one rule for this process, once, and tells the panel why: a second message must not run its command. */
  private disable(routine: Routine, elapsed: number): void {
    if (this.disabled.has(routine.id)) return
    const detail = `Routine "${routine.name}" 的正则过慢（${elapsed}ms），已被停用`
    this.disabled.set(routine.id, routine.when.matches ?? '')
    this.host.logger.warn('dsh-superagent: %s', detail)
    this.host.health.set({ state: 'error', at: nowIso(this.host.now()), detail })
  }

  /**
   * Whether this rule is still disabled for the expression it holds now. A saved expression that differs re-enables it:
   * the slow match is not the one the rule would run, so nobody has to restart the process to fix a typo'd pattern.
   * @param routine The rule as the settings hold it now.
   * @returns Whether the rule is disabled for its current expression.
   */
  private isDisabled(routine: Routine): boolean {
    const slow = this.disabled.get(routine.id)
    if (slow === undefined) return false
    if (slow === (routine.when.matches ?? '')) return true
    this.disabled.delete(routine.id)
    return false
  }

  /**
   * Turns a command's raw result into the record and the one message that reports it.
   * @param raw The command's captured output.
   * @param timeoutSeconds The limit it ran under, which a timeout names.
   * @param tail The line the report closes with, such as how to confirm; it keeps words of its own.
   * @param head Writes the message's first line once the outcome is known.
   * @returns Whether the command succeeded, what the record keeps, and the message text.
   */
  private compose(raw: ShellOutcome, timeoutSeconds: number, tail: string, head: (found: { ok: boolean; error?: string }) => string,
    copyable = true): { ok: boolean; outcome: RoutineOutcome; text: string } {
    const ok = raw.exitCode === 0 && !raw.timedOut && raw.stdout.length > 0
    const error = ok ? undefined : raw.timedOut ? `超时（超过 ${timeoutSeconds} 秒）`
      : raw.error ?? (raw.exitCode !== 0 ? `退出码 ${raw.exitCode ?? '未知'}` : '命令没有输出')
    // A failure is explained by what the command said it could not do, a success by what it printed.
    const body = ok ? raw.stdout : raw.stderr || raw.stdout
    const first = head({ ok, ...error === undefined ? {} : { error } })
    // Markdown is what the conversation renders. The one line a person may need to copy goes in a fence of its own, right
    // below the summary; every other line goes in a quote, so its breaks and `====` rules stay literal without a wall of
    // code. A command that prints no copy line gets no first fence at all.
    const build = (budget: number): { text: string; summary: string } => {
      const report = reportBody(body, budget, copyable)
      const copy = report.copy === undefined ? '' : `\`\`\`\n${unfenced(report.copy)}\n\`\`\``
      // A table for the labeled lines, a paragraph for everything else: a quote collapses into one block in the chat.
      const rendered = renderBlocks(reportBlocks(report.lines))
      const bodyText = [rendered, ...report.cut ? ['…'] : []].filter(part => part.length > 0).join('\n\n')
      const summary = [report.copy, ...report.lines].filter((line): line is string => line !== undefined && line.length > 0)
        .join('\n') + (report.cut ? '\n…' : '')
      return { text: reportText(first, copy, bodyText, tail), summary }
    }
    let budget = Math.max(0, IM_WORDS - wordCount(first) - wordCount(tail) - 4)
    let built = build(budget)
    // Separators and the head's own digits can cost a word or two; shorten the readable lines until the whole message fits.
    while (wordCount(built.text) > IM_WORDS && budget > 0) {
      budget = Math.max(0, budget - 5)
      built = build(budget)
    }
    return { ok, text: built.text,
      outcome: { ok, exitCode: raw.exitCode, timedOut: raw.timedOut, summary: built.summary, ...error === undefined ? {} : { error } } }
  }

  /** Whether a run's wait for its confirmation is over. */
  private lapsed(run: RoutineRun): boolean { return !!run.expiresAt && run.expiresAt <= nowIso(this.host.now()) }

  /**
   * Runs one command line under the shutdown signal of this orchestrator.
   * @param env Variables this one command adds to the minimal environment, such as what a confirmation asked for.
   */
  private command(command: string, stdin: string | undefined, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<ShellOutcome> {
    return shell(command, { stdin, timeoutMs, signal: this.host.lifetime, ...env === undefined ? {} : { env } })
  }

  /** Queues one message for the conversation a report or a refusal goes to. */
  private send(from: { source: string; report: string }, id: string, text: string): void {
    this.host.outbox.send({ id, channel: reportChannel(from.source, from.report), text, kind: 'notice', purpose: 'answer' })
  }

  /** Reports a run as a system problem when it failed or expired, and clears it when a later one succeeded. */
  private problem(run: RoutineRun, state: string): void {
    // Shutdown stopped waiting for this run and the board is on its way out; its failure is already recorded.
    if (this.closing) return
    const healthy = state === 'succeeded' || state === 'confirmed'
    this.host.health.set({ state: healthy ? 'ready' : 'error', at: nowIso(this.host.now()),
      detail: `Routine "${run.routineName}" #${run.number} ${state}` })
  }

  /** Keeps one background command in view until it settles, so shutdown waits for it and a failure is not lost. */
  private track(id: string, work: Promise<void>): void {
    this.running.set(id, work)
    const settled = work.catch(error => { this.report(error) }).finally(() => { this.running.delete(id) })
    void settled
  }

  /**
   * Reports a command that threw, unless shutdown already recorded its run. A Store closed under a command still running
   * makes its write fail; that failure must not surface as an unhandled rejection of the shutdown itself.
   * @param error What the command's work threw.
   */
  private report(error: unknown): void {
    if (this.closing) return
    try {
      this.host.health.set({ state: 'error', at: nowIso(this.host.now()), detail: `A routine command failed: ${String(error).slice(0, 200)}` })
    } catch {
      // The process is shutting down and nothing is left to report to; the run's own record already failed.
    }
  }
}

/** Joins the lines of one report, leaving out the empty ones. */
const reportText = (...parts: string[]): string => parts.filter(part => part.length > 0).join('\n\n')

/** The address a routine's result goes to: the report conversation, on the Source that received the message. */
function reportChannel(source: string, conversation: string): ChannelRef {
  return { source, thread: `${source}:${conversation}`, address: { [conversationKeys(source).address]: conversation } }
}

/**
 * The rows the overview lists for the newest runs.
 * @param run The recorded run.
 * @param now The current time, in milliseconds, at which a lapsed wait reads as expired.
 * @returns The row, with the status that holds now.
 */
export function runRow(run: RoutineRun, now: number): RoutineRunRow {
  const lapsed = run.status === 'pending' && !!run.expiresAt && run.expiresAt <= nowIso(now)
  // The confirmation command's reason is the run's failure when that is the step that failed; the run's own otherwise.
  const error = run.outcome?.error ?? (run.status === 'failed' ? run.confirmed?.outcome?.error : undefined)
  return { id: run.id, routine: run.routine, routineName: run.routineName, number: run.number, message: run.message,
    group: run.group, report: run.report, status: lapsed ? 'expired' : run.status, startedAt: run.startedAt,
    ...run.endedAt === undefined ? {} : { endedAt: run.endedAt }, ...run.outcome ? { exitCode: run.outcome.exitCode } : {},
    summary: run.outcome?.summary ?? '', ...run.expiresAt === undefined ? {} : { expiresAt: run.expiresAt },
    ...error === undefined ? {} : { error },
    ...run.confirmed ? { confirm: { at: run.confirmed.at, by: run.confirmed.by,
      ...run.confirmed.outcome ? { ok: run.confirmed.outcome.ok } : {} } } : {} }
}

/**
 * The one gate a Source's Trigger passes before the Engine sees it: a rule that matches takes the message, and every other
 * message reaches `receive` unchanged.
 * @param routines The rules of this installation.
 * @param receive What the Engine does with a message no rule took.
 * @returns The gate a Source's `receive` runs.
 */
export function routineGate(routines: Pick<Routines, 'handle'>, receive: (trigger: Trigger) => ReceiveResult):
  (trigger: Trigger) => ReceiveResult {
  return trigger => routines.handle(trigger) ? 'stored' : receive(trigger)
}
