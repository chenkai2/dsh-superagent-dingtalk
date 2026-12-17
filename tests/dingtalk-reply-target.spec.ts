/** The DingTalk Source's reply target: a group that takes tickets answers in the group its configuration names. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { sendDingtalk } from '../src/sources/dingtalk-channel.ts'
import { DingtalkConfigSchema, isReplyTarget, type DingtalkConfig } from '../src/sources/dingtalk-config.ts'
import { replyTargetFor } from '../src/sources/dingtalk-groups.ts'
import { ingressInput, runDingtalk } from '../src/sources/dingtalk-loops.ts'
import { dingtalkTrigger, type DingtalkReplyTarget } from '../src/sources/dingtalk-trigger.ts'
import { dingtalkKind } from '../src/sources/dingtalk.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Trigger } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

/** The group that only takes tickets, and the group every reply goes to. */
const SOURCE_GROUP = 'cid/sourceGroup'
const REPLY_GROUP = 'cid/replyGroup'
/** The configuration under test: one listened group, whose replies answer in `REPLY_GROUP` unless `reply` is false. */
const config = ({ reply = true, listenedReply = false }: { reply?: boolean; listenedReply?: boolean } = {}): DingtalkConfig =>
  DingtalkConfigSchema.parse({ dwsCli: 'dws', streamRobotCode: 'robot-code',
    groups: [{ conversationId: SOURCE_GROUP, name: '工单群', ...reply ? { replyConversationId: REPLY_GROUP } : {} },
      ...listenedReply ? [{ conversationId: REPLY_GROUP, name: '通知群' }] : []] })
/** A message a person addressed to the agent in the source group, as either transport normalizes it. */
const trigger = (replyTo?: DingtalkReplyTarget) => dingtalkTrigger({ messageId: 'msg1', conversationId: SOURCE_GROUP,
  at: '2026-12-16 10:00:00', text: '修复登录按钮', senderId: 'DXiPuser', senderName: '陈凯', human: true, direct: false,
  mentioned: true, ...replyTo ? { replyTo } : {} })!
/** The acknowledgement the accept of that request queues, for a Channel. */
const reply = (channel: OutboundMessage['channel'], overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({ id: 'm1',
  channel, text: '收到：修复登录按钮', kind: 'acknowledgement', purpose: 'acknowledgement', ...overrides })

/** A Source context over a fixed state map, for one ingress run. */
const contextState = (values: Map<string, unknown>) => ({
  get: <V,>(key: string) => values.get(key) as V | undefined,
  set: <V,>(key: string, value: V | undefined) => { values.set(key, value) },
  keys: () => [],
}) as unknown as Pick<SourceContext, 'state'>['state']

/** A host this test started, stopped when the test ends whatever it did. */
const started: Host[] = []
const runtime = async (): Promise<Host> => {
  const host = await startRuntime()
  started.push(host)
  return host
}
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

/**
 * Registers the DingTalk Source with `settings` on the running host, and records every `dws` argv a send makes.
 * @param h The running host.
 * @param settings The Source configuration the host then holds.
 * @returns The recorded argvs, in call order.
 */
function dingtalkRuntime(h: Host, settings: DingtalkConfig): string[][] {
  h.runtime.sources.register(dingtalkKind)
  const stored = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...stored, sources: { ...stored.sources, dingtalk: { enabled: true, config: settings } } })
  const calls: string[][] = []
  vi.mocked(Commands.prototype.run).mockImplementation(async (_program, args) => { calls.push([...args]); return '{"ok":true,"data":{}}' })
  return calls
}

/** A Source context whose one send command records its argv and answers as the `dws` envelope does. */
function dwsHost(settings: DingtalkConfig, run: (args: string[]) => Promise<string> = async () => '{}') {
  const calls: string[][] = []
  const commands = { run: vi.fn(async (_cli: string, args: string[]) => { calls.push([...args]); return await run(args) }) }
  return { host: { commands: commands as unknown as Commands, config: <C,>() => settings as C }, calls }
}

/** The `dws` envelope DingTalk prints when the robot is not in the group. */
const botRefusal = () => new CliError('business error: success=false (1)', 1, 1, { retryable: false, reason: 'business_error',
  traceId: 'trace-bot', errorCode: '1001', errorMessage: '错误描述: robot 不存在；解决方案:请确认 robotCode 是否正确' })

it('answers in the reply target while the Thread and the source conversation stay the group that asked', async () => {
  const h = await runtime()
  const calls = dingtalkRuntime(h, config())
  // The message arrives from the source group; the destination comes from the configuration, as both transports resolve it.
  const values = new Map<string, unknown>([[KV.sources.labels('dingtalk'), { [SOURCE_GROUP]: '工单群' }]])
  const asked = dingtalkTrigger(ingressInput({ state: contextState(values) } as never, config(), { messageId: 'msg1',
    conversationId: SOURCE_GROUP, at: '2026-12-16 10:00:00', text: '修复登录按钮', senderId: 'DXiPuser', senderName: '陈凯',
    human: true, direct: false, mentioned: true }))!
  // A Trigger records where the request was written, so the panel, the Thread and every read keep naming the source group.
  expect(asked.meta.conversationId).toBe(SOURCE_GROUP)
  expect(asked.threads).toEqual([{ source: 'dingtalk', id: `dingtalk:${SOURCE_GROUP}` }])
  // The address carries the destination and, beside it, the conversation the body names.
  expect(asked.channel!.address).toEqual({ conversationId: REPLY_GROUP, messageId: 'msg1', replyFrom: SOURCE_GROUP,
    replyFromName: '工单群' })
  // The reply target is not a listened group, and the message is delivered anyway rather than dropped as ignored.
  expect(h.runtime.sources.channelAllowed(asked.channel!)).toBe(true)
  h.runtime.outbox.send(reply(asked.channel!, { id: 'forwarded' }))
  await h.runtime.sendReplies()
  const receipt = h.runtime.store.receipts.get('forwarded')!
  expect([receipt.channel.address.conversationId, receipt.channel.thread, h.runtime.outbox.status('forwarded')])
    .toEqual([REPLY_GROUP, `dingtalk:${SOURCE_GROUP}`, 'sent'])
  expect(calls.at(-1)).toEqual(expect.arrayContaining(['--conversation-id', REPLY_GROUP]))
  expect(calls.at(-1)!.at(-1)).toContain('来自群 工单群')
})

it('answers in the group itself when no reply target is configured', async () => {
  const h = await runtime()
  const calls = dingtalkRuntime(h, config({ reply: false }))
  const asked = trigger()
  expect(asked.channel!.address).toEqual({ conversationId: SOURCE_GROUP, messageId: 'msg1' })
  h.runtime.outbox.send(reply(asked.channel!, { id: 'in-place' }))
  await h.runtime.sendReplies()
  const receipt = h.runtime.store.receipts.get('in-place')!
  expect([receipt.channel.address.conversationId, receipt.channel.thread, h.runtime.outbox.status('in-place')])
    .toEqual([SOURCE_GROUP, `dingtalk:${SOURCE_GROUP}`, 'sent'])
  expect(calls.at(-1)).toEqual(expect.arrayContaining(['--conversation-id', SOURCE_GROUP]))
  expect(calls.at(-1)!.at(-1)).not.toContain('来自群')
})

it('allows a reply to a group it does not listen to, and does not start listening to it', () => {
  const settings = config()
  expect(isReplyTarget(settings, REPLY_GROUP)).toBe(true)
  // Without this, the Outbox settles the message as `channelIgnored` and nobody in the reply group ever hears back.
  expect(dingtalkKind.channel!.allowed!({ conversationId: REPLY_GROUP }, settings)).toBe(true)
  // Being a destination grants no receive scope: the group is still not read, and not polled.
  expect(dingtalkKind.scope!({ meta: { conversationId: REPLY_GROUP, direct: false } }, settings))
    .toEqual({ listened: false, reason: 'chat_not_allowed' })
  expect(dingtalkKind.scope!({ meta: { conversationId: SOURCE_GROUP, direct: false } }, settings).listened).toBe(true)
  expect(settings.groups.map(group => group.conversationId)).toEqual([SOURCE_GROUP])
})

it('names the source group under the heading of a body sent elsewhere, and only then', async () => {
  const settings = config()
  const forwarded = reply(trigger({ conversationId: REPLY_GROUP, name: '工单群' }).channel!)
  const { host, calls } = dwsHost(settings)
  await sendDingtalk(host, forwarded)
  const sent = calls.at(-1)!.at(-1)!
  expect(sent.startsWith('### 👀 已收到\n\n来自群 工单群\n\n收到：修复登录按钮')).toBe(true)
  // A result keeps its heading and carries the same origin line.
  const result = reply(trigger({ conversationId: REPLY_GROUP, name: '工单群' }).channel!, { purpose: 'result', text: '修好了' })
  await sendDingtalk(host, result)
  expect(calls.at(-1)!.at(-1)!.startsWith('### ✅ 工单结果\n\n来自群 工单群\n\n修好了')).toBe(true)
  // A name the deployment never recorded falls back to the conversation ID's tail.
  await sendDingtalk(host, reply(trigger({ conversationId: REPLY_GROUP }).channel!))
  expect(calls.at(-1)!.at(-1)!.startsWith('### 👀 已收到\n\n来自群 sourceGroup\n\n收到：')).toBe(true)
  // A group that answers its own requests needs no reminder of where it is.
  const inPlace = dwsHost(config({ reply: false }))
  await sendDingtalk(inPlace.host, reply(trigger().channel!))
  const own = inPlace.calls.at(-1)!.at(-1)!
  expect(own.startsWith('### 👀 已收到\n\n收到：修复登录按钮')).toBe(true)
  expect(own).not.toContain('来自群')
})

it('sends the operator fallback to the reply target too, body unchanged', async () => {
  const { host, calls } = dwsHost(config(), async args => { if (args.includes('send-by-bot')) throw botRefusal(); return '{}' })
  const forwarded = reply(trigger({ conversationId: REPLY_GROUP, name: '工单群' }).channel!)
  await expect(sendDingtalk(host, forwarded)).resolves.toEqual({ status: 'sent', by: 'operator' })
  expect(calls).toHaveLength(2)
  expect(calls[0]).toEqual(expect.arrayContaining(['send-by-bot', '--conversation-id', REPLY_GROUP]))
  expect(calls[1]).toEqual(expect.arrayContaining(['send', '--conversation-id', REPLY_GROUP]))
  expect(calls[1]!.at(-1)).toContain('来自群 工单群')
  expect(calls[1]!.at(-1)).toContain('收到：修复登录按钮')
})

it('takes the reply target from the configuration and its name from the recorded group labels', () => {
  const state = (labels: Record<string, string> | undefined) => ({
    get: <V,>(key: string) => (key === KV.sources.labels('dingtalk') ? labels : undefined) as V | undefined,
    set: () => {},
    keys: <V,>(_family: never) => [] as string[],
  }) as unknown as Pick<SourceContext, 'state'>['state']
  const context = (labels: Record<string, string> | undefined) => ({ state: state(labels) })
  expect(replyTargetFor(context({ [SOURCE_GROUP]: '工单群', [REPLY_GROUP]: '工单接收群' }), config(), SOURCE_GROUP))
    .toEqual({ conversationId: REPLY_GROUP, name: '工单群' })
  // Without a recorded name the reply names the ID's tail instead, so the body still says where it came from.
  expect(replyTargetFor(context(undefined), config(), SOURCE_GROUP)).toEqual({ conversationId: REPLY_GROUP })
  expect(replyTargetFor(context(undefined), config(), 'cid/elsewhere')).toBeUndefined()
  expect(replyTargetFor(context(undefined), config({ reply: false }), SOURCE_GROUP)).toBeUndefined()
})

it('resolves the reply target where both transports hand a message to the Source', () => {
  const values = new Map<string, unknown>([[KV.sources.labels('dingtalk'), { [SOURCE_GROUP]: '工单群' }]])
  const context = { state: contextState(values) }
  const input = { messageId: 'msg1', conversationId: SOURCE_GROUP, at: 1_764_000_000_000, text: '修复登录按钮',
    senderId: 'DXiPuser', human: true, direct: false, mentioned: true }
  // The poll path reports no robot; the Stream path does, and both carry the destination the same way.
  expect(ingressInput(context as never, config(), input))
    .toMatchObject({ replyTo: { conversationId: REPLY_GROUP, name: '工单群' } })
  expect(ingressInput(context as never, config(), input, 'robot-code'))
    .toMatchObject({ robotCode: 'robot-code', replyTo: { conversationId: REPLY_GROUP, name: '工单群' } })
  expect(ingressInput(context as never, config({ reply: false }), input).replyTo).toBeUndefined()
})

it('answers in the reply group for a message the poll read, not for the group it was written in', async () => {
  const controller = new AbortController()
  const received: Trigger[] = []
  const page = JSON.stringify({ hasMore: false, messages: [{ messageId: 'msg-human', createTime: '2026-12-16 10:00:00',
    sender: '陈凯', senderId: 'DXiPuser', sendType: 'user', text: '@陈凯 修复登录按钮' }] })
  const values = new Map<string, unknown>([[KV.sources.labels('dingtalk'), { [SOURCE_GROUP]: '工单群' }]])
  const host = {
    commands: { run: async (_cli: string, args: string[]) => args.includes('list') ? page : '{}' } as unknown as Commands,
    config: <C,>() => config() as C,
    // The poll reads from a stored cursor, so the group must have been read before.
    state: { ...contextState(values), get: <V,>(key: string) => (key === KV.dingtalk.cursor(SOURCE_GROUP)
      ? '2026-12-16T01:00:00.000Z' : values.get(key)) as V | undefined },
    receive: async (trigger: Trigger) => { received.push(trigger); controller.abort() },
    report: () => {}, chat: () => ({}), logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await runDingtalk(host as never, controller.signal)
  expect(received.map(item => [item.channel!.address.conversationId, item.channel!.thread, item.channel!.address.replyFromName,
    item.meta.conversationId])).toEqual([[REPLY_GROUP, `dingtalk:${SOURCE_GROUP}`, '工单群', SOURCE_GROUP]])
})

it('tells the destination group where to answer a question, and keeps the in-group instruction otherwise', async () => {
  const { host, calls } = dwsHost(config())
  await sendDingtalk(host, reply(trigger({ conversationId: REPLY_GROUP, name: '工单群' }).channel!,
    { purpose: 'attention', text: '要不要合并？' }))
  const forwarded = calls.at(-1)!.at(-1)!
  expect(forwarded).toContain('### 🙋 需要你决定\n\n来自群 工单群\n\n要不要合并？')
  // The reply target is not read, so answering there would reach nobody.
  expect(forwarded).toContain('要回复请回到来源群')
  expect(forwarded).not.toContain('直接回复这条消息')
  const inPlace = dwsHost(config({ reply: false }))
  await sendDingtalk(inPlace.host, reply(trigger().channel!, { purpose: 'attention', text: '要不要合并？' }))
  expect(inPlace.calls.at(-1)!.at(-1)).toContain('直接回复这条消息告诉我你的决定')
})

it('asks for the answer in place once the destination group is read too', async () => {
  // A listened reply group carries its answer back to this Ticket, so sending the person to another group would be a detour.
  const listened = dwsHost(config({ listenedReply: true }))
  await sendDingtalk(listened.host, reply(trigger({ conversationId: REPLY_GROUP, name: '工单群' }).channel!,
    { purpose: 'attention', text: '要不要合并？' }))
  const forwarded = listened.calls.at(-1)!.at(-1)!
  expect(forwarded).toContain('来自群 工单群')
  expect(forwarded).toContain('直接回复这条消息告诉我你的决定')
  expect(forwarded).not.toContain('要回复请回到来源群')
})
