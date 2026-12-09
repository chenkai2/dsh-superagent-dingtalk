/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { dingtalkKind } from '../src/sources/dingtalk.ts'
import { dingtalkChannel } from '../src/sources/dingtalk-trigger.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { overview } from '../src/app/views/overview.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return { status: 'sent', by: 'bot' } }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})

/** The `dws` envelope a permanent refusal prints: the robot is not in the chat, with no retry to try. */
const refusal = () => new CliError('business error: success=false (1)', 1, 1, { retryable: false, reason: 'business_error',
  traceId: 'trace-bot', errorCode: '1001', errorMessage: '错误描述: robot 不存在；解决方案:请确认 robotCode 是否正确' })
/**
 * Points the DingTalk Source at `cid/A` with the given fallback, and makes every dws send answer `run`.
 * @returns The `run` argv of each send, in order.
 */
function dingtalkSends(h: Host, fallback: 'operator' | 'never', run: (args: string[]) => Promise<string>) {
  h.runtime.sources.register(dingtalkKind)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: {
    dwsCli: 'dws', streamRobotCode: 'robot-code', replyFallback: fallback, groups: [{ conversationId: 'cid/A' }] } } } })
  const calls: string[][] = []
  vi.mocked(Commands.prototype.run).mockImplementation(async (_program, args) => { calls.push(args); return await run(args) })
  return calls
}
const queueDingtalk = (h: Host, id: string) =>
  h.runtime.outbox.send({ id, channel: dingtalkChannel('cid/A', id), text: `消息 ${id}`, kind: 'reply' })
const outgoing = (h: Host) => overview({ store: h.runtime.store, sources: h.runtime.sources, links: h.runtime.links() },
  {}, 'v1', { running: 0, queued: 0 }).problems.filter(problem => problem.kind === 'outgoing')

it('tries a permanently refused message once, ends it failed, and keeps the readable cause and trace', async () => {
  const calls = dingtalkSends(h, 'never', async () => { throw refusal() })
  queueDingtalk(h, 'refused')
  await h.runtime.sendReplies()
  const receipt = h.runtime.store.receipts.get('refused')!
  expect([h.runtime.outbox.status('refused'), calls.filter(args => args.includes('send-by-bot')).length]).toEqual(['failed', 1])
  expect(receipt.failure?.reason.zh).toContain('机器人不在这个群')
  expect(receipt.failure?.reason.zh).toContain('trace_id: trace-bot')
  // A settled failure leaves no queued effect, so nothing retries it later.
  expect(h.runtime.effects.pending('reply', 'refused')).toBe(false)
})

it('resends as the operator once and records who spoke, leaving the body unchanged', async () => {
  const calls = dingtalkSends(h, 'operator', async args => { if (args.includes('send-by-bot')) throw refusal(); return '{}' })
  queueDingtalk(h, 'rescued')
  await h.runtime.sendReplies()
  const receipt = h.runtime.store.receipts.get('rescued')!
  expect([receipt.status, receipt.deliveredBy, calls.length]).toEqual(['sent', 'operator', 2])
  expect(calls[1]).toEqual(expect.arrayContaining(['send', '--content']))
  expect(calls[1]!.at(-1)).toContain('消息 rescued')
})

it('keeps a retryable send failure retrying, as before', async () => {
  dingtalkSends(h, 'never', async () => { throw new CliError('business error: success=false (1)', 1, 1, { retryable: true,
    reason: 'server_error', traceId: 'trace-t' }) })
  queueDingtalk(h, 'transient')
  await h.runtime.sendReplies()
  const attempts = () => Number(h.runtime.store.db.prepare("SELECT attempts FROM effect WHERE kind = 'reply' AND key = ?")
    .get('transient')?.attempts ?? 0)
  expect([h.runtime.outbox.status('transient'), attempts()]).toEqual(['pending', 1])
  await at(5000)
  expect(attempts()).toBe(2)
})

it('reports one problem for a conversation whose messages share one permanent cause', async () => {
  dingtalkSends(h, 'never', async () => { throw refusal() })
  for (const id of ['p1', 'p2', 'p3']) queueDingtalk(h, id)
  await h.runtime.sendReplies()
  const problems = outgoing(h)
  expect(problems).toHaveLength(1)
  expect(problems[0]).toMatchObject({ outgoing: { count: 3, terminal: true } })
  expect(problems[0]!.kind === 'outgoing' && problems[0]!.outgoing.reason?.zh).toContain('机器人不在这个群')
})
