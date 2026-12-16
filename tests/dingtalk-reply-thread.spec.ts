/** A reply group's messages: an answer there joins the ticket's Thread, and everything else stays on the group's own. */
import { afterEach, expect, it, vi } from 'vitest'
import type { Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { DingtalkConfigSchema, type DingtalkConfig } from '../src/sources/dingtalk-config.ts'
import { ingressInput } from '../src/sources/dingtalk-loops.ts'
import { threadDecision } from '../src/sources/dingtalk-thread.ts'
import { dingtalkTrigger, type DingtalkMessageInput } from '../src/sources/dingtalk-trigger.ts'
import { dingtalkKind } from '../src/sources/dingtalk.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

/** The group that takes tickets, the group its replies go to, and a second group that also answers there. */
const SOURCE_GROUP = 'cid/sourceGroup'
const REPLY_GROUP = 'cid/replyGroup'
const OTHER_SOURCE = 'cid/otherSource'
const GROUP = DingtalkConfigSchema.parse({
  groups: [{ conversationId: SOURCE_GROUP, name: '工单群', listen: 'mentions', replyConversationId: REPLY_GROUP },
    { conversationId: REPLY_GROUP, name: '回复群', listen: 'all' }] }).groups

const started: Host[] = []
/** A host with the DingTalk Source registered, its groups configured, and the sender allowed to originate work. */
async function hostWith(groups: unknown): Promise<Host> {
  const h = await startRuntime()
  started.push(h)
  h.runtime.sources.register(dingtalkKind)
  const stored = h.runtime.store.settings()
  // The names `refreshGroupNames` records, which the body and the ambiguity note read.
  h.runtime.store.set(KV.sources.labels('dingtalk'), { [SOURCE_GROUP]: '工单群', [OTHER_SOURCE]: '另一个工单群', [REPLY_GROUP]: '回复群' })
  h.runtime.store.saveSettings({ ...stored,
    sources: { ...stored.sources, dingtalk: { enabled: true, config: { dwsCli: 'dws', streamRobotCode: 'robot-code', groups } } },
    policy: { ...stored.policy, sources: { ...stored.policy.sources, dingtalk: { allowed: [{ id: 'DXiPuser', name: '陈凯' }] } } } })
  return h
}
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

const settings = (h: Host): DingtalkConfig => h.runtime.sources.instance<DingtalkConfig>('dingtalk')!.config
/** One message as a transport normalizes it, passed through the ingress both transports share. */
function message(h: Host, conversationId: string, overrides: Partial<DingtalkMessageInput> = {}): Trigger {
  const host = h.runtime.context(dingtalkKind)
  const input: DingtalkMessageInput = { messageId: `msg-${conversationId}-${overrides.text ?? 'x'}`, conversationId,
    at: '2026-12-16 10:00:00', text: '修复登录按钮', senderId: 'DXiPuser', senderName: '陈凯', human: true, direct: false,
    mentioned: false, ...overrides }
  return dingtalkTrigger(ingressInput(host, settings(h), input))!
}
/** The `dws` argv its sends made, so a test reads where a message actually went. */
function sentArgv(): string[][] {
  const calls: string[][] = []
  vi.mocked(Commands.prototype.run).mockImplementation(async (_program, args) => { calls.push([...args]); return '{"ok":true,"data":{}}' })
  return calls
}

it('joins the ticket Thread an answer belongs to, while replying in the group it was written in', async () => {
  const h = await hostWith(GROUP)
  const calls = sentArgv()
  const asked = message(h, SOURCE_GROUP, { text: '修复登录按钮', mentioned: true })
  // The request came from the ticket group, and its replies already go to the reply group.
  expect([asked.threads, asked.channel!.address.conversationId]).toEqual([[{ source: 'dingtalk', id: `dingtalk:${SOURCE_GROUP}` }], REPLY_GROUP])
  const { ticket } = await h.acceptedTicket(asked)

  // An unaddressed person's message in the reply group answers that ticket, so it takes the ticket's Thread.
  const answer = message(h, REPLY_GROUP, { text: '登录按钮要用禁用态', mentioned: false })
  expect(answer.threads).toEqual([{ source: 'dingtalk', id: `dingtalk:${SOURCE_GROUP}` }])
  // It is still sent where it was written, never into the ticket group.
  expect([answer.channel!.address.conversationId, answer.channel!.thread]).toEqual([REPLY_GROUP, `dingtalk:${REPLY_GROUP}`])
  h.runtime.receive(answer)
  expect(h.runtime.store.tickets.get(ticket.id)!.inputs.map(input => input.kind === 'trigger' ? input.triggerId : input.id))
    .toContain(answer.id)
  expect(h.runtime.store.tickets.open()).toHaveLength(1)

  // A reply for the ticket goes to the reply group under the ticket's Thread, which is the group that asked.
  h.runtime.outbox.send({ id: 'the-result', channel: ticket.channels[0]!, text: '修好了', kind: 'reply', purpose: 'result', ticketId: ticket.id })
  await h.runtime.sendReplies()
  const receipt = h.runtime.store.receipts.get('the-result')!
  expect([receipt.channel.address.conversationId, receipt.channel.thread, h.runtime.outbox.status('the-result')])
    .toEqual([REPLY_GROUP, `dingtalk:${SOURCE_GROUP}`, 'sent'])
  expect(calls.at(-1)).toEqual(expect.arrayContaining(['--conversation-id', REPLY_GROUP]))
})

it('opens its own ticket in the reply group when the other group has no open ticket to answer', async () => {
  const h = await hostWith(GROUP)
  const arrival = message(h, REPLY_GROUP, { text: '顺便把标题也改一下', mentioned: false })
  // Nothing open on the ticket group's Thread, so the message keeps the Thread of the group it was written in.
  expect(arrival.threads).toEqual([{ source: 'dingtalk', id: `dingtalk:${REPLY_GROUP}` }])
  h.runtime.receive(arrival)
  expect(h.runtime.store.tickets.open()).toHaveLength(0)
  expect(h.runtime.store.triggers.disposition(arrival.id)?.fanout ?? []).toEqual([])
})

it('reports a reply group that several groups answer to instead of guessing which Thread it means', async () => {
  const h = await hostWith([{ conversationId: SOURCE_GROUP, name: '工单群', listen: 'mentions', replyConversationId: REPLY_GROUP },
    { conversationId: OTHER_SOURCE, name: '另一个工单群', listen: 'mentions', replyConversationId: REPLY_GROUP },
    { conversationId: REPLY_GROUP, name: '回复群', listen: 'all' }])
  const first = await h.acceptedTicket(message(h, SOURCE_GROUP, { text: '修复登录按钮', mentioned: true }))
  const second = await h.acceptedTicket(message(h, OTHER_SOURCE, { text: '加一个导出按钮', mentioned: true }))
  // Two groups answer here now, so a message cannot be placed against one of their Threads.
  const arrival = message(h, REPLY_GROUP, { text: '两个都要', mentioned: false })
  expect(arrival.threads).toEqual([{ source: 'dingtalk', id: `dingtalk:${REPLY_GROUP}` }])
  h.runtime.receive(arrival)
  expect(h.runtime.store.tickets.get(first.ticket.id)!.inputs.some(input => input.kind === 'trigger' && input.triggerId === arrival.id)).toBe(false)
  expect(h.runtime.store.tickets.get(second.ticket.id)!.inputs.some(input => input.kind === 'trigger' && input.triggerId === arrival.id)).toBe(false)
  const detail = h.runtime.health.dingtalk?.detail ?? ''
  // The note names the groups, so an operator can act on it without looking the IDs up.
  expect(detail).toContain('「工单群」「另一个工单群」')
  expect(detail).toContain('无法确定这张单属于哪个群')
})

it('leaves a message written in the ticket group on that group’s own Thread', async () => {
  const h = await hostWith(GROUP)
  const asked = message(h, SOURCE_GROUP, { text: '修复登录按钮', mentioned: true })
  expect([asked.threads, asked.channel!.address, asked.channel!.thread]).toEqual([[{ source: 'dingtalk', id: `dingtalk:${SOURCE_GROUP}` }],
    { conversationId: REPLY_GROUP, messageId: asked.meta.messageId, replyFrom: SOURCE_GROUP, replyFromName: '工单群' },
    `dingtalk:${SOURCE_GROUP}`])
  const decision = threadDecision(h.runtime.context(dingtalkKind), settings(h), { messageId: 'm', conversationId: SOURCE_GROUP,
    at: 1, text: '修复登录按钮', senderId: 'DXiPuser', human: true, direct: false, mentioned: true })
  expect(decision).toEqual({ kind: 'arrival' })
})
