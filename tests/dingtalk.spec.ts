/** DingTalk Source: message normalization, mention detection, and the bot-signed Markdown the Channel posts. */
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { sendDingtalk } from '../src/sources/dingtalk-channel.ts'
import { DwsError, readDwsPage } from '../src/sources/dingtalk-dws.ts'
import { CliError, type Commands } from '../src/infra/commands.ts'
import { DingtalkConfigSchema } from '../src/sources/dingtalk-config.ts'
import { dingtalkKind } from '../src/sources/dingtalk.ts'
import { enrolGroup, enrolmentCommand } from '../src/sources/dingtalk-enrol.ts'
import { refreshGroupNames, rememberGroup } from '../src/sources/dingtalk-groups.ts'
import { ingestible, readFrom, runDingtalk } from '../src/sources/dingtalk-loops.ts'
import { describePerson, enrichPeople, idForm, knownBots, searchContacts } from '../src/sources/dingtalk-people.ts'
import { streamInput } from '../src/sources/dingtalk-stream.ts'
import { addressedTo, StreamMessageSchema, dingtalkChannel, dingtalkTime, dingtalkTrigger, dingtalkTriggerId, streamText }
  from '../src/sources/dingtalk-trigger.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'

const message = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: 'm1', channel: dingtalkChannel('cid/A', 'msg1'), text: '工单已完成', kind: 'reply', ticketId: 't1', purpose: 'result', ...overrides,
})

afterEach(() => { vi.unstubAllGlobals() })

/** A Source context whose only configured part is the Source's own settings. */
const hostWith = (config: unknown): Pick<SourceContext, 'commands' | 'config'> =>
  ({ commands: {} as never, config: <C,>() => config as C })

it('reads both timestamp forms DingTalk reports', () => {
  expect(dingtalkTime(1_764_000_000_000)).toBe(new Date(1_764_000_000_000).toISOString())
  // A history read prints Shanghai wall-clock time with no offset.
  expect(dingtalkTime('2026-11-25 11:49:55')).toBe('2026-11-25T03:49:55.000Z')
})

it('normalizes a history message and keeps a robot distinct from a person', () => {
  const human = dingtalkTrigger({ messageId: 'msg1', conversationId: 'cid/A', at: '2026-11-25 11:49:55', text: '@bot 看一下',
    senderId: 'DXiPuser', senderName: '陈凯', human: true, direct: false, mentioned: true })
  expect(human).toMatchObject({
    id: dingtalkTriggerId('msg1'), source: 'dingtalk', human: true, addressed: 'mention',
    threads: [{ source: 'dingtalk', id: 'dingtalk:cid/A' }],
    channel: { source: 'dingtalk', thread: 'dingtalk:cid/A', address: { conversationId: 'cid/A', messageId: 'msg1' } },
  })
  const robot = dingtalkTrigger({ messageId: 'msg2', conversationId: 'cid/A', at: 1_764_000_000_000, text: '战报',
    senderId: 'DXiPbot', human: false, direct: false, mentioned: false })
  expect(robot).toMatchObject({ human: false, meta: { sendType: 'robot' } })
  expect(robot?.addressed).toBeUndefined()
})

it('marks a direct message as addressed and drops a message with no text', () => {
  const direct = dingtalkTrigger({ messageId: 'msg3', conversationId: 'cid/D', at: 1, text: '帮我看看',
    senderId: 'DXiPuser', human: true, direct: true, mentioned: false })
  expect(direct?.addressed).toBe('direct')
  expect(dingtalkTrigger({ messageId: 'msg4', conversationId: 'cid/A', at: 1, text: '   ', senderId: 'x', human: true,
    direct: false, mentioned: true })).toBeUndefined()
})

it('detects a mention only from the configured robot names', () => {
  expect(addressedTo('@chenkai2 干活', ['chenkai2'])).toBe(true)
  expect(addressedTo('@chenkai2 干活', ['小凯助手'])).toBe(false)
  expect(addressedTo('chenkai2 干活', ['chenkai2'])).toBe(false)
  expect(addressedTo('任何文本', [])).toBe(false)
})

it('posts a bot-signed Markdown message through a group robot, and signs it when configured', async () => {
  const calls: { url: string; body: string }[] = []
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    calls.push({ url, body: init.body })
    return { ok: true, json: async () => ({ errcode: 0 }) } as Response
  })
  const config = DingtalkConfigSchema.parse({
    bots: [{ name: '发布机器人', conversationId: 'cid/A', token: 'tok', secret: 'secret-value' }],
  })
  const host = hostWith(config)
  await expect(sendDingtalk(host, message({ purpose: 'attention', text: '要不要合并？' }))).resolves.toEqual({ status: 'sent', by: 'bot' })
  expect(calls[0]!.url).toContain('access_token=tok')
  expect(calls[0]!.url).toContain('sign=')
  const body = JSON.parse(calls[0]!.body) as { msgtype: string; markdown: { title: string; text: string } }
  expect(body.msgtype).toBe('markdown')
  // A question for a person is presented as one, with what to do next.
  expect(body.markdown.text).toContain('需要你决定')
  expect(body.markdown.text).toContain('直接回复这条消息')
  expect(body.markdown.text).toContain('要不要合并？')
})

it('reports a refused group robot as gone when the token or signature is wrong', async () => {
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ errcode: 300001, errmsg: 'token is not exist' }) }) as Response)
  const config = DingtalkConfigSchema.parse({ bots: [{ name: 'b', conversationId: 'cid/A', token: 'bad' }] })
  const host = hostWith(config)
  await expect(sendDingtalk(host, message())).resolves.toEqual({ status: 'gone' })
})

it('prefers the reply address the Stream message carried, and falls back to a group robot when it fails', async () => {
  const urls: string[] = []
  let first = true
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url)
    if (first) { first = false; return { ok: false } as Response }
    return { ok: true, json: async () => ({ errcode: 0 }) } as Response
  })
  const config = DingtalkConfigSchema.parse({ bots: [{ name: 'b', conversationId: 'cid/A', token: 'tok' }] })
  const host = hostWith(config)
  const channel = { ...dingtalkChannel('cid/A', 'msg1'), address: { conversationId: 'cid/A', messageId: 'msg1',
    sessionWebhook: 'https://example.test/hook', sessionWebhookExpiresAt: String(Date.now() + 60_000) } }
  await expect(sendDingtalk(host, message({ channel }))).resolves.toEqual({ status: 'sent', by: 'bot' })
  expect(urls[0]).toBe('https://example.test/hook')
  expect(urls[1]).toContain('access_token=tok')
})

it('refuses to send when no sender covers the conversation', async () => {
  const host = hostWith(DingtalkConfigSchema.parse({}))
  await expect(sendDingtalk(host, message())).rejects.toThrow(/No DingTalk sender covers conversation cid\/A/)
})

/** The `dws` envelope DingTalk prints when the robot is not in the group, as the CLI reports it. */
const botRefusal = (message = 'business error: success=false (1)') => new CliError(message, 1, 1, {
  retryable: false, reason: 'business_error', traceId: 'trace-bot', errorCode: '1001',
  errorMessage: '错误描述: robot 不存在；解决方案:请确认 robotCode 是否正确' })
/** A Source context whose dws answers `run` with the given outcome, recording every argv it was called with. */
const dwsHost = (config: unknown, run: (args: string[]) => Promise<string>) => {
  const calls: string[][] = []
  const commands = { run: vi.fn(async (_cli: string, args: string[]) => { calls.push(args); return await run(args) }) }
  return { host: { commands: commands as unknown as Commands, config: <C,>() => config as C }, calls, commands }
}
const dwsConfig = (fallback: 'operator' | 'never' = 'operator') => DingtalkConfigSchema.parse({ streamRobotCode: 'robot-code',
  replyFallback: fallback })

it('sends once as the operator after the robot is permanently refused, and records who spoke', async () => {
  const { host, calls } = dwsHost(dwsConfig(), async args => { if (args.includes('send-by-bot')) throw botRefusal(); return '{}' })
  await expect(sendDingtalk(host, message())).resolves.toEqual({ status: 'sent', by: 'operator' })
  // The robot tried once, then the operator identity: no third attempt, and the body is the operator command's.
  expect(calls).toHaveLength(2)
  expect(calls[0]).toContain('send-by-bot')
  expect(calls[1]).toEqual(expect.arrayContaining(['send', '--conversation-id', 'cid/A', '--content']))
  expect(calls[1]).not.toContain('send-by-bot')
  expect(calls[1]!.at(-1)).toContain('工单已完成')
})

it('ends as failed without falling back when the operator identity is not allowed', async () => {
  const { host, calls } = dwsHost(dwsConfig('never'), async () => { throw botRefusal() })
  const outcome = await sendDingtalk(host, message())
  expect(calls).toHaveLength(1)
  expect(outcome.status).toBe('failed')
  if (outcome.status !== 'failed') throw new Error('expected a failed outcome')
  expect(outcome.failure.code).toBe('robotMissing')
  expect(outcome.failure.reason.zh).toContain('机器人不在这个群')
  expect(outcome.failure.reason.en).toContain('not in this chat')
  expect(outcome.failure.reason.zh).toContain('trace_id: trace-bot')
  expect(outcome.failure.errorCode).toBe('1001')
})

it('records both errors when the operator identity cannot send either', async () => {
  const operatorRefusal = new CliError('not signed in', 401, 1, { retryable: false, reason: 'auth', traceId: 'trace-operator' })
  const { host, calls } = dwsHost(dwsConfig(), async args => {
    if (args.includes('send-by-bot')) throw botRefusal()
    throw operatorRefusal
  })
  const outcome = await sendDingtalk(host, message())
  expect(calls).toHaveLength(2)
  if (outcome.status !== 'failed') throw new Error('expected a failed outcome')
  expect(outcome.failure.code).toBe('operatorFailed')
  expect(outcome.failure.reason.zh).toContain('机器人不在这个群')
  expect(outcome.failure.reason.zh).toContain('改用你本人身份发送也失败了')
  expect(outcome.failure.reason.en).toContain('trace_id: trace-bot')
  expect(outcome.failure.reason.en).toContain('trace_id: trace-operator')
  expect(outcome.failure.fallback).toMatchObject({ detail: 'not signed in', traceId: 'trace-operator' })
})

it('sends once as the bot when the bot succeeds, and never reaches the operator identity', async () => {
  const { host, calls } = dwsHost(dwsConfig(), async () => '{}')
  await expect(sendDingtalk(host, message())).resolves.toEqual({ status: 'sent', by: 'bot' })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toContain('send-by-bot')
})

it('keeps a transient send failure for the Outbox to retry instead of ending it', async () => {
  const transient = new CliError('business error: success=false (1)', 1, 1, { retryable: true, reason: 'server_error', traceId: 'trace-t' })
  const { host, calls } = dwsHost(dwsConfig(), async () => { throw transient })
  await expect(sendDingtalk(host, message())).rejects.toBeInstanceOf(DwsError)
  expect(calls).toHaveLength(1)
  // A timeout leaves no envelope at all, so it stays retryable too.
  const timeout = { host: { commands: { run: vi.fn(async () => { throw new Error('dws timed out after 90 s') }) } as unknown as Commands,
    config: <C,>() => dwsConfig() as C } }
  await expect(sendDingtalk(timeout.host, message())).rejects.toThrow('dws timed out after 90 s')
})
it('flattens the rich text a mention arrives in, and keeps a plain text body', () => {
  const rich = StreamMessageSchema.parse({ msgId: 'm1', conversationId: 'cid/A', createAt: 1, msgtype: 'richText',
    content: JSON.stringify({ richText: [{ text: '@小钉' }, { text: ' 看一下这个' }] }), isInAtList: true })
  expect(streamText(rich)).toBe('@小钉 看一下这个')
  const plain = StreamMessageSchema.parse({ msgId: 'm2', conversationId: 'cid/A', createAt: 1, msgtype: 'text', text: { content: 'hi' } })
  expect(streamText(plain)).toBe('hi')
  // A body this Source cannot read yields no text, so no Trigger is built from it.
  expect(streamText(StreamMessageSchema.parse({ msgId: 'm3', conversationId: 'cid/A', createAt: 1, msgtype: 'picture' }))).toBe('')
})

/** A group message that addresses a person rather than the robot, as the Stream callback delivers it. */
const addressedToName = (name: string) => StreamMessageSchema.parse({ msgId: 'm5', conversationId: 'cid/A',
  conversationType: '2', createAt: 1, msgtype: 'richText', isInAtList: false,
  content: JSON.stringify({ richText: [{ text: `@${name}` }, { text: ' 看一下这个' }] }) })

it('counts a configured dispatch name as addressing the agent on the Stream path', () => {
  // The platform reports only whether the robot itself was addressed, so a person's name is the other dispatch signal.
  const input = streamInput(addressedToName('陈凯'), ['小钉', '陈凯'], 'appkey')
  expect(input?.mentioned).toBe(true)
  expect(input?.text).toBe('@陈凯 看一下这个')
  expect(dingtalkTrigger(input!)?.addressed).toBe('mention')
  // No names configured leaves the platform's answer standing: nothing about this message changes.
  expect(streamInput(addressedToName('陈凯'), [], 'appkey')?.mentioned).toBe(false)
  // A name that is not on the list is still just discussion.
  expect(streamInput(addressedToName('陈凯'), ['小钉'], 'appkey')?.mentioned).toBe(false)
})

it('leaves a Stream message the robot was addressed in addressed with no names configured', () => {
  const addressed = StreamMessageSchema.parse({ msgId: 'm6', conversationId: 'cid/A', conversationType: '2', createAt: 1,
    msgtype: 'richText', isInAtList: true, content: JSON.stringify({ richText: [{ text: '@小钉 看一下这个' }] }) })
  expect(streamInput(addressed, [], 'appkey')?.mentioned).toBe(true)
  // A direct message is addressed by its kind, so a name in its text must not also mark it a mention.
  const direct = StreamMessageSchema.parse({ msgId: 'm7', conversationId: 'cid/D', conversationType: '1', createAt: 1,
    msgtype: 'text', text: { content: '@陈凯 帮我看看' } })
  expect(streamInput(direct, ['陈凯'], 'appkey')?.mentioned).toBe(false)
})

it('treats a message a tool sent through the operator account as agent output, not as a request', () => {
  // `sendType` reports both of these as `user`; only the AI flag separates the agent's own words from the operator's.
  expect(ingestible({ messageAiSendFlag: undefined })).toBe(true)
  expect(ingestible({ messageAiSendFlag: 'DWS' })).toBe(false)
  expect(ingestible({ messageAiSendFlag: null })).toBe(true)
})

it('reads from a few seconds before the cursor, so a late-indexed message is not skipped', () => {
  const cursor = '2026-11-25T09:11:55.000Z'
  expect(readFrom(cursor)).toBe('2026-11-25T09:11:50.000Z')
  // An unreadable cursor is passed through rather than turned into an invalid time.
  expect(readFrom('not-a-time')).toBe('not-a-time')
})

/** A Source context whose command runner answers `dws --version` with `version`, or refuses when `version` is undefined. */
const checkingHost = (config: unknown, version?: string): Pick<SourceContext, 'commands' | 'config'> => ({
  commands: { run: async () => { if (version === undefined) throw new Error('spawn dws ENOENT'); return version } } as never,
  config: <C,>() => config as C,
})

it('reports dws, the Stream robot, the group bots and the listened groups', async () => {
  const config = DingtalkConfigSchema.parse({
    groups: [{ conversationId: 'cid/A', name: 'g', listen: 'all' }],
    bots: [{ name: '小陈', conversationId: 'cid/A', token: 't', secret: 's' }],
    streamClientId: 'id', streamClientSecret: 'secret',
  })
  const result = await dingtalkKind.check!(checkingHost(config, 'dws version v1.0.68\n'))
  expect(result.ok).toBe(true)
  expect(result.items.map(item => item.key)).toEqual(['dws', 'stream', 'bots', 'markers', 'groups'])
  expect(result.items[0]).toEqual({ key: 'dws', ok: true, detail: 'dws · v1.0.68' })
})

it('keeps reporting the remaining checks when dws is missing', async () => {
  const config = DingtalkConfigSchema.parse({ groups: [{ conversationId: 'cid/A' }] })
  const result = await dingtalkKind.check!(checkingHost(config))
  expect(result.ok).toBe(false)
  expect(result.items[0]).toMatchObject({ key: 'dws', ok: false })
  expect(result.items[0]!.detail).toContain('ENOENT')
  // A group is enough to listen to it, but without credentials neither a bot nor the Stream is configured.
  const item = (key: string) => result.items.find(entry => entry.key === key)
  expect(item('stream')).toMatchObject({ ok: false })
  expect(item('bots')).toMatchObject({ ok: false })
  expect(item('groups')).toMatchObject({ ok: true })
})

it('accepts the Stream alone, and accepts dws alone only when it can also post as the application robot', async () => {
  const group = [{ conversationId: 'cid/A' }]
  const streamOnly = DingtalkConfigSchema.parse({ groups: group, streamClientId: 'id', streamClientSecret: 'secret' })
  // Without dws the Stream connection is the only reader, so it is the required half rather than an optional one.
  const alone = await dingtalkKind.check!(checkingHost(streamOnly))
  expect(alone).toMatchObject({ ok: true })
  expect(alone.items[1]).toMatchObject({ key: 'stream', ok: true })
  const neither = await dingtalkKind.check!(checkingHost(DingtalkConfigSchema.parse({ groups: group, dwsEnabled: false })))
  expect(neither.items[1]!.detail).toContain('Required without dws')
  // dws reads and can post as the application robot only when that robot's code is present.
  const dwsOnly = DingtalkConfigSchema.parse({ groups: group })
  expect((await dingtalkKind.check!(checkingHost(dwsOnly, 'v1.0.68'))).ok).toBe(false)
  const dwsWithRobot = DingtalkConfigSchema.parse({ groups: group, streamRobotCode: 'dingabc' })
  expect((await dingtalkKind.check!(checkingHost(dwsWithRobot, 'v1.0.68'))).ok).toBe(true)
})

it('posts through the robot that names no group for every conversation that has no robot of its own', async () => {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string) => { calls.push(url); return { ok: true, json: async () => ({ errcode: 0 }) } as Response })
  const config = DingtalkConfigSchema.parse({ bots: [{ token: 'default-token' }] })
  await expect(sendDingtalk(hostWith(config), message())).resolves.toEqual({ status: 'sent', by: 'bot' })
  expect(calls[0]).toContain('access_token=default-token')
})

it('prefers the robot that names the conversation over the one that names none', async () => {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string) => { calls.push(url); return { ok: true, json: async () => ({ errcode: 0 }) } as Response })
  const config = DingtalkConfigSchema.parse({ bots: [{ token: 'default-token' }, { token: 'group-token', conversationId: 'cid/A' }] })
  await expect(sendDingtalk(hostWith(config), message())).resolves.toEqual({ status: 'sent', by: 'bot' })
  expect(calls[0]).toContain('access_token=group-token')
})

it('learns a group name from a message addressed to the app robot, without reading history', () => {
  const stored: Record<string, string>[] = []
  const ctx = { state: { get: () => undefined, set: (_key: unknown, value: Record<string, string>) => { stored.push(value) } } } as unknown as SourceContext
  rememberGroup(ctx, 'cid/A', '电商 告警通知群')
  expect(stored[0]).toEqual({ 'cid/A': '电商 告警通知群' })
  // A direct message carries no title, and a repeated title writes nothing.
  rememberGroup(ctx, 'cid/B', undefined)
  expect(stored).toHaveLength(1)
})

it('takes the enrolment command out of a message that begins with mentions', () => {
  expect(enrolmentCommand('@小钉 启用')).toBe('enable')
  expect(enrolmentCommand('@小钉   Enable.')).toBe('enable')
  expect(enrolmentCommand('启用')).toBe('enable')
  // Ordinary work that merely starts with a mention is not an enrolment.
  expect(enrolmentCommand('@小钉 统计一下 /tmp 有多少文件')).toBeUndefined()
  expect(enrolmentCommand('@小钉 不要启用')).toBeUndefined()
})

it('records the group a command came from, and answers once when it is already recorded', async () => {
  const saved: Record<string, unknown>[] = []
  const ctx = {
    updateConfig: async (_id: string, update: (config: Record<string, unknown>) => Record<string, unknown>) => {
      saved.push(update({ groups: [], bots: [] }))
    },
  } as unknown as SourceContext
  const input = { messageId: 'm1', conversationId: 'cid/A', at: '2026-11-26 10:00:00', text: '@小钉 启用', senderId: 'DXiPuser',
    human: true, direct: false, mentioned: true, conversationTitle: '电商 告警通知群' }
  const config = DingtalkConfigSchema.parse({})
  await expect(enrolGroup(ctx, config, input)).resolves.toContain('电商 告警通知群')
  expect(saved[0]).toMatchObject({ groups: [{ conversationId: 'cid/A', name: '电商 告警通知群', listen: 'mentions' }] })
  const known = DingtalkConfigSchema.parse({ groups: [{ conversationId: 'cid/A', listen: 'all' }] })
  await expect(enrolGroup(ctx, known, input)).resolves.toContain('全部消息')
  expect(saved).toHaveLength(1)
})

it('answers the same text again in a later run instead of treating it as a duplicate', () => {
  // The reply id includes the attempt, so a second run's identical answer is not dropped by the idempotent outbox.
  const key = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
  const first = key('reply', 'assignment-1', '好')
  const second = key('reply', 'assignment-2', '好')
  expect(first).not.toBe(second)
})

it('parses the group list a dws read prints, and keeps the stored names when the read fails', async () => {
  const stored = { 'cid/old': '老群' }
  const state = { get: () => stored, set: (_key: unknown, value: Record<string, string>) => { Object.assign(stored, value) } }
  const listing = (output: string) => ({
    commands: { run: async () => output, withSignal: () => ({ run: async () => output }) } as never,
    config: <C,>() => ({ dwsCli: 'dws' }) as C,
    state,
  }) as unknown as SourceContext
  const page = JSON.stringify({ chats: [{ openConversationId: 'cid/A', name: '电商 告警通知群' }] })
  await expect(refreshGroupNames(listing(page))).resolves.toMatchObject({ 'cid/A': '电商 告警通知群', 'cid/old': '老群' })
  // A failed read is not a reason to lose the names the picker already shows.
  await expect(refreshGroupNames(listing('not json'))).resolves.toBe(stored)
})

/** A directory reader whose answer depends on the command asked, recording every call and keeping what a kind caches. */
function reader(calls: string[][], answer: (args: string[]) => string, cache: Record<string, string> = {}) {
  const commands: { run: (program: string, args: string[]) => Promise<string>; withSignal?: () => unknown } = {
    run: async (_program: string, args: string[]) => { calls.push(args); return answer(args) } }
  commands.withSignal = () => commands
  return { commands: commands as never, config: <C,>() => DingtalkConfigSchema.parse({}) as C,
    state: { get: () => cache, set: (_key: unknown, value: Record<string, string>) => { Object.assign(cache, value) },
      keys: () => [] } as never }
}
const SEARCHED = JSON.stringify({ result: [
  { userId: '11561', openDingTalkId: 'DXiP1', name: '陈凯', nick: '陈凯' },
  // The directory reports someone by nickname alone; the open ID still names them, and no staff ID is looked up.
  { userId: null, openDingTalkId: 'DXiP2', name: null, nick: '小李' },
  // Someone neither ID names cannot be put on a list.
  { userId: null, openDingTalkId: null, name: '无号' },
  { userId: '231604', openDingTalkId: 'DXiP3', name: '陈凯' },
], success: true })
const record = (staffId: string, dept: string) => ({ orgEmployeeModel: { jobNumber: staffId, orgUserId: staffId,
  depts: [{ deptName: dept, deptPathName: `新浪集团-微博-微博研发中心-${dept}` }] } })
const deptOf = (dept: string) => ({ dept, deptPath: `新浪集团-微博-微博研发中心-${dept}` })
const asking = (args: string[]) => args[1] === 'search' && args[2] === '--query'
/** The staff IDs a `contact user get --ids` call asked about. */
const askedFor = (args: string[]) => (args[4] ?? '').split(',').filter(Boolean)

it('searches the operator\'s directory with dws and keeps every ID one result carries', async () => {
  const calls: string[][] = []
  await expect(searchContacts(reader(calls, () => SEARCHED), '陈')).resolves.toEqual([
    { source: 'dingtalk', name: '陈凯', ids: ['DXiP1', '11561'] },
    { source: 'dingtalk', name: '小李', ids: ['DXiP2'] },
    { source: 'dingtalk', name: '陈凯', ids: ['DXiP3', '231604'] }])
  expect(calls).toEqual([['contact', 'search', '--query', '陈', '-f', 'json']])
  // A source that does not read through dws has no directory to ask, and says so rather than waiting on a command.
  const off = { commands: { run: async () => { throw new Error('must not run') } } as never,
    config: <C,>() => DingtalkConfigSchema.parse({ dwsEnabled: false }) as C }
  await expect(searchContacts(off, '陈')).rejects.toThrow('does not read through dws')
  await expect(searchContacts(reader([], () => 'not json'), '陈')).rejects.toThrow()
})

it('reads the department of everyone a list holds, from one lookup filed under the staff ID each record names', async () => {
  const calls: string[][] = []
  // The people a message named: an open ID each, and only one of them already carries the staff ID behind it.
  const people = [{ source: 'dingtalk', name: '陈凯', ids: ['DXiP1', '11561'] },
    { source: 'dingtalk', name: '齐圣福', ids: ['DXiP4'] }]
  // What one request resolves outlives it, so both requests of this test share the Source's state.
  const cache: Record<string, string> = {}
  const directory = reader(calls, args => asking(args)
    // The name the second sender carried finds the staff ID behind their open ID.
    ? JSON.stringify({ result: [{ openDingTalkId: 'DXiP4', userId: '231604', name: '齐圣福' }] })
    // A lookup answers only for the IDs it was asked about, and in the order it likes.
    : JSON.stringify({ result: askedFor(args).reverse().map(id => record(id, id === '11561' ? '运营研发部' : '信息安全部')) }),
  cache)
  // The department of the sender who is already named, and the staff ID of the one who is not, in one round.
  await expect(enrichPeople(directory, people)).resolves.toEqual([
    { source: 'dingtalk', name: '陈凯', ids: ['DXiP1', '11561'], ...deptOf('运营研发部') },
    { source: 'dingtalk', name: '齐圣福', ids: ['DXiP4', '231604'] }])
  expect(calls.map(args => args.join(' ')).sort()).toEqual(['contact search --query 齐圣福 -f json',
    'contact user get --ids 11561 -f json'])
  // The next request asks for its department instead of its name again.
  const second = reader([], args => asking(args) ? '{"result":[]}'
    : JSON.stringify({ result: [record('231604', '信息安全部')] }), cache)
  expect((await enrichPeople(second, people))[1]).toEqual({ source: 'dingtalk', name: '齐圣福', ids: ['DXiP4', '231604'],
    ...deptOf('信息安全部') })
})

it('leaves a person without a department when no record names them, and keeps everyone listed', async () => {
  const calls: string[][] = []
  const people = [{ source: 'dingtalk', name: '陈凯', ids: ['DXiP1', '11561'] },
    { source: 'dingtalk', name: '齐圣福', ids: ['DXiP4', '231604'] }]
  // The directory holds one of the two staff IDs and says nothing about the other: no department, no error.
  const directory = reader(calls, args => asking(args) ? '{"result":[]}'
    : JSON.stringify({ result: [record('11561', '运营研发部')] }))
  await expect(enrichPeople(directory, people)).resolves.toEqual([
    { source: 'dingtalk', name: '陈凯', ids: ['DXiP1', '11561'], ...deptOf('运营研发部') },
    { source: 'dingtalk', name: '齐圣福', ids: ['DXiP4', '231604'] }])
})

it('answers with the people unchanged when the directory cannot be asked, and looks up no more names than it may', async () => {
  const people = [{ source: 'dingtalk', name: '陈凯', ids: ['DXiP1', '11561'] }]
  for (const failure of ['search', 'record', 'deadline']) {
    const broken = reader([], args => {
      if (failure === 'deadline' || (failure === 'search' && asking(args)) || (failure === 'record' && !asking(args)))
        throw new Error(failure === 'deadline' ? 'dws was stopped by SIGTERM' : 'dws exited with code 1')
      return '{"result":[]}'
    })
    await expect(enrichPeople(broken, people)).resolves.toEqual(people)
  }
  // A list of strangers costs at most the one lookup a request can afford, however many people it shows.
  const calls: string[][] = []
  const many = Array.from({ length: 9 }, (_, index) => ({ source: 'dingtalk', name: `人${index}`, ids: [`DXiP${index}`] }))
  await enrichPeople(reader(calls, () => '{"result":[]}'), many)
  expect(calls.filter(args => asking(args))).toHaveLength(1)
})

it('names the robots its own reads recorded, so a bot is listable before any of its messages becomes a Trigger', () => {
  const ctx = { state: { get: () => ({ '99001': '发布机器人', '99002': '' }) } }
  expect(knownBots(ctx as never)).toEqual([{ source: 'dingtalk', name: '发布机器人', ids: ['99001'] },
    { source: 'dingtalk', name: '', ids: ['99002'] }])
  expect(knownBots({ state: { get: () => undefined } } as never)).toEqual([])
})

it('tells the forms a member ID arrives in apart, and saves the plainest one the person was reported under', () => {
  // Stream reports the encrypted form with the staff ID behind it; a history read reports the open ID.
  expect([idForm('$:LWCP_v1:$AAAA'), idForm('11561'), idForm('DXiPwg5VWNUWUkiPlvHiPRo7IPYba66YLhmt')])
    .toEqual(['sealed', 'staffId', 'openDingTalkId'])
  const known = (ids: string[], more: object = {}) => ({ source: 'dingtalk', name: '陈凯', ids, ...more })
  // The open ID is what a later message is likeliest to match, so it is what a save writes; the staff ID becomes a fact.
  expect(describePerson(known(['$:LWCP_v1:$AAAA', '11561', 'DXiP1']))).toEqual({ id: 'DXiP1', name: '陈凯',
    source: 'dingtalk', form: 'openDingTalkId', shown: 'DXiP1', facts: [{ kind: 'staffId', value: '11561' }] })
  // With no open ID, the staff ID is still plain enough to match; only an encrypted form alone is what gets saved last.
  expect(describePerson(known(['$:LWCP_v1:$AAiUJ5s', '11561']))).toMatchObject({ id: '11561', form: 'staffId', shown: '11561' })
  expect(describePerson(known(['$:LWCP_v1:$AAiUJ5s']))).toMatchObject({ id: '$:LWCP_v1:$AAiUJ5s', form: 'sealed',
    shown: '…iUJ5s' })
  // A long open ID is written by its tail, and a department the directory named is shown beside it.
  const open = 'DXiPwg5VWNUWUkiPlvHiPRo7IPYba66YLhmt'
  // The short department name is what the row writes; the organization path waits in the tooltip.
  expect(describePerson(known([open], { dept: '运营研发部', deptPath: '新浪集团-微博-运营研发部' })))
    .toMatchObject({ shown: '…YLhmt', facts: [{ kind: 'dept', value: '运营研发部',
      hint: '新浪集团-微博-运营研发部' }] })
})

it('asks dws for the AI-send flag, because the guard cannot see a field the read never requests', async () => {
  const calls: string[][] = []
  const commands = { run: async (_cli: string, args: string[]) => { calls.push(args); return '{"messages":[],"hasMore":false}' } }
  await readDwsPage(commands as unknown as Commands, 'dws', 'cid/A', undefined, 10)
  const fields = calls[0]![calls[0]!.indexOf('--fields') + 1]!
  // The flag that separates the agent's own messages from the operator's: without it `ingestible` sees `undefined`.
  expect(fields.split(',')).toContain('messageAiSendFlag')
})

it('does not turn a history page the AI wrote back into a request', async () => {
  const controller = new AbortController()
  const received: string[] = []
  const page = JSON.stringify({ hasMore: false, messages: [
    { messageId: 'msg-human', createTime: '2026-12-10 16:20:00', sender: '陈凯', senderId: 'DXiPuser',
      sendType: 'user', text: '@陈凯 看一下这个' },
    { messageId: 'msg-agent', createTime: '2026-12-10 16:28:24', sender: '陈凯', senderId: 'DXiPuser',
      sendType: 'user', text: '所以 @陈凯 就等于 @机器人', messageAiSendFlag: 'DWS' },
  ] })
  const host = {
    commands: { run: async (cli: string, args: string[]) => {
      if (args.includes('list')) return page
      if (args.includes('send') || args.includes('send-by-bot')) return '{}'
      // Version probes and other reads answer harmlessly; the poll only needs the list page.
      return cli ? '{}' : '{}'
    } } as unknown as Commands,
    config: <C,>() => DingtalkConfigSchema.parse({ dwsEnabled: true, dwsPollSeconds: 10,
      groups: [{ conversationId: 'cid/A', name: 'A' }], mentionNames: [{ name: '陈凯' }] }) as C,
    state: { get: () => '2026-12-10T08:00:00.000Z', set: () => {}, delete: () => {} },
    receive: async (trigger: { text: string }) => { received.push(trigger.text); controller.abort() },
    report: () => {}, chat: () => ({}), logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await runDingtalk(host as never, controller.signal)
  // The person's own words still become a request; the AI's own receipt does not.
  expect(received).toEqual(['@陈凯 看一下这个'])
})
