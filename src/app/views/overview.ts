/** Overview view: active system problems, tickets awaiting human action, executor load, and 24-hour trigger flow. */
import { reasonText, ticketStage, type Decision, type Thread } from '../../core/index.ts'
import type { Health } from '../../sources/host.ts'
import type { Localized } from '../../sources/kind.ts'
import type { SetupProblem } from '../../setup.ts'
import { anyoneAllowed } from '../../policy.ts'
import { runRow } from '../routines.ts'
import type { Receipt, Store } from '../store.ts'
import { awaitingEval, dayAgo, newestFirst, ownersOf, snapshot, threadSummary, type ViewHost } from './records.ts'
import { sourceHealth, type HealthMap } from './sources.ts'
import { ticketRow, type ExecutorLoad } from './tickets.ts'
import { preview } from './text.ts'

/** How many routine runs the overview lists: enough to see a report and the run it confirmed, not a log. */
const ROUTINE_RUNS = 20
/** Threads whose latest decision since `since` is an undismissed `unavailable` eval and that are neither evaluating nor queued. */
function unjudged(store: Store, since: string): { thread: Thread; decision: Decision }[] {
  const seen = new Set<string>()
  const queue = { store, owners: ownersOf(store) }
  return store.read.decisionsOfKinds(['unavailable'], 200).filter(decision => decision.at >= since).flatMap(decision => {
    if (seen.has(decision.threadKey)) return []
    seen.add(decision.threadKey)
    const thread = store.threads.get(decision.threadKey)
    if (!thread || thread.evaluating || awaitingEval(queue, thread).length || decision.dismissed) return []
    if (store.decisions.byThread(thread.key).at(-1)?.id !== decision.id) return []
    return [{ thread, decision }]
  })
}
/** Reports error health when any thread has an undismissed `unavailable` eval from the last hour without a newer decision or active eval. */
export function evalsHealth(store: Store, now = Date.now()): Health {
  const since = new Date(now - 3_600_000).toISOString()
  const open = unjudged(store, since)
  if (!open.length) return { state: 'ready', detail: 'No unavailable Eval in the last hour' }
  const latest = open[0]!.decision
  return { state: 'error', at: latest.at, detail: `${open.length} Eval(s) unavailable in the last hour without a later judgement; `
    + `the latest on ${latest.threadKey}: ${reasonText(latest.reason)}` }
}
/** One failed reply as the problem list shows it: a retrying message, or a coalesced group of messages that ended failed. */
interface OutgoingProblem {
  id: string
  channel: Receipt['channel']
  text: string
  attempts: number
  error: string
  /** How many messages this line stands for: one per retrying message, or every message of the conversation with the same permanent cause. */
  count: number
  /** The actionable sentence of a terminal failure, which the panel shows instead of the raw error. */
  reason?: Localized
  traceId?: string
  errorCode?: string
  terminal?: true
}
/**
 * The outbound problems the overview lists. A permanent failure repeats for every message of one conversation, so those
 * are coalesced by conversation and cause, keeping the newest one's reason and trace: one line per real problem, not one
 * per queued message. Retrying failures are coalesced the same way, so a backlog reports its cause once.
 */
function outgoingProblems(store: Store): OutgoingProblem[] {
  const found = new Map<string, OutgoingProblem>()
  for (const item of store.read.failingReplies()) {
    const key = `${item.channel.thread}\u0000${item.error}`
    const existing = found.get(key)
    if (existing) { existing.count++; existing.attempts = Math.max(existing.attempts, item.attempts); continue }
    found.set(key, { id: item.id, channel: item.channel, text: preview(item.text), attempts: item.attempts, error: item.error, count: 1 })
  }
  // Newest first, so the line a person reads carries the newest trace of its conversation and cause.
  for (const item of store.read.failedReplies()) {
    const { failure } = item
    if (!failure) continue
    const key = `failed\u0000${item.channel.thread}\u0000${failure.code}`
    const existing = found.get(key)
    if (existing) { existing.count++; continue }
    found.set(key, { id: item.id, channel: item.channel, text: preview(item.text), attempts: 0, error: failure.detail, count: 1,
      reason: failure.reason, terminal: true, ...failure.traceId ? { traceId: failure.traceId } : {},
      ...failure.errorCode ? { errorCode: failure.errorCode } : {} })
  }
  return [...found.values()]
}
/**
 * Builds the operator overview: active system problems, the newest routine runs, tickets awaiting human action, executor
 * load, and 24-hour trigger flow.
 * @param setup - Setup problem to surface first (where setup stopped, or a Source paused by setup).
 */
export function overview(host: ViewHost, health: HealthMap, policyVersionValue: string, load: ExecutorLoad, setup?: SetupProblem) {
  const { store, sources } = host
  const view = snapshot(host)
  const settings = store.settings()
  const now = new Date().toISOString(), since = dayAgo()
  const evaluating = store.threads.active().filter(thread => thread.evaluating)
  const instances = sources.instances()
  const running = instances.filter(instance => instance.enabled && instance.installed).map(instance => sourceHealth(sources, instance, health))
  // Exclude source-owned and policy-sync health entries so only core runtime errors surface as `runtime-error`.
  const sourceParts = new Set(instances.flatMap(instance => sources.kind(instance.kind)?.health ?? []))
  const problems = [
    ...(setup ? [{ kind: 'setup' as const, ...setup }] : []),
    ...(running.length ? [] : [{ kind: 'no-source' as const }]),
    // Only allowed senders can originate work, so empty allowlists mean no request can ever become a ticket.
    ...(anyoneAllowed(settings) ? [] : [{ kind: 'no-allowed' as const }]),
    ...running.flatMap(source => source.health.filter(item => item.state === 'error').map(item => ({ kind: 'source-error' as const, source: { id: source.id, title: source.title, health: item } }))),
    ...(settings.paused ? [{ kind: 'executor-paused' as const }] : []),
    // Unavailable Evals behind the `evals` health entry are listed individually as `eval-unavailable` below.
    ...Object.entries(health).filter(([name, item]) => item.state === 'error' && !sourceParts.has(name) && !name.startsWith('sync:')
      && name !== 'evals')
      .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
    ...evaluating.filter(thread => thread.evaluating!.deadline < now)
      .map(thread => ({ kind: 'eval-overdue' as const, thread: threadSummary(view, thread) })),
    ...unjudged(store, since).map(({ thread, decision }) => ({ kind: 'eval-unavailable' as const, decisionId: decision.id,
      thread: threadSummary(view, thread), reason: decision.reason, triggerId: decision.triggerIds[0] ?? '' })),
    ...outgoingProblems(store).map(outgoing => ({ kind: 'outgoing' as const, outgoing })),
  ]
  const open = store.tickets.open().sort(newestFirst)
  const stats = Object.values(store.read.triggerStats(since))
  const received = stats.reduce((sum, item) => sum + item.received, 0), filtered = stats.reduce((sum, item) => sum + item.filtered, 0)
  const judgement = store.read.flow(since)
  return {
    problems,
    // The newest routine runs, with the status each holds now: one waiting for a confirmation past its deadline is expired.
    routines: { runs: store.routines.recent(ROUTINE_RUNS).map(run => runRow(run, Date.now())) },
    person: open.filter(ticket => ticketStage(ticket).stage === 'person').map(ticket => ticketRow(view, ticket)),
    executor: { ...load, maxWorkers: settings.executor.maxWorkers, idle: open.filter(ticket => ticketStage(ticket).stage === 'idle').length },
    flow: { received, filtered, triggers: received - filtered, judged: judgement.judged, accepted: judgement.accepted,
      evaluating: evaluating.length, dropped: store.read.droppedSince(since) },
    policyVersion: policyVersionValue,
  }
}
export type OverviewView = ReturnType<typeof overview>
