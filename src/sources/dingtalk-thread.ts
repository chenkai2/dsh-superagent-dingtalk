/**
 * Thread attribution for a group that receives another group's replies: a message written as an answer there belongs on the
 * Thread of the group whose ticket it answers, so the Executor reads it as that ticket's input instead of as a new request.
 */
import { askedTicket, liveTicket, threadKey, type ThreadRef } from '../core/index.ts'
import { KV } from '../kv.ts'
import { replySourcesOf, type DingtalkConfig } from './dingtalk-config.ts'
import { dingtalkThreadId, type DingtalkMessageInput } from './dingtalk-trigger.ts'
import type { SourceContext } from './host.ts'

const SOURCE = 'dingtalk'

/**
 * What the Source decided about a message's Thread: the conversation it arrived in, an answer on another group's Thread, or a
 * mapping ambiguity it reports instead of guessing which group's Thread to use.
 */
export type ThreadDecision =
  /** The message keeps the Thread of the conversation it arrived in. */
  | { kind: 'arrival' }
  /** The message answers a Ticket another group opened, so it takes that Thread. */
  | { kind: 'answer'; thread: string; ticketId: string; group: string }
  /** Several groups send their replies here, so no single group's Thread can be chosen; `note` says so for health reports. */
  | { kind: 'ambiguous'; note: string; groups: string[] }

/** The label a group is reported by: the name the Source recorded for it, and its ID when nothing recorded one. */
const groupLabel = (host: Pick<SourceContext, 'state'>, group: string): string =>
  (host.state.get(KV.sources.labels(SOURCE)) ?? {})[group] ?? group

/**
 * The Ticket that would take an unaddressed person's message on `group`'s Thread, by the rule Intake applies on arrival: the
 * Ticket that asked a question, or the only open Ticket following that Thread. Several Tickets with no single question leave
 * the message ambiguous, exactly as they do on arrival, so none is chosen here either.
 * @param host The Source context, whose Thread and Ticket repositories the answer reads.
 * @param group The group whose Thread would own the message.
 * @returns The Thread's id and the Ticket id that takes the message, or `undefined` when no single Ticket would.
 */
export function answeringThread(host: Pick<SourceContext, 'threads' | 'tickets'>, group: string):
  { thread: string; ticketId: string } | undefined {
  const thread = dingtalkThreadId(group)
  const ref: ThreadRef = { source: SOURCE, id: thread }
  const subscriptions = host.threads.get(threadKey(ref))?.subscriptions ?? []
  const open = [...new Set(subscriptions)].flatMap(id => {
    const ticket = host.tickets.get(id)
    return ticket && liveTicket(ticket) ? [[id, { ticket }] as const] : []
  })
  if (!open.length) return undefined
  const ticketId = askedTicket(open) ?? (open.length === 1 ? open[0]![0] : undefined)
  return ticketId ? { thread, ticketId } : undefined
}

/**
 * Decides which Thread a message belongs to when its conversation is a reply target. Only an unaddressed person's message
 * answers a Ticket: one that addresses the agent is a request of its own, and a robot's message is context the Ticket reads
 * from its own Thread. One group sending its replies here is exact; several make the reverse mapping ambiguous, and the
 * message stays on its own Thread with a note rather than being attached to a guess.
 * @param host The Source context, whose Thread and Ticket repositories and recorded names the decision reads.
 * @param config The configuration in force when the message arrived.
 * @param input The message as its transport normalized it.
 * @returns The Thread to use, and why, as a {@link ThreadDecision}.
 */
export function threadDecision(host: Pick<SourceContext, 'threads' | 'tickets' | 'state'>, config: DingtalkConfig,
  input: DingtalkMessageInput): ThreadDecision {
  const groups = replySourcesOf(config, input.conversationId)
  if (!groups.length || !input.human || input.direct || input.mentioned) return { kind: 'arrival' }
  const answering = groups.flatMap(group => {
    const found = answeringThread(host, group)
    return found ? [found] : []
  })
  if (!answering.length) return { kind: 'arrival' }
  if (groups.length > 1) {
    const named = groups.map(group => `「${groupLabel(host, group)}」`).join('')
    return { kind: 'ambiguous', groups, note: `回复目标 ${input.conversationId} 同时是${named}的回复目标，`
      + '无法确定这张单属于哪个群；消息按本群线程处理，不猜。' }
  }
  return { kind: 'answer', ...answering[0]!, group: groups[0]! }
}
