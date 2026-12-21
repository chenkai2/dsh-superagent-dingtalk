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
  /** The report number people quote; unique within its rule and never reused. */
  number: number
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
 * @param options The text for stdin (absent leaves it empty), the time limit, and the signal that stops the work.
 * @returns The captured output and how the command ended.
 */
export function shell(command: string, options: { stdin?: string | undefined; timeoutMs: number; signal: AbortSignal }):
  Promise<ShellOutcome> {
  return new Promise(resolve => {
    // A process group of its own: a timeout or a shutdown then stops the command's children too. Killing the shell alone
    // leaves a pipeline's `sleep` holding the output pipes, so `close` waits for it instead of for the timeout.
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'], env: routineEnvironment(), detached: true })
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

/**
 * Shortens output to whole lines that fit `budget` words, dropping blank lines first.
 *
 * A report is posted as Markdown, and a line cut in the middle reads as a broken sentence — `开售:…` is the case that
 * taught this. A line that does not fit is dropped with the rest, and an ellipsis line says so.
 * @param text The text, such as a command's output.
 * @param budget The words the message has left for it.
 * @returns Whole lines that fit, with one ellipsis line where something was dropped.
 */
export function clampLines(text: string, budget: number): string {
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim().length > 0)
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const words = wordCount(line)
    if (used + words > budget) break
    kept.push(line)
    used += words
  }
  if (kept.length === lines.length) return kept.join('\n')
  return kept.length ? `${kept.join('\n')}\n…` : '…'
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

/** A person's confirmation, as the rule's words read it: the number it quotes, and the rule it names when it names one. */
interface ConfirmAttempt { number?: number; routine?: Routine }

/**
 * Reads `text` as a confirmation of one of `rules`: `<keyword> <name> #N`, `<keyword> #N`, or the keyword alone.
 * @param rules The rules whose reports go to the conversation the text was written in.
 * @param text The message text, with its whitespace normalized.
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
    const rules = this.host.rules().filter(rule => rule.enabled && !this.isDisabled(rule))
    if (!rules.length) return false
    const conversation = conversationOf(trigger)
    const text = trigger.text.replace(/\s+/g, ' ').trim()
    if (!conversation || !text) return false
    // A waiting run decides which rules answer a confirmation here: one whose report group was changed after the run
    // started still confirms that run, because the run recorded where it reported.
    const pending = rules.some(rule => rule.confirm) ? this.host.store.routines.pending(conversation) : []
    const confirmable = rules.filter(rule => rule.confirm
      && (rule.report.to === conversation || pending.some(run => run.routine === rule.id)))
    const attempt = confirmable.length ? confirmAttempt(confirmable, text) : undefined
    if (attempt) { this.confirm(trigger, attempt, conversation, pending); return true }
    const routine = rules.find(rule => this.matches(rule, trigger, conversation, text))
    if (!routine) return false
    this.start(routine, trigger, conversation)
    return true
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
      routine.confirm ? this.confirmInstruction(routine, run.number) : '',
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
      if (pending.length === 1) return this.accept(pending[0]!, trigger, rules, answer)
      if (pending.length === 0) return answer('现在没有待确认的例行任务。')
      return answer(`有多条待确认（${pending.map(run => `#${run.number}`).join('、')}），请回复「${keywordOf(pending[0])} #编号」。`)
    }
    const number = attempt.number
    const waiting = pending.filter(run => run.number === number)
    const subject = attempt.routine ? waiting.find(run => run.routine === attempt.routine!.id) : waiting.length === 1 ? waiting[0] : undefined
    if (subject) return this.accept(subject, trigger, rules, answer)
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
  private accept(subject: RoutineRun, trigger: Trigger, rules: readonly Routine[], answer: (text: string) => void): void {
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
    this.track(claimed.id, this.perform(routine, claimed, trigger))
  }

  /**
   * The lines that ask a person to confirm, with the instruction alone in a fence of its own so it can be copied whole.
   *
   * A number is unique within its rule, so `确认 #3` alone is enough unless more than one rule reports into this
   * conversation: the instruction then names the rule, because the same number may be waiting in another one.
   * @param routine The rule whose run waits for a confirmation.
   * @param number The run's number within its rule.
   * @returns One explanatory line, a blank line, and a fence holding only the instruction.
   */
  private confirmInstruction(routine: Routine, number: number): string {
    const { keyword, ttlHours } = routine.confirm!
    const reporting = this.host.rules().filter(rule => rule.confirm && rule.report.to === routine.report.to)
    const instruction = reporting.length > 1 ? `${keyword} ${routine.name} #${number}` : `${keyword} #${number}`
    return `回复下面的指令确认执行；${ttlHours} 小时内有效。\n\n\`\`\`\n${instruction}\n\`\`\``
  }

  /** Runs the confirmed command of `run` and records and reports its outcome. */
  private async perform(routine: Routine, claimed: RoutineRun, trigger: Trigger): Promise<void> {
    const raw = await this.command(routine.confirm!.command, routine.run.stdin === 'message' ? trigger.text : undefined,
      routine.run.timeoutSeconds * 1000)
    if (this.closing) return
    const built = this.compose(raw, routine.run.timeoutSeconds, '',
      found => found.ok ? `确认 #${claimed.number} 已执行（「${routine.name}」下一步，退出码 0）`
        : `确认 #${claimed.number} 执行失败：${found.error ?? ''}`)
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
  private compose(raw: ShellOutcome, timeoutSeconds: number, tail: string, head: (found: { ok: boolean; error?: string }) => string):
    { ok: boolean; outcome: RoutineOutcome; text: string } {
    const ok = raw.exitCode === 0 && !raw.timedOut && raw.stdout.length > 0
    const error = ok ? undefined : raw.timedOut ? `超时（超过 ${timeoutSeconds} 秒）`
      : raw.error ?? (raw.exitCode !== 0 ? `退出码 ${raw.exitCode ?? '未知'}` : '命令没有输出')
    // A failure is explained by what the command said it could not do, a success by what it printed.
    const body = ok ? raw.stdout : raw.stderr || raw.stdout
    const first = head({ ok, ...error === undefined ? {} : { error } })
    let budget = Math.max(0, IM_WORDS - wordCount(first) - wordCount(tail) - 4)
    let summary = clampLines(body, budget)
    // Markdown is what the conversation renders: inside a fence a line keeps its own text, so `====` stays a rule rather
    // than turning the line above it into a heading, and the line breaks the command printed survive.
    const quoted = (content: string): string => content.trim().length ? `\`\`\`\n${content}\n\`\`\`` : ''
    let text = reportText(first, quoted(summary), tail)
    // Separators and the head's own digits can cost a word or two; shorten the summary until the whole message fits.
    while (wordCount(text) > IM_WORDS && budget > 0) {
      budget = Math.max(0, budget - 5)
      summary = clampLines(body, budget)
      text = reportText(first, quoted(summary), tail)
    }
    return { ok, text, outcome: { ok, exitCode: raw.exitCode, timedOut: raw.timedOut, summary, ...error === undefined ? {} : { error } } }
  }

  /** Whether a run's wait for its confirmation is over. */
  private lapsed(run: RoutineRun): boolean { return !!run.expiresAt && run.expiresAt <= nowIso(this.host.now()) }

  /** Runs one command line under the shutdown signal of this orchestrator. */
  private command(command: string, stdin: string | undefined, timeoutMs: number): Promise<ShellOutcome> {
    return shell(command, { stdin, timeoutMs, signal: this.host.lifetime })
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
const reportText = (head: string, summary: string, tail: string): string => [head, summary, tail].filter(line => line.length > 0).join('\n\n')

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
