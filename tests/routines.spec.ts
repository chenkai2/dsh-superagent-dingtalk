/** Routine rules: which messages they answer, the commands they run, the reports they send, and the confirmations they wait for. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Routines, confirmAttempt, renderBlocks, reportBlocks, reportBody, routineEnvironment, routineGate, runRow, shell } from '../src/app/routines.ts'
import { routineRunViews } from '../src/app/routines-view.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { IM_WORDS, wordCount } from '../src/infra/text.ts'
import { z } from 'zod'
import { RoutineSchema, SettingsSchema, type Routine } from '../src/policy.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { overview } from '../src/app/views/overview.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import type { ReceiveResult } from '../src/core/index.ts'

const GROUP = 'cid-sales'
const REPORT = 'cid-ops'
let directory: string
let store: Store
let board: HealthBoard
let messages: OutboundMessage[]
let clock: number
let abort: AbortController
/** The logger's calls, so a test can read what a refused confirmation reported. */
const warn = vi.fn<(format: string, ...args: unknown[]) => void>()
/** The logger a test host gets; every call reaches `warn`, which a test reads and resets per case. */
const testLogger = { warn: (format: string, ...args: unknown[]): void => { warn(format, ...args) } }
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'orchestrator-routines-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  board = new HealthBoard()
  messages = []
  clock = Date.parse('2026-03-01T00:00:00Z')
  abort = new AbortController()
  warn.mockClear()
})
afterEach(() => {
  abort.abort()
  vi.useRealTimers()
  // A case that proves shutdown writes nothing closes the Store itself.
  try { store.close() } catch { /* The Store was already closed by that case. */ }
  rmSync(directory, { recursive: true, force: true })
})

/** A rule as one test writes it: the settings fill every value it leaves out. */
type RuleInput = Partial<z.input<typeof RoutineSchema>>
/** A rule of the shape the settings carry, with the values one test changes. */
const rule = (overrides: RuleInput = {}): Routine => RoutineSchema.parse({ id: 'report', name: '报备',
  when: { group: GROUP, matches: '^报备' }, run: { command: 'printf ok' }, report: { to: REPORT }, ...overrides })
/** The rules as the settings would hold them; `slowMatchMs` overrides the match budget a case injects. */
const routines = (list: Routine[], slowMatchMs?: number | (() => number)): Routines => new Routines({ store,
  outbox: { send: message => { messages.push(message) } }, health: board.claim('routines'), rules: () => list, now: () => clock,
  logger: testLogger, lifetime: abort.signal }, slowMatchMs)
/** A message in the sales group, from a person, as the DingTalk Source hands it over. */
const trigger = (overrides: Partial<Trigger> = {}): Trigger => ({ id: 'dingtalk:m1', source: 'dingtalk',
  threads: [{ source: 'dingtalk', id: `dingtalk:${GROUP}` }], actor: { source: 'dingtalk', id: 'staff-1' }, human: true,
  at: '2026-03-01T00:00:00.000Z', text: '报备：明天 10 点开售',
  channel: { source: 'dingtalk', thread: `dingtalk:${GROUP}`, address: { conversationId: GROUP } },
  meta: { conversationId: GROUP, messageId: 'm1', senderName: '王云鹤', actorIds: ['staff-1'] }, ...overrides })
/** A message written in the group the reports go to, from the person who started the run unless `overrides` says otherwise. */
const confirmation = (text: string, id = 'm2', overrides: Partial<Trigger> = {}): Trigger => trigger({ id: `dingtalk:${id}`, text,
  channel: { source: 'dingtalk', thread: `dingtalk:${REPORT}`, address: { conversationId: REPORT } },
  meta: { conversationId: REPORT, messageId: id, senderName: '王云鹤' }, ...overrides })

it('runs the command of a matching message and reports what it printed', async () => {
  const runner = routines([rule({ run: { command: 'printf "部署完成"', stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(store.routines.recent()).toMatchObject([{ routine: 'report', routineName: '报备', number: 1, message: 'dingtalk:m1',
    group: GROUP, report: REPORT, status: 'succeeded', outcome: { exitCode: 0, summary: '部署完成' } }])
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({ kind: 'notice', purpose: 'answer',
    channel: { source: 'dingtalk', thread: `dingtalk:${REPORT}`, address: { conversationId: REPORT } } })
  expect(messages[0]!.text).toContain('例行任务「报备」#1 执行成功（退出码 0）')
  expect(messages[0]!.text).toContain('部署完成')
  expect(store.routines.recent()[0]!.startedAt).toBe('2026-03-01T00:00:00.000Z')
  expect(store.routines.recent()[0]!.endedAt).toBeDefined()
})

it('leaves every message no rule answers to the Policy, and takes only the one a rule does', async () => {
  const runner = routines([rule()])
  const engine = vi.fn((_trigger: Trigger): ReceiveResult => 'stored')
  const gate = routineGate(runner, engine)
  // A rule takes its message before the Engine sees it; every other message reaches the Engine unchanged.
  expect(gate(trigger())).toBe('stored')
  expect(engine).not.toHaveBeenCalled()
  expect(gate(trigger({ id: 'dingtalk:m9', meta: { conversationId: GROUP, messageId: 'm9' }, text: '帮我修个错别字' }))).toBe('stored')
  expect(engine).toHaveBeenCalledTimes(1)
  await runner.stop()
  expect(store.routines.recent()).toHaveLength(1)
})

it('answers only a person, in the configured conversation, from the configured sender', async () => {
  const runner = routines([rule({ when: { group: GROUP, sender: 'staff-1', matches: '^报备' } })])
  expect(runner.handle(trigger({ human: false }))).toBe(false)
  expect(runner.handle(trigger({ meta: { conversationId: 'cid-other', messageId: 'm3' } }))).toBe(false)
  expect(runner.handle(trigger({ actor: { source: 'dingtalk', id: 'staff-2' }, meta: { conversationId: GROUP, messageId: 'm4' } }))).toBe(false)
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(store.routines.recent()).toHaveLength(1)
})

it('matches a sender by platform ID only, never by the name the platform shows', async () => {
  let current = [rule({ when: { group: GROUP, sender: '王云鹤', matches: '^报备' } })]
  const runner = new Routines({ store, outbox: { send: message => { messages.push(message) } }, health: board.claim('routines'),
    rules: () => current, now: () => clock, logger: testLogger, lifetime: abort.signal })
  // The message's `meta.senderName` is 王云鹤; a display name in the rule must not match it, because a person can change it.
  expect(runner.handle(trigger())).toBe(false)
  expect(runner.handle(trigger({ actor: { source: 'dingtalk', id: 'staff-7' },
    meta: { conversationId: GROUP, messageId: 'm7', senderName: '王云鹤' } }))).toBe(false)
  // The ID the Source records does match, and so does any other ID it lists for the same sender.
  current = [rule({ when: { group: GROUP, sender: 'staff-1', matches: '^报备' } })]
  expect(runner.handle(trigger())).toBe(true)
  current = [rule({ when: { group: GROUP, sender: 'ding-open-1', matches: '^报备' } })]
  expect(runner.handle(trigger({ id: 'dingtalk:m8',
    meta: { conversationId: GROUP, messageId: 'm8', actorIds: ['staff-1', 'ding-open-1'] } }))).toBe(true)
  await runner.stop()
})

it('refuses a rule whose pattern does not compile, its command empty, or its timeout out of range', () => {
  expect(() => rule({ when: { group: GROUP, matches: '(' } })).toThrow(/Invalid regular expression/)
  expect(() => rule({ run: { command: '  ' } })).toThrow()
  expect(() => rule({ run: { command: 'true', timeoutSeconds: 2 } })).toThrow()
  expect(() => rule({ run: { command: 'true', timeoutSeconds: 901 } })).toThrow()
  expect(() => rule({ confirm: { command: '', } })).toThrow()
  // The same refusals hold when the settings are saved, which is the only way a rule reaches this installation.
  const executor = SettingsSchema.parse({}).executor
  expect(() => SettingsSchema.parse({ executor: { ...executor, routines: [{ ...rule(), when: { group: GROUP, matches: '[' } }] } }))
    .toThrow(/Invalid regular expression/)
  expect(() => SettingsSchema.parse({ executor: { ...executor, routines: [rule(), rule()] } })).toThrow('Duplicate routine IDs')
})

it('refuses a pattern that could backtrack exponentially, keeps an ordinary one, and bounds its length', () => {
  // A rule is matched on the message path, so one catastrophic expression would block every Source and every turn.
  for (const pattern of ['(a+)+$', '(a*)*', '(?:x+)+', '((ab)+)+']) {
    expect(() => rule({ when: { group: GROUP, matches: pattern } })).toThrow(/backtrack exponentially/)
  }
  // A repeated alternation is the other exponential shape: every branch is tried at every position.
  for (const pattern of ['(a|a)+$', '(ab|cd)*', '((a)|b)+', '^(x|xy)+$']) {
    expect(() => rule({ when: { group: GROUP, matches: pattern } })).toThrow(/quantifier or an alternation/)
  }
  // An optional group, an alternation no quantifier wraps, a character class holding quantifier characters and an escaped
  // quantifier stay ordinary expressions.
  for (const pattern of ['^报备', '(a+)?$', '(a|b)?$', '[+*?]+', '\\(a\\+\\)\\+', '^(报备|预警)']) {
    expect(() => rule({ when: { group: GROUP, matches: pattern } })).not.toThrow()
  }
  expect(() => rule({ when: { group: GROUP, matches: `^${'a'.repeat(201)}` } })).toThrow(/at most 200 characters/)
  // A person saving the settings meets the same refusal, worded the same way.
  const executor = SettingsSchema.parse({}).executor
  expect(() => SettingsSchema.parse({ executor: { ...executor, routines: [{ ...rule(), when: { group: GROUP, matches: '(a+)+$' } }] } }))
    .toThrow(/backtrack exponentially/)
})

it('refuses a pattern whose top-level quantifiers pile up, and keeps the ordinary ones', () => {
  // No group and no alternation: nothing else in the checks sees `a*a*a*a*b`, which backtracks heavily on one message.
  expect(() => rule({ when: { group: GROUP, matches: '^a*a*a*a*b$' } })).toThrow(/quantifiers outside any group/)
  expect(() => rule({ when: { group: GROUP, matches: '^a*a*a*a*a*a*a*a*a*a*b$' } })).toThrow(/four or more/)
  // `{m,}` has no upper bound, so it counts like `+`: four of them are refused.
  expect(() => rule({ when: { group: GROUP, matches: '^a{1,}b{1,}c{1,}d{1,}e$' } })).toThrow(/quantifiers outside any group/)
  // Three stay acceptable, which is what everyday patterns use.
  expect(() => rule({ when: { group: GROUP, matches: '^\\s*\\w+\\s*$' } })).not.toThrow()
  expect(() => rule({ when: { group: GROUP, matches: '^a*a*a*b$' } })).not.toThrow()
  // A counted range repeats a bounded number of times, so it is not one of those quantifiers.
  expect(() => rule({ when: { group: GROUP, matches: '^\\d{2,4}-\\d{2,4}$' } })).not.toThrow()
  expect(() => rule({ when: { group: GROUP, matches: '^\\d{2,4}-\\d{2,4}-\\d{4}$' } })).not.toThrow()
  expect(() => rule({ when: { group: GROUP, matches: '^(报备|预警)' } })).not.toThrow()
})

it('answers one message once: a reread after a restart runs nothing again', async () => {
  const file = join(directory, 'runs.txt')
  const runner = routines([rule({ run: { command: `printf x >> '${file}'; printf done`, stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  // The same message arrives again, as a poller's overlap or a restart re-read delivers it.
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(readFileSync(file, 'utf8')).toBe('x')
  expect(store.routines.recent()).toHaveLength(1)
  expect(messages).toHaveLength(1)
})

it('runs a message once even when it arrives twice before the first command ends', async () => {
  const file = join(directory, 'count.txt')
  const runner = routines([rule({ run: { command: `printf x >> '${file}'; sleep 0.2; printf ok`, stdin: 'none' } })])
  // A poller's overlap delivers the same message while its command still runs: the claim, not the wait, decides.
  expect(runner.handle(trigger())).toBe(true)
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(readFileSync(file, 'utf8')).toBe('x')
  expect(store.routines.recent()).toHaveLength(1)
  expect(messages).toHaveLength(1)
})

it('converges a run a previous process left running, and never runs its message again', async () => {
  const file = join(directory, 'count.txt')
  const stale = store.routines.start({ id: 'stale', routine: 'report', routineName: '报备', message: 'dingtalk:m1',
    source: 'dingtalk', group: GROUP, report: REPORT, status: 'running', startedAt: '2026-03-01T00:00:00.000Z' })!
  const runner = routines([rule({ run: { command: `printf x >> '${file}'; printf ok`, stdin: 'none' } })])
  // No command survived the restart, so the run failed with a reason, and the panel reads that.
  expect(runner.converge()).toBe(1)
  expect(store.routines.get(stale.id)).toMatchObject({ status: 'failed', outcome: { error: expect.stringContaining('没有跑完') } })
  expect(board.all.routines).toMatchObject({ state: 'error' })
  const [view] = routineRunViews(store.routines.recent(20), clock)
  expect(view).toMatchObject({ id: 'stale', state: 'failed' })
  expect(view!.error).toContain('没有跑完')
  // Its message stays recorded, so the same ID starts no second run and runs no command.
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(store.routines.recent()).toHaveLength(1)
  expect(() => readFileSync(file, 'utf8')).toThrow()
})

it('converges a confirmation a previous process claimed but never finished, and leaves a waiting run waiting', async () => {
  const claimed = store.routines.start({ id: 'claimed', routine: 'report', routineName: '报备', message: 'dingtalk:m1',
    source: 'dingtalk', group: GROUP, report: REPORT, status: 'pending', startedAt: '2026-03-01T00:00:00.000Z',
    expiresAt: '2026-03-02T00:00:00.000Z' })!
  // `accept` recorded the claim and then the process ended before the confirmation command reported an outcome.
  store.routines.save({ ...claimed, status: 'confirmed', confirmed: { at: '2026-03-01T00:05:00.000Z', by: 'staff-1' } })
  const waiting = store.routines.start({ id: 'waiting', routine: 'report', routineName: '报备', message: 'dingtalk:m2',
    source: 'dingtalk', group: GROUP, report: REPORT, status: 'pending', startedAt: '2026-03-01T00:06:00.000Z',
    expiresAt: '2026-03-02T00:06:00.000Z' })!
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  expect(runner.converge()).toBe(1)
  // The panel would otherwise read a write that never finished as confirmed.
  expect(store.routines.get('claimed')).toMatchObject({ status: 'failed',
    outcome: { error: expect.stringContaining('确认命令没有跑完') } })
  expect(board.all.routines).toMatchObject({ state: 'error' })
  // A run still waiting for its person is not converged: they may confirm it.
  expect(store.routines.get(waiting.id)!.status).toBe('pending')
})

it('reports a non-zero exit as failed and records it as a system problem', async () => {
  const runner = routines([rule({ run: { command: "printf 'token 过期' >&2; exit 3", stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(store.routines.recent()).toMatchObject([{ status: 'failed', outcome: { ok: false, exitCode: 3, error: '退出码 3' } }])
  expect(messages[0]!.text).toContain('例行任务「报备」#1 执行失败：退出码 3')
  expect(messages[0]!.text).toContain('token 过期')
  expect(board.all.routines).toMatchObject({ state: 'error', detail: 'Routine "报备" #1 failed: 退出码 3' })
})

it('reports an empty output as failed, because a person would have nothing to read', async () => {
  const runner = routines([rule({ run: { command: 'true', stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(store.routines.recent()).toMatchObject([{ status: 'failed', outcome: { ok: false, exitCode: 0, error: '命令没有输出' } }])
  expect(messages[0]!.text).toContain('执行失败：命令没有输出')
})

it('stops a command at its timeout and reports that instead of its output', async () => {
  // The limit expires on the clock this case advances, so it neither waits five seconds nor depends on machine load.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const runner = routines([rule({ run: { command: 'sleep 30', stdin: 'none', timeoutSeconds: 5 } })])
    expect(runner.handle(trigger())).toBe(true)
    vi.advanceTimersByTime(5_000)
    await runner.stop()
    expect(store.routines.recent()).toMatchObject([{ status: 'failed', outcome: { ok: false, timedOut: true, error: '超时（超过 5 秒）' } }])
    expect(messages[0]!.text).toContain('超时（超过 5 秒）')
    expect(board.all.routines).toMatchObject({ state: 'error' })
  } finally { vi.useRealTimers() }
}, 20_000)

it('kills the whole process group at a timeout, so a pipeline cannot hold its output open', async () => {
  const started = Date.now()
  const result = await shell('sleep 20 | cat', { timeoutMs: 300, signal: new AbortController().signal })
  expect(result).toMatchObject({ timedOut: true, exitCode: null })
  // `close` fires only once every holder of the output pipes is gone; killing the shell alone would wait for `sleep`.
  expect(Date.now() - started).toBeLessThan(300 + 3_000)
})

it('stops a command its shutdown aborted, and records the run as failed instead of waiting for it', async () => {
  const runner = routines([rule({ run: { command: 'sleep 20 | cat', stdin: 'none', timeoutSeconds: 900 } })])
  expect(runner.handle(trigger())).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 150))
  const started = Date.now()
  abort.abort()
  await runner.stop()
  // The command was killed with its process group, so shutdown does not wait for the pipeline's `sleep`.
  expect(Date.now() - started).toBeLessThan(4_000)
  expect(store.routines.recent()).toMatchObject([{ status: 'failed' }])
  expect(store.routines.recent()[0]!.outcome!.error).toContain('已停止')
  expect(messages[0]!.text).toContain('执行失败')
})

it('gives a command a minimal environment, so a report cannot echo a credential', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'sk-not-for-a-group')
  // What a shell needs to find its tools, write temporary files, read its locale and reach a proxy; the process's own
  // settings stay out of the command.
  expect(Object.keys(routineEnvironment({ PATH: '/bin', HOME: '/home/me', LANG: 'en_US.UTF-8', TZ: 'UTC', TMPDIR: '/tmp',
    USER: 'me', HTTP_PROXY: 'http://proxy.test:3128', HTTPS_PROXY: 'http://proxy.test:3128', NO_PROXY: '.test',
    http_proxy: 'http://proxy.test:3128', https_proxy: 'http://proxy.test:3128', no_proxy: '.test',
    DEEPSEEK_API_KEY: 'sk', SHELL: '/bin/zsh', EDITOR: 'vim' })))
    .toEqual(['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR', 'USER', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
      'http_proxy', 'https_proxy', 'no_proxy'])
  const runner = routines([rule({ run: { command: 'printf "%s|%s" "$DEEPSEEK_API_KEY" "$HOME"', stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const summary = store.routines.recent()[0]!.outcome!.summary
  expect(summary).not.toContain('sk-not-for-a-group')
  expect(summary).toContain(process.env.HOME ?? '/')
  vi.unstubAllEnvs()
})

it('disables a rule whose match backs up, and runs nothing for it afterwards', async () => {
  const file = join(directory, 'slow.txt')
  // Six repeated `a*` before a failing `b` pass the save-time checks — they are inside one group, so the top-level
  // quantifier count does not refuse them. The budget is injected, so the case never depends on this machine's speed:
  // every match is over a negative one.
  const pattern = `(${'a*'.repeat(6)}b)`
  expect(() => rule({ when: { group: GROUP, matches: pattern } })).not.toThrow()
  const runner = routines([rule({ when: { group: GROUP, matches: pattern },
    run: { command: `printf x >> '${file}'; printf ok`, stdin: 'none' } })], -1)
  // The message is not the rule's: its match could not be trusted, and it reaches the Engine like any other.
  expect(runner.handle(trigger({ text: 'a'.repeat(40) }))).toBe(false)
  expect(board.all.routines).toMatchObject({ state: 'error' })
  expect(board.all.routines!.detail).toContain('已被停用')
  // The rule is out for the rest of the process: a message it would match runs nothing.
  expect(runner.handle(trigger({ id: 'dingtalk:m2', meta: { conversationId: GROUP, messageId: 'm2' } }))).toBe(false)
  await runner.stop()
  expect(store.routines.recent()).toEqual([])
  expect(() => readFileSync(file, 'utf8')).toThrow()
}, 20_000)

it('re-enables a disabled rule when its saved expression changes', async () => {
  const file = join(directory, 'fast.txt')
  const run = { command: `printf x >> '${file}'; printf ok`, stdin: 'none' as const }
  let current = [rule({ when: { group: GROUP, matches: '^报备' }, run })]
  // A negative budget is over for every match and an unlimited one is over for none, so neither phase depends on the wall
  // clock: the budget is read before each match, which is how this case changes it without rebuilding the rule set.
  let budget = -1
  const runner = new Routines({ store, outbox: { send: message => { messages.push(message) } }, health: board.claim('routines'),
    rules: () => current, now: () => clock, logger: testLogger, lifetime: abort.signal }, () => budget)
  expect(runner.handle(trigger())).toBe(false)
  expect(board.all.routines).toMatchObject({ state: 'error' })
  // The same expression stays disabled: the next message is not even matched.
  expect(runner.handle(trigger({ id: 'dingtalk:m2', meta: { conversationId: GROUP, messageId: 'm2' } }))).toBe(false)
  // A saved expression that differs is a different match, so the rule answers again without restarting the process.
  current = [rule({ when: { group: GROUP, matches: '^报备：' }, run })]
  budget = Number.POSITIVE_INFINITY
  expect(runner.handle(trigger({ id: 'dingtalk:m3', meta: { conversationId: GROUP, messageId: 'm3' } }))).toBe(true)
  await runner.stop()
  expect(readFileSync(file, 'utf8')).toBe('x')
  expect(store.routines.recent()).toHaveLength(1)
}, 20_000)

it('writes nothing after shutdown gave up on a command, so a late end cannot reject', async () => {
  const runner = routines([rule({ run: { command: 'sleep 20 | cat', stdin: 'none', timeoutSeconds: 900 } })])
  expect(runner.handle(trigger())).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 150))
  // Only the shutdown deadline has to expire: the command itself outlives it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const stopped = runner.stop()
  vi.advanceTimersByTime(10_000)
  await stopped
  expect(store.routines.recent()).toMatchObject([{ status: 'failed', outcome: { error: expect.stringContaining('没有跑完') } }])
  // The Store closes as the Runtime closes it, and only then does the command it gave up on end.
  const save = vi.spyOn(store.routines, 'save')
  store.db.close()
  const rejections: unknown[] = []
  const collect = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', collect)
  try {
    abort.abort()
    vi.useRealTimers()
    await new Promise(resolve => setTimeout(resolve, 500))
  } finally {
    process.off('unhandledRejection', collect)
  }
  // Its run is already recorded as failed, so the late end neither writes nor reports.
  expect(save).not.toHaveBeenCalled()
  expect(rejections).toEqual([])
}, 20_000)

it('converges a confirmation that outlived the shutdown wait, instead of leaving it confirmed without a result', async () => {
  const runner = routines([rule({ run: { command: 'printf ready', stdin: 'none' }, confirm: { command: 'sleep 20 | cat' } })])
  runner.handle(trigger())
  await runner.stop()
  expect(store.routines.recent()[0]!.status).toBe('pending')
  // The claim records the confirmation; its command then outlives the shutdown wait.
  expect(runner.handle(confirmation('确认 #1'))).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 150))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const stopped = runner.stop()
  vi.advanceTimersByTime(10_000)
  await stopped
  const run = store.routines.recent()[0]!
  expect(run).toMatchObject({ status: 'failed', confirmed: { by: 'staff-1' } })
  expect(run.outcome?.error).toContain('确认命令没有跑完')
  // The panel's projection reads that run as failed with the reason, not as a confirmation without a result.
  expect(routineRunViews([run], clock)[0]).toMatchObject({ state: 'failed' })
  expect(routineRunViews([run], clock)[0]!.error).toContain('确认命令没有跑完')
  abort.abort()
  vi.useRealTimers()
}, 20_000)

it('feeds the message to a command that asks for it', async () => {
  const runner = routines([rule({ run: { command: 'cat', stdin: 'message' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.outcome).toMatchObject({ ok: true, summary: '报备：明天 10 点开售' })
}, 30_000)

it('renders labeled lines as a table, and keeps every other line as its own paragraph', async () => {
  const output = '====\n开售: 明天 10:00\n副本数: 6\n===='
  const runner = routines([rule({ run: { command: `printf '%s' '${output}'`, stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  // The two labeled lines form one table, in the order the command printed them.
  expect(text).toContain('| 项 | 值 |\n| --- | --- |\n| 开售 | 明天 10:00 |\n| 副本数 | 6 |')
  // The unlabeled lines stay literal paragraphs on either side of it, and nothing is quoted.
  expect(text).toContain('====\n\n| 项 | 值 |')
  expect(text).toContain('| 副本数 | 6 |\n\n====')
  expect(text).not.toContain('> ')
  // A command that prints no copy line gets no output fence.
  expect(text).not.toContain('```')
  expect(text.split('\n')[0]).toBe('例行任务「报备」#1 执行成功（退出码 0）')
  expect(store.routines.recent()[0]!.outcome!.summary).toBe(output)
})

it('groups labeled lines into tables and keeps a stray line out of them', async () => {
  const output = '类型: 杂志型\n判定: 有 2 条「加购」数字\n开售: 2026-12-22T11:00:00+08:00\n…………\n生效时段: 2026-12-22 10:30'
  const runner = routines([rule({ run: { command: `printf '%s' '${output}'`, stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  // The first three labeled lines are one table, in the order the command printed them.
  expect(text).toContain('| 项 | 值 |\n| --- | --- |\n| 类型 | 杂志型 |\n| 判定 | 有 2 条「加购」数字 |\n'
    + '| 开售 | 2026-12-22T11:00:00+08:00 |')
  // The unlabeled line breaks the table: it stays a paragraph, and the next labeled line opens another table.
  expect(text).toContain('| 开售 | 2026-12-22T11:00:00+08:00 |\n\n…………\n\n| 项 | 值 |')
  expect(text).not.toContain('| ………… |')
})

it('escapes a pipe in a table cell, caps one table at twenty rows, and leaves an unlabeled body tableless', () => {
  expect(renderBlocks(reportBlocks(['管道: a | b', '另一行: c'])))
    .toBe('| 项 | 值 |\n| --- | --- |\n| 管道 | a \\| b |\n| 另一行 | c |')
  expect(renderBlocks(reportBlocks(['====', '没有标签的行']))).toBe('====\n\n没有标签的行')
  // A longer run keeps its first twenty rows and continues as text, rather than opening a second table.
  const blocks = reportBlocks(Array.from({ length: 21 }, (_, index) => `项${index}: ${index}`))
  expect(blocks.map(block => block.kind)).toEqual(['table', 'text'])
  const table = blocks[0]
  expect(table?.kind === 'table' ? table.rows : []).toHaveLength(20)
})

it('cuts a long output at a line boundary and marks what it dropped', async () => {
  // A line that does not fit is not cut in the middle: nothing of it is kept.
  expect(reportBody('a b c', 2)).toEqual({ lines: [], cut: true })
  expect(reportBody('a b\nc d', 9)).toEqual({ lines: ['a b', 'c d'], cut: false })
  // Blank lines go first, and the rest that did not fit is one ellipsis line.
  expect(reportBody('a b\n\nc d', 3)).toEqual({ lines: ['a b'], cut: true })
  const long = Array.from({ length: 400 }, (_, index) => `第${index}行`).join('\n')
  const body = reportBody(long, 20)
  expect(body.cut).toBe(true)
  expect(body.lines.every(line => /^第\d+行$/.test(line))).toBe(true)
  expect(wordCount(body.lines.join('\n'))).toBeLessThanOrEqual(20)
  const runner = routines([rule({ run: { command: `printf '%s' '${long}'`, stdin: 'none' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  expect(wordCount(text)).toBeLessThanOrEqual(IM_WORDS)
  // Whole lines only: the last kept line ends as the command printed it, then one ellipsis paragraph.
  expect(text).toMatch(/第\d+行\n\n…$/)
  expect(text).toContain('第0行')
  expect(text).not.toContain('第399行')
})

it('numbers runs per rule, settling the number before the command ends', async () => {
  const runner = routines([rule({ run: { command: 'sleep 0.4; printf ok', stdin: 'none' } }),
    rule({ id: 'alert', name: '预警', when: { group: GROUP, matches: '^预警' } })])
  runner.handle(trigger())
  runner.handle(trigger({ id: 'dingtalk:m5', meta: { conversationId: GROUP, messageId: 'm5' } }))
  runner.handle(trigger({ id: 'dingtalk:m6', text: '预警：磁盘要满', meta: { conversationId: GROUP, messageId: 'm6' } }))
  // Both runs of the rule are numbered while their commands still run, so two that finish together cannot collide.
  expect(store.routines.recent().map(run => [run.routine, run.number, run.status])).toEqual([['alert', 1, 'running'],
    ['report', 2, 'running'], ['report', 1, 'running']])
  await runner.stop()
  expect(store.routines.recent().map(run => [run.routine, run.number, run.status])).toEqual([['alert', 1, 'succeeded'],
    ['report', 2, 'succeeded'], ['report', 1, 'succeeded']])
})

it('writes every application when the confirmation names only one', async () => {
  // The plugin passes the words through; the command decides. An application the person did not name is written with its
  // algorithm value — a confirmation accepts the whole plan, it does not skip what it does not mention.
  const command = [
    'd=100; a=30; s=20',
    'case "$ROUTINE_CONFIRM_TEXT" in',
    '  *"daogou改为"*) d=${ROUTINE_CONFIRM_TEXT#*daogou改为}; d=${d%%[!0-9]*};;',
    'esac',
    "printf 'text=%s\\ndaogou=%s\\napi-shop=%s\\nshop=%s' \"$ROUTINE_CONFIRM_TEXT\" \"$d\" \"$a\" \"$s\"",
  ].join('\n')
  const runner = routines([rule({ run: { command: 'printf ready', stdin: 'none' }, confirm: { command } })])
  runner.handle(trigger())
  await runner.stop()
  const token = store.routines.recent()[0]!.token!
  expect(runner.handle(confirmation(`#${token} daogou改为130`, 'm2'))).toBe(true)
  await runner.stop()
  const outcome = store.routines.recent()[0]!.confirmed!.outcome!
  expect(outcome.ok).toBe(true)
  // All three were written: the named one from the person, the others from the algorithm.
  expect(outcome.summary).toContain('text=daogou改为130')
  expect(outcome.summary).toContain('daogou=130')
  expect(outcome.summary).toContain('api-shop=30')
  expect(outcome.summary).toContain('shop=20')
  // The adjustment line names only what the person changed, never the applications it left alone.
  const text = messages.at(-1)!.text
  const adjustment = text.slice(text.indexOf('按你的调整：'))
  expect(adjustment).toContain('daogou改为130')
  expect(adjustment).not.toContain('api-shop')
  expect(adjustment).not.toContain('shop=')
})

it('offers no copy line once a confirmation has written the values', async () => {
  // An old script still prints `[copy] ` after the write; the run is over, so it is ordinary text rather than a plan.
  const output = '已写入：daogou 120 · api-shop-sc 30\n[copy] daogou 63 · api-shop-sc 28'
  const runner = routines([rule({ run: { command: 'printf ready', stdin: 'none' },
    confirm: { command: `printf '%s' '${output}'` } })])
  runner.handle(trigger())
  await runner.stop()
  const token = store.routines.recent()[0]!.token!
  expect(runner.handle(confirmation(`#${token}`, 'm2'))).toBe(true)
  await runner.stop()
  const text = messages.at(-1)!.text
  // No fence at all: the values are written, and no instruction is offered a second time.
  expect(text).not.toContain('```')
  expect(text).toContain('| 已写入 | daogou 120 · api-shop-sc 30 |')
  expect(text).toContain('[copy] daogou 63 · api-shop-sc 28')
  expect(text).not.toContain('执行成功')
})

it('fences a copy line even when the command failed', async () => {
  const output = '[copy] daogou 63 · api-shop-sc 28\n错误: HTTP 502'
  const runner = routines([rule({ run: { command: `printf '%s' '${output}' >&2; exit 2`, stdin: 'none' },
    confirm: { command: 'printf merged' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  // The same structure on a failure: the summary says so, the copy line keeps its fence, the rest is quoted.
  expect(text.split('\n')[0]).toContain('执行失败：退出码 2')
  expect(text.split('```')).toHaveLength(5)
  expect(text.split('```')[1]).toBe('\ndaogou 63 · api-shop-sc 28\n')
  expect(text).toContain('| 错误 | HTTP 502 |')
})

it('keeps a body line that looks like a fence from ending the message structure', async () => {
  const output = '```js\n> 已有引用\n====\n普通行'
  const runner = routines([rule({ run: { command: `printf '%s' '${output}'`, stdin: 'none' },
    confirm: { command: 'printf merged' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  // The body's three backticks become full-width, so the message still has exactly one fence: the instruction.
  expect(text.split('```')).toHaveLength(3)
  expect(text).toContain('｀｀｀js')
  // A line that already starts with `>` is left as written, and `====` stays literal.
  expect(text).toContain('> 已有引用')
  expect(text).toContain('====')
  expect(text).toContain('普通行')
})

it('puts exactly two fences in a pending report: the copy line first, the instruction second', async () => {
  const output = '[copy] daogou 63 · api-shop-sc 28\nNEVIS 定时弹性伸缩 · 试运行\n类型: 杂志型'
  const runner = routines([rule({ run: { command: `printf '%s' '${output}'`, stdin: 'none' }, confirm: { command: 'printf merged' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  const parts = text.split('```')
  // Two fences, each closed on its own: the copy line first, the instruction second, nothing nested.
  expect(parts).toHaveLength(5)
  // The prefix is not part of what a person copies.
  expect(parts[1]).toBe('\ndaogou 63 · api-shop-sc 28\n')
  // Everything else follows the copy fence: a paragraph, then the labeled line as a table row.
  expect(parts[2]).toContain('NEVIS 定时弹性伸缩 · 试运行')
  expect(parts[2]).toContain('| 类型 | 杂志型 |')
  expect(parts[3]).toBe(`\n#${store.routines.recent()[0]!.token!}\n`)
  expect(parts[4]).toBe('')
})

it('offers the instruction below a failed run too, once', async () => {
  const runner = routines([rule({ run: { command: 'printf boom >&2; exit 3', stdin: 'none' }, confirm: { command: 'printf merged' } })])
  expect(runner.handle(trigger())).toBe(true)
  await runner.stop()
  const text = messages[0]!.text
  expect(text).toContain('例行任务「报备」#1 执行失败：退出码 3')
  // A person may retry, so the instruction is still offered.
  // The failure's own words are shown too, and the instruction is the run's only fence.
  expect(text).toContain('boom')
  expect(text.split('```')).toHaveLength(3)
  expect(text.split('```')[1]).toBe(`\n#${store.routines.recent()[0]!.token!}\n`)
  expect(store.routines.recent()[0]!.status).toBe('failed')
})

it('names each waiting run with its own token, so two rules never collide', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } }),
    rule({ id: 'alert', name: '预警', when: { group: GROUP, matches: '^预警' }, confirm: { command: 'printf cleared' } })])
  runner.handle(trigger())
  runner.handle(trigger({ id: 'dingtalk:m7', text: '预警：磁盘要满', meta: { conversationId: GROUP, messageId: 'm7' } }))
  await runner.stop()
  const [alertRun, reportRun] = store.routines.recent()
  expect(alertRun!.token).toMatch(/^r[0-9a-z]{3}$/)
  expect(reportRun!.token).toMatch(/^r[0-9a-z]{3}$/)
  expect(alertRun!.token).not.toBe(reportRun!.token)
  // Each token names exactly one run, so no rule name is needed to confirm it.
  expect(runner.handle(confirmation(`#${reportRun!.token}`, 'm8'))).toBe(true)
  await runner.stop()
  expect(store.routines.get(reportRun!.id)!.status).toBe('confirmed')
  expect(store.routines.get(alertRun!.id)!.status).toBe('pending')
  expect(runner.handle(confirmation(`#${alertRun!.token}`, 'm9'))).toBe(true)
  await runner.stop()
  expect(store.routines.get(alertRun!.id)!.status).toBe('confirmed')
})

it('hands the changes a token reply carries to the command, and quotes them back', async () => {
  const runner = routines([rule({ run: { command: 'printf ready', stdin: 'none' },
    confirm: { command: 'printf "%s" "$ROUTINE_CONFIRM_TEXT"' } })])
  runner.handle(trigger())
  await runner.stop()
  const token = store.routines.recent()[0]!.token!
  expect(runner.handle(confirmation(`#${token} daogou改为120，api-shop 30，shop 20`, 'm2'))).toBe(true)
  await runner.stop()
  // The command received exactly what the person said besides the token, and the report quotes it.
  expect(store.routines.recent()[0]).toMatchObject({ status: 'confirmed',
    confirmed: { outcome: { ok: true, summary: 'daogou改为120，api-shop 30，shop 20' } } })
  expect(messages.at(-1)!.text).toContain('按你的调整：daogou改为120，api-shop 30，shop 20')
})

it('leaves the confirmation text empty for the older form', async () => {
  const runner = routines([rule({ run: { command: 'printf ready', stdin: 'none' },
    confirm: { command: 'printf "[%s]" "$ROUTINE_CONFIRM_TEXT"' } })])
  runner.handle(trigger())
  await runner.stop()
  expect(runner.handle(confirmation('确认 #1'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.confirmed!.outcome!.summary).toBe('[]')
  expect(messages.at(-1)!.text).not.toContain('按你的调整')
})

it('reads a token through a leading mention and a no-break space', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  runner.handle(trigger())
  await runner.stop()
  const first = store.routines.recent()[0]!.token!
  // A mention run before the token is how a person addresses the robot, not part of the instruction.
  expect(runner.handle(confirmation(`@小钉 #${first}`, 'm2'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.status).toBe('confirmed')
  runner.handle(trigger({ id: 'dingtalk:m3', meta: { conversationId: GROUP, messageId: 'm3' } }))
  await runner.stop()
  const second = store.routines.recent()[0]!.token!
  // A copied token chip often carries a no-break space; it parses like an ordinary one.
  expect(runner.handle(confirmation(`#${second}\u00A0`, 'm4'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.status).toBe('confirmed')
})

it('answers a token nothing waits for instead of staying silent', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  runner.handle(trigger())
  await runner.stop()
  expect(runner.handle(confirmation('#rzzz', 'm2'))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('#rzzz 这条已经处理过或已过期。')
  expect(store.routines.recent()[0]!.status).toBe('pending')
})

it('answers a token that already confirmed its run as handled', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  runner.handle(trigger())
  await runner.stop()
  const token = store.routines.recent()[0]!.token!
  expect(runner.handle(confirmation(`#${token}`, 'm2'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.status).toBe('confirmed')
  expect(runner.handle(confirmation(`#${token}`, 'm3'))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe(`#${token} 这条已经处理过或已过期。`)
})

it('refuses a token reply from anyone but the initiator, and leaves the run waiting', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  runner.handle(trigger())
  await runner.stop()
  const token = store.routines.recent()[0]!.token!
  expect(runner.handle(confirmation(`#${token} daogou改为130`, 'm2', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toContain('只有发起人 王云鹤 可以确认')
  expect(store.routines.recent()[0]!.status).toBe('pending')
})

it('waits for a confirmation, runs its command, and reports both steps', async () => {
  const file = join(directory, 'merged.txt')
  const runner = routines([rule({ confirm: { command: `printf merged >> '${file}'; printf 合并好了` } })])
  runner.handle(trigger())
  await runner.stop()
  expect(store.routines.recent()).toMatchObject([{ status: 'pending', number: 1, expiresAt: '2026-03-02T00:00:00.000Z' }])
  // The instruction is the run's token, in a fence of its own below the output's fence, so it can be copied whole.
  const token = store.routines.recent()[0]!.token!
  expect(token).toMatch(/^r[0-9a-z]{3}$/)
  expect(messages.at(-1)!.text).toContain(`回复下面的指令确认执行；24 小时内有效。\n\n\`\`\`\n#${token}\n\`\`\``)
  // The report prints no copy line, so the instruction is its only fence.
  expect(messages.at(-1)!.text.split('```')).toHaveLength(3)
  expect(messages.at(-1)!.text.split('```')[1]).toBe(`\n#${token}\n`)
  expect(runner.handle(confirmation('确认 #1'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()).toMatchObject([{ status: 'confirmed', confirmed: { by: 'staff-1', outcome: { ok: true, exitCode: 0 } } }])
  expect(readFileSync(file, 'utf8')).toBe('merged')
  expect(messages.at(-1)!.text).toContain('例行任务「报备」#1 已确认执行（退出码 0）')
  expect(messages.at(-1)!.text).not.toContain('执行成功')
  expect(board.all.routines).toMatchObject({ state: 'ready' })
})

it('refuses a confirmation from anyone but the initiator, and leaves the run waiting for them', async () => {
  const file = join(directory, 'merged.txt')
  const runner = routines([rule({ confirm: { command: `printf merged >> '${file}'; printf 合并好了` } })])
  runner.handle(trigger())
  await runner.stop()
  // A colleague in the report group is refused without touching the run, and no command runs.
  expect(runner.handle(confirmation('确认 #1', 'm2', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('只有发起人 王云鹤 可以确认 #1；这条仍在等待，请发起人回复「确认 #1」。')
  expect(store.routines.recent()[0]).toMatchObject({ status: 'pending', number: 1 })
  expect(() => readFileSync(file, 'utf8')).toThrow()
  // The attempt is logged, and the run is still the initiator's to confirm.
  expect(warn).toHaveBeenCalledTimes(1)
  expect(String(warn.mock.calls[0]![0])).toContain('not its initiator')
  expect(warn.mock.calls[0]).toContain('staff-2')
  // The initiator confirming afterwards still runs the command: nobody in the group can void a run.
  expect(runner.handle(confirmation('确认 #1', 'm3'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]).toMatchObject({ status: 'confirmed', confirmed: { by: 'staff-1' } })
  expect(readFileSync(file, 'utf8')).toBe('merged')
})

it('names the initiator by ID when the run recorded no display name', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  runner.handle(trigger({ meta: { conversationId: GROUP, messageId: 'm1', actorIds: ['staff-1'] } }))
  await runner.stop()
  expect(runner.handle(confirmation('确认 #1', 'm2', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('只有发起人 staff-1 可以确认 #1；这条仍在等待，请发起人回复「确认 #1」。')
  expect(store.routines.recent()[0]!.status).toBe('pending')
})

it('answers one person\'s repeated refusal once per window, and logs every attempt', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  runner.handle(trigger())
  await runner.stop()
  const before = messages.length
  expect(runner.handle(confirmation('确认 #1', 'm2', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages).toHaveLength(before + 1)
  // A retry inside the window is logged, and nothing reaches the group.
  expect(runner.handle(confirmation('确认 #1', 'm3', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages).toHaveLength(before + 1)
  expect(warn).toHaveBeenCalledTimes(2)
  // Past the window the answer goes out again, and the run still waits.
  clock += 61_000
  expect(runner.handle(confirmation('确认 #1', 'm4', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages).toHaveLength(before + 2)
  expect(store.routines.recent()[0]!.status).toBe('pending')
})

it('lets an ID the rule lists confirm a run beside the person who started it', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' }, confirmers: ['staff-9'] })])
  runner.handle(trigger())
  await runner.stop()
  // The refusal names the allowlist too, so the group knows who else may confirm; IDs are what the rule stores.
  expect(runner.handle(confirmation('确认 #1', 'm2', { actor: { source: 'dingtalk', id: 'staff-2' } }))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('只有发起人 王云鹤 或白名单成员 staff-9 可以确认 #1；这条仍在等待，请发起人或白名单成员回复「确认 #1」。')
  expect(store.routines.recent()[0]!.status).toBe('pending')
  expect(runner.handle(confirmation('确认 #1', 'm3', { actor: { source: 'dingtalk', id: 'staff-9' } }))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]).toMatchObject({ status: 'confirmed', confirmed: { by: 'staff-9' } })
})

it('reads the confirmation shapes a person writes, from no space to the bare word', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  for (const [index, template] of ['确认#N', '确认 #N', '确认  #N '].entries()) {
    const number = index + 1
    runner.handle(trigger({ id: `dingtalk:start-${index}`, meta: { conversationId: GROUP, messageId: `start-${index}` } }))
    await runner.stop()
    expect(runner.handle(confirmation(template.replace('N', String(number)), `m${index + 2}`))).toBe(true)
    await runner.stop()
    expect(store.routines.recent()[0]).toMatchObject({ number, status: 'confirmed' })
  }
  // The bare word still confirms the only run waiting.
  runner.handle(trigger({ id: 'dingtalk:start-bare', meta: { conversationId: GROUP, messageId: 'start-bare' } }))
  await runner.stop()
  expect(runner.handle(confirmation('确认', 'm9'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.status).toBe('confirmed')
  // A word that only starts with the keyword is not a confirmation, and is left to everything else.
  expect(runner.handle(confirmation('确认一下', 'm10'))).toBe(false)
  expect(store.routines.recent().filter(run => run.status === 'pending')).toEqual([])
  await runner.stop()
})

it('accepts the bare word while one run waits, and asks for a number when several do', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } }),
    rule({ id: 'alert', name: '预警', when: { group: GROUP, matches: '^预警' }, confirm: { command: 'printf cleared' } })])
  runner.handle(trigger())
  await runner.stop()
  // One run waits: the word alone names it.
  expect(runner.handle(confirmation('确认', 'm2'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent().filter(run => run.status === 'confirmed')).toHaveLength(1)
  // Two wait, each first of its own rule: the bare word is refused, and naming the rule settles it.
  runner.handle(trigger({ id: 'dingtalk:m7', meta: { conversationId: GROUP, messageId: 'm7' } }))
  runner.handle(trigger({ id: 'dingtalk:m8', text: '预警：磁盘要满', meta: { conversationId: GROUP, messageId: 'm8' } }))
  await runner.stop()
  const refused = messages.length
  expect(runner.handle(confirmation('确认', 'm9'))).toBe(true)
  expect(messages).toHaveLength(refused + 1)
  // Numbers are per rule, so the newest run of each rule waits here.
  expect(messages.at(-1)!.text).toContain('有多条待确认（#1、#2）')
  expect(runner.handle(confirmation('确认 预警 #1', 'm10'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent().find(run => run.routine === 'alert')!.status).toBe('confirmed')
  expect(store.routines.recent().find(run => run.routine === 'report' && run.number === 2)!.status).toBe('pending')
})

it('refuses a confirmation after its deadline, and runs nothing', async () => {
  const file = join(directory, 'merged.txt')
  const runner = routines([rule({ confirm: { command: `printf merged >> '${file}'; printf 合并好了`, ttlHours: 1 } })])
  runner.handle(trigger())
  await runner.stop()
  clock += 2 * 3_600_000
  expect(runner.handle(confirmation('确认 #1'))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('确认 #1 未执行：1 小时内没有确认，已过期。')
  expect(messages.at(-1)!.text).not.toContain('```')
  expect(store.routines.recent()[0]!.status).toBe('expired')
  expect(() => readFileSync(file, 'utf8')).toThrow()
  expect(board.all.routines).toMatchObject({ state: 'error', detail: 'Routine "报备" #1 expired without confirmation' })
  // The overview and the panel's own endpoint read the same lapse as expired, from the same row, without a write.
  expect(runRow(store.routines.recent()[0]!, clock).status).toBe('expired')
  expect(routineRunViews(store.routines.recent(20), clock)[0]!.state).toBe('expired')
})

it('runs one confirmation once, and refuses the number afterwards', async () => {
  const file = join(directory, 'merged.txt')
  const runner = routines([rule({ confirm: { command: `printf merged >> '${file}'; printf 合并好了` } })])
  runner.handle(trigger())
  await runner.stop()
  runner.handle(confirmation('确认 #1', 'm2'))
  await runner.stop()
  expect(runner.handle(confirmation('确认 #1', 'm3'))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('确认 #1 未执行：这条已经确认过了。')
  // Nothing waits any more, so no instruction is offered.
  expect(messages.at(-1)!.text).not.toContain('```')
  expect(readFileSync(file, 'utf8')).toBe('merged')
})

it('records a failed confirmation command as the run\'s failure, and the panel shows it', async () => {
  const runner = routines([rule({ confirm: { command: 'printf "无法合并" >&2; exit 4' } })])
  runner.handle(trigger())
  await runner.stop()
  expect(runner.handle(confirmation('确认 #1'))).toBe(true)
  await runner.stop()
  // The run's own command succeeded; the write a person confirmed did not, and that is what the run now says.
  expect(store.routines.recent()).toMatchObject([{ status: 'failed',
    confirmed: { by: 'staff-1', outcome: { ok: false, exitCode: 4, error: '退出码 4' } } }])
  const [view] = routineRunViews(store.routines.recent(20), clock)
  expect(view).toMatchObject({ state: 'failed' })
  expect(view!.error).toBe('退出码 4')
  expect(messages.at(-1)!.text).toContain('例行任务「报备」#1 已确认执行失败：退出码 4')
  expect(board.all.routines).toMatchObject({ state: 'error', detail: 'Routine "报备" #1 failed: 退出码 4' })
})

it('confirms a waiting run after the rule\'s report group changed', async () => {
  let current = [rule({ confirm: { command: 'printf merged' } })]
  const runner = new Routines({ store, outbox: { send: message => { messages.push(message) } }, health: board.claim('routines'),
    rules: () => current, now: () => clock, logger: testLogger, lifetime: abort.signal })
  runner.handle(trigger())
  await runner.stop()
  // The rule now reports somewhere else; the run still waits in the group it reported into, and confirms there.
  current = [rule({ confirm: { command: 'printf merged' }, report: { to: 'cid-new' } })]
  expect(runner.handle(confirmation('确认 #1'))).toBe(true)
  await runner.stop()
  expect(store.routines.recent()[0]!.status).toBe('confirmed')
})

it('runs one confirmation when two arrive at once, and answers the other as already confirmed', async () => {
  const file = join(directory, 'merged.txt')
  const runner = routines([rule({ confirm: { command: `printf x >> '${file}'; sleep 0.2; printf merged` } })])
  runner.handle(trigger())
  await runner.stop()
  // Both messages are taken before either command ends: the claim decides which one runs it.
  expect(runner.handle(confirmation('确认 #1', 'm2'))).toBe(true)
  expect(runner.handle(confirmation('确认 #1', 'm3'))).toBe(true)
  await runner.stop()
  expect(readFileSync(file, 'utf8')).toBe('x')
  expect(store.routines.recent().filter(run => run.status === 'confirmed')).toHaveLength(1)
  expect(messages.map(message => message.text)).toEqual(expect.arrayContaining([
    expect.stringContaining('确认 #1 未执行：这条已经确认过了。'),
    expect.stringContaining('例行任务「报备」#1 已确认执行')]))
})

it('refuses a number no run waits for', async () => {
  const runner = routines([rule({ confirm: { command: 'printf merged' } })])
  expect(runner.handle(confirmation('确认 #9'))).toBe(true)
  await runner.stop()
  expect(messages.at(-1)!.text).toBe('没有待确认的 #9；请核对编号。')
  expect(store.routines.recent()).toEqual([])
})

it('reads the three shapes a confirmation takes', () => {
  const report = rule({ confirm: { command: 'printf merged' } })
  const alert = rule({ id: 'alert', name: '预警', confirm: { keyword: '执行', command: 'printf cleared' } })
  expect(confirmAttempt([report, alert], '确认 #3')).toEqual({ number: 3 })
  expect(confirmAttempt([report, alert], '确认 报备 #3')).toMatchObject({ number: 3, routine: { id: 'report' } })
  expect(confirmAttempt([report, alert], '确认')).toEqual({})
  expect(confirmAttempt([report, alert], '执行 预警 #2')).toMatchObject({ number: 2, routine: { id: 'alert' } })
  expect(confirmAttempt([report, alert], '确认一下')).toBeUndefined()
  expect(confirmAttempt([report, alert], '报备：明天 10 点开售')).toBeUndefined()
})

it('lists the newest runs on the overview, beside the problem a failed one raises', async () => {
  const runner = routines([rule({ run: { command: 'printf boom >&2; exit 3', stdin: 'none' } })])
  runner.handle(trigger())
  await runner.stop()
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind)
  const view = overview({ store, sources, links: () => ({ url: 'https://example.test/m', label: { zh: '消息', en: 'Message' } }) },
    board.all, 'v1', { running: 0, queued: 0 }, undefined)
  expect(view.routines.runs).toMatchObject([{ routine: 'report', number: 1, message: 'dingtalk:m1', status: 'failed',
    startedAt: '2026-03-01T00:00:00.000Z', summary: 'boom' }])
  expect(view.problems).toContainEqual({ kind: 'runtime-error', name: 'routines', detail: 'Routine "报备" #1 failed: 退出码 3' })
})

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('answers a rule\'s message without opening a ticket, while the next request still reaches the Policy', async () => {
  h = await startRuntime(seeded => {
    const settings = seeded.settings()
    seeded.saveSettings({ ...settings, executor: { ...settings.executor, routines: [RoutineSchema.parse({ id: 'report', name: '报备',
      when: { group: CHAT, matches: '^报备' }, run: { command: 'printf 开售护航已就绪' }, report: { to: CHAT } })] } })
  })
  const report = feishu('1', '报备：明天 10 点开售', { mentions: [] })
  expect(h.runtime.receive(report)).toBe('stored')
  await h.runtime.routines.stop()
  // The rule answered it: no Trigger reached the Engine, so there is no candidate, no Eval and no Ticket.
  expect(h.candidates()).toEqual([])
  expect(h.runtime.store.tickets.list()).toEqual([])
  expect(h.runtime.store.triggers.get(report.id)).toBeUndefined()
  expect(h.runtime.store.routines.recent()).toMatchObject([{ routine: 'report', number: 1, message: report.id, status: 'succeeded' }])
  const queued = h.runtime.store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(String(row.value)) as OutboundMessage)
  expect(queued).toMatchObject([{ kind: 'notice', purpose: 'answer', channel: { source: 'feishu', address: { chatId: CHAT } } }])
  expect(queued[0]!.text).toContain('例行任务「报备」#1 执行成功（退出码 0）')
  // A message no rule answers takes the Policy's path, exactly as before the rules existed.
  const request = feishu('2', '@bot 修一下回归')
  h.runtime.receive(request)
  await h.runtime.idle()
  expect(h.candidates()).toEqual([request.id])
})

it('converges the runs a restart left running before a Source delivers anything', async () => {
  h = await startRuntime(seeded => {
    seeded.routines.start({ id: 'left-running', routine: 'report', routineName: '报备', message: 'dingtalk:old', source: 'dingtalk',
      group: CHAT, report: CHAT, status: 'running', startedAt: '2026-03-01T00:00:00.000Z' })
  })
  // The previous process owned that command and ended with it, so the run failed rather than staying live for ever.
  expect(h.runtime.store.routines.get('left-running')).toMatchObject({ status: 'failed' })
  expect(h.runtime.health.routines).toMatchObject({ state: 'error' })
  // The panel's own endpoint answers the same run with the failure text it can show.
  const { status, body } = await h.api('GET', 'routines/runs')
  expect(status).toBe(200)
  expect(body).toMatchObject([{ id: 'left-running', routine: '报备', state: 'failed' }])
  expect(JSON.stringify(body)).toContain('没有跑完')
})

it('shows a failed confirmation through the endpoint the panel reads', async () => {
  h = await startRuntime(seeded => {
    const settings = seeded.settings()
    seeded.saveSettings({ ...settings, executor: { ...settings.executor, routines: [RoutineSchema.parse({ id: 'report', name: '报备',
      when: { group: CHAT, matches: '^报备' }, run: { command: 'printf 开售护航已就绪' }, report: { to: CHAT },
      confirm: { command: 'printf "无法合并" >&2; exit 4' } })] } })
  })
  expect(h.runtime.receive(feishu('1', '报备：明天 10 点开售'))).toBe('stored')
  await h.runtime.routines.stop()
  expect(h.runtime.receive(feishu('2', '确认 #1'))).toBe('stored')
  await h.runtime.routines.stop()
  const { body } = await h.api('GET', 'routines/runs')
  const first = Array.isArray(body) ? body[0] as { state?: string; error?: string } | undefined : undefined
  expect(first).toMatchObject({ state: 'failed' })
  expect(first!.error).toContain('退出码 4')
})

it('converges a confirmation a restart claimed but never finished, and the panel reads it as failed', async () => {
  h = await startRuntime(seeded => {
    const claimed = seeded.routines.start({ id: 'claimed', routine: 'report', routineName: '报备', message: 'dingtalk:old',
      source: 'dingtalk', group: CHAT, report: CHAT, status: 'pending', startedAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-03-02T00:00:00.000Z' })!
    seeded.routines.save({ ...claimed, status: 'confirmed', confirmed: { at: '2026-03-01T00:05:00.000Z', by: 'ou_alice' } })
    seeded.routines.start({ id: 'waiting', routine: 'report', routineName: '报备', message: 'dingtalk:waiting',
      source: 'dingtalk', group: CHAT, report: CHAT, status: 'pending', startedAt: '2026-03-01T00:06:00.000Z',
      expiresAt: '2026-03-02T00:06:00.000Z' })
  })
  expect(h.runtime.store.routines.get('claimed')).toMatchObject({ status: 'failed' })
  // A run still waiting for its person survives the restart and stays confirmable.
  expect(h.runtime.store.routines.get('waiting')!.status).toBe('pending')
  const { body } = await h.api('GET', 'routines/runs')
  const claimed = Array.isArray(body) ? body.find(run => (run as { id?: string }).id === 'claimed') as { state?: string; error?: string } | undefined : undefined
  expect(claimed).toMatchObject({ state: 'failed' })
  expect(claimed!.error).toContain('确认命令没有跑完')
})

it('projects a stored run into the panel shape, renaming status to state', () => {
  // `GET routines/runs` answers the panel's shape; the stored row keeps its own column names.
  const run = store.routines.start({ id: 'r1', routine: 'report', routineName: '报备', message: 'm1', source: 'dingtalk', group: GROUP,
    report: REPORT, status: 'succeeded', startedAt: new Date(clock).toISOString(),
    outcome: { ok: true, exitCode: 0, timedOut: false, summary: 'ok' } })!
  const [view] = routineRunViews(store.routines.recent(20), clock)
  expect(view).toMatchObject({ id: run.id, routine: '报备', state: 'succeeded', summary: 'ok' })
  expect((view as { startedAt: string }).startedAt).toBe(run.startedAt)
})
