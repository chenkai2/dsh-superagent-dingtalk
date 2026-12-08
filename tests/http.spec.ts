import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { describePerson } from '../src/sources/dingtalk-people.ts'
import { recordWorkerMountFailure, resetWorkerMountFailures } from '../src/app/mcp-servers.ts'
import { SetupError } from '../src/setup.ts'

afterEach(() => { resetWorkerMountFailures(); vi.unstubAllEnvs() })

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
    registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel, on whichever host serves it', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  // The header is the gate: a browser cannot set it cross-origin without a preflight this server never grants.
  for (const headers of [{ 'x-orchestrator-request': undefined },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Reached through a proxy the panel accepts the name that served the page, because authentication runs before this.
  expect(await post({ host: 'dsh.example.com', origin: 'https://dsh.example.com' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})
it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('lists a directory for the folder picker from the configured root, and answers an unreadable one in place', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-browse-'))
  mkdirSync(join(root, 'work'))
  const call = serve({ store: { settings: () => SettingsSchema.parse({ executor: { directory: root } }) } })
  // No path asked for means the configured work root, which is what the field would otherwise be typed with.
  expect(await call('GET', 'browse')).toEqual({ status: 200, body: { path: root, parent: dirname(root),
    entries: [{ name: 'work', path: join(root, 'work') }] } })
  const gone = join(root, 'gone')
  expect(await call('GET', `browse?path=${encodeURIComponent(gone)}`)).toEqual({ status: 200, body: { path: gone,
    parent: root, entries: [], problem: `${gone} does not exist` } })
  expect(await call('GET', 'browse?path=relative')).toMatchObject({ status: 200, body: { entries: [],
    problem: 'relative is not an absolute path' } })
  expect(await call('GET', `browse?path=${encodeURIComponent(gone)}`, undefined, { 'x-orchestrator-request': undefined }))
    .toMatchObject({ status: 403 })
})

it('reports on the Execution settings the mounts that failed, so a person sees the reason where they chose the name', async () => {
  // Both layers point at empty directories: what this machine composes must not change the answer.
  const empty = mkdtempSync(join(tmpdir(), 'dsh-extras-'))
  vi.stubEnv('DSH_HOME', empty); vi.stubEnv('DSH_PROFILE_DIR', empty)
  const call = serve({})
  recordWorkerMountFailure('mcp', 'dbx', 'not-configured', 'the profile no longer configures dbx')
  const { status, body } = await call('GET', 'executor/extras')
  expect(status).toBe(200)
  expect(body.failures).toMatchObject([{ kind: 'mcp', name: 'dbx', code: 'not-configured', attempts: 1 }])
})

it('offers the IDs a Policy list can name, and says when a Source could not search its directory', async () => {
  const call = serve({
    store: { read: { recentSenders: (limit: number, source?: string) => [{ source: source ?? 'dingtalk', name: '陈凯',
      ids: ['11561'] }] } },
    sources: { instances: () => [{ id: 'dingtalk', kind: 'dingtalk', installed: true, enabled: true }],
      kind: () => ({ people: { describe: describePerson, search: async () => { throw new Error('dws exited with code 1') } } }) },
    sourceHost: {},
  })
  const sender = { id: '11561', name: '陈凯', source: 'dingtalk', form: 'staffId', shown: '11561', facts: [] }
  // The Source narrows what arrived, and the search that could not answer leaves the sender named.
  expect(await call('GET', 'people?source=dingtalk&q=%E9%99%88')).toEqual({ status: 200, body: { items: [sender],
    contactSearch: 'unavailable' } })
  // Without a typed name nothing waited on a directory, so the answer reports none.
  expect(await call('GET', 'people')).toEqual({ status: 200, body: { items: [sender] } })
  // A bots list is answered without asking a directory at all, so it claims nothing about one either.
  expect(await call('GET', 'people?kind=bot&q=%E9%99%88')).toEqual({ status: 200, body: { items: [sender] } })
})
