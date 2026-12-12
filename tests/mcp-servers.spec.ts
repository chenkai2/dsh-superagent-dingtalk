// Reading the MCP servers a profile composes so the Execution settings can offer them by name, mounting what an Executor
// Session was promised, remembering the mounts that failed, and hiding the MCP prompt text a worker cannot act on.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { afterEach, expect, it, vi } from 'vitest'
import { clearWorkerMountFailure, commandMissing, installedPlugins, profileFromPath, profileMcpServers,
  profilesInstalling, recordWorkerMountFailure, redactMountReason, resetWorkerMountFailures, resolveInstalledProfile,
  workerMountFailures } from '../src/app/mcp-servers.ts'
import { apply as applyWorkerMcp, inject as workerMcpInject, name as workerMcpName,
  type WorkerMcpSelection } from '../src/executor/worker-mcp.ts'

afterEach(() => { resetWorkerMountFailures(); vi.unstubAllEnvs() })

const profile = (text: string, file = 'cordis.patch.yml') => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
  writeFileSync(join(dir, file), text)
  return dir
}

it('finds every mcp-client row a profile mounts, with the transport each one uses', () => {
  const dir = profile(`- insert:
    - id: openviking
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: openviking
        transport: streamable-http
        url: 'https://example.invalid/mcp'
    - id: other
      name: '@deepseek-ai/dsh-something-else'
- insert:
    - id: dbx
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dbx
        transport: stdio
        command: dbx-mcp
        args: []
`)
  const { servers, problem } = profileMcpServers(dir, '')
  expect(problem).toBeUndefined()
  expect([...servers.keys()]).toEqual(['openviking', 'dbx'])
  expect(servers.get('dbx')).toMatchObject({ transport: 'stdio', config: { command: 'dbx-mcp' } })
})

it('reads the home-level patch too, because a profile composes over it', () => {
  const home = profile(`- insert:
    - id: dbx
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dbx
        transport: stdio
        command: dbx-mcp
`, 'cordis.patch.yml')
  const dir = profile(`- insert:
    - id: other-thing
      name: '@deepseek-ai/dsh-something-else'
`)
  // An installation configures its servers once at home level; the profile only adds its own rows.
  expect([...profileMcpServers(dir, home).servers.keys()]).toEqual(['dbx'])
})

it('offers nothing, and says why, when the profile cannot be read', () => {
  // A missing directory is a configuration question, not a crash: the settings say what is wrong.
  expect(profileMcpServers(undefined, '')).toMatchObject({ problem: expect.stringContaining('profile') })
  const empty = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
  expect(profileMcpServers(empty, '').servers.size).toBe(0)
  const broken = profile('name: [unclosed', 'cordis.yml')
  expect(profileMcpServers(broken, '').problem).toContain('could not be parsed')
})

it('finds the profile from a package inside its node_modules, and the plugins installed there', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-extras-'))
  const write = (parts: string[], manifest: unknown) => {
    const file = join(root, ...parts)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(manifest))
  }
  const pkg = join(root, 'node_modules', '@acme', 'thing')
  write(['node_modules', '@acme', 'thing', 'package.json'], { name: '@acme/thing', version: '1.2.3', dsh: { bundle: {} } })
  write(['node_modules', 'plain-plugin', 'package.json'], { name: 'plain-plugin', version: '0.1.0', dsh: { client: {} } })
  write(['node_modules', 'lodash', 'package.json'], { name: 'lodash', version: '4.0.0' })
  // A leftover copy keeps the original manifest name, so its directory no longer matches it.
  write(['node_modules', 'plain-plugin.bak-0.0.9', 'package.json'], { name: 'plain-plugin', version: '0.0.9', dsh: {} })
  // The package's own plugin cannot run inside an Executor, so it is reported by the code of that reason.
  write(['node_modules', '@chenkai114', 'dsh-superagent-dingtalk', 'package.json'],
    { name: '@chenkai114/dsh-superagent-dingtalk', version: '0.1.0', dsh: { bundle: {} } })
  // The package itself knows which profile it was installed into, which the host does not export.
  expect(profileFromPath(join(pkg, 'lib'))).toBe(root)
  const { plugins, skipped } = installedPlugins(join(root, 'node_modules'))
  expect(plugins.map(plugin => plugin.name)).toEqual(['@acme/thing', 'plain-plugin'])
  expect(plugins[0]).toMatchObject({ version: '1.2.3' })
  expect(skipped).toEqual([{ name: '@chenkai114/dsh-superagent-dingtalk', reason: 'self' }])
})

it('says when a stdio command is not on this machine, so a moved binary is visible', () => {
  // An upgrade that relocates a binary leaves an absolute path behind, and the tools simply never appear.
  expect(commandMissing({ command: '/nonexistent/bin/dbx-mcp' })).toBe(true)
  expect(commandMissing({ command: 'node' })).toBe(false)
  expect(commandMissing({ url: 'https://example.test/mcp' })).toBe(false)
})

it('records a mount that failed, counts its attempts, and forgets it once it mounts', () => {
  expect(workerMountFailures()).toEqual([])
  recordWorkerMountFailure('mcp', 'dbx', 'not-configured', 'the profile no longer configures dbx')
  recordWorkerMountFailure('plugin', '@acme/memory', 'not-installed', 'Cannot find package')
  expect(workerMountFailures()).toMatchObject([
    { kind: 'mcp', name: 'dbx', code: 'not-configured', attempts: 1 },
    { kind: 'plugin', name: '@acme/memory', code: 'not-installed', attempts: 1 },
  ])
  // A retry that fails again counts, and the latest reason is what the panel shows.
  recordWorkerMountFailure('mcp', 'dbx', 'refused', 'invalid transport')
  expect(workerMountFailures().at(-1)).toMatchObject({ name: 'dbx', code: 'refused', reason: 'invalid transport', attempts: 2 })
  // A later successful mount clears the entry: a fixed path must stop being reported.
  clearWorkerMountFailure('mcp', 'dbx')
  expect(workerMountFailures().map(failure => failure.name)).toEqual(['@acme/memory'])
  clearWorkerMountFailure('plugin', '@acme/memory')
  expect(workerMountFailures()).toEqual([])
})

it('keeps only the newest failures, because the list is what a person acts on', () => {
  for (let index = 0; index < 25; index += 1) recordWorkerMountFailure('mcp', `server-${index}`, 'refused', 'no')
  const kept = workerMountFailures()
  expect(kept).toHaveLength(20)
  expect(kept[0]).toMatchObject({ name: 'server-5' })
  expect(kept.at(-1)).toMatchObject({ name: 'server-24' })
})

it('drops the query string of a URL in a reason, because that is where a key travels', () => {
  // A connection error quotes the address it used, and an mcp-client row carries its key in the query string.
  recordWorkerMountFailure('mcp', 'mimir', 'refused', 'connect failed for https://mimir.example.com/mcp?key=secret&x=1')
  expect(workerMountFailures()[0]!.reason).toBe('connect failed for https://mimir.example.com/mcp?…')
})

it('cuts a long reason, so one stack trace does not fill the panel', () => {
  recordWorkerMountFailure('plugin', '@acme/memory', 'refused', `Could not mount: ${'x'.repeat(400)}`)
  const reason = workerMountFailures()[0]!.reason
  expect(reason.length).toBe(300)
  expect(reason.endsWith('…')).toBe(true)
})

/** A profile whose composition is the given MCP server rows, and an empty home layer so this machine's patch never leaks in. */
function workerProfile(servers: { name: string; row?: string }[] = []): { home: string; dir: string } {
  const home = mkdtempSync(join(tmpdir(), 'dsh-worker-home-'))
  const dir = mkdtempSync(join(tmpdir(), 'dsh-worker-profile-'))
  const rows = servers.map(({ name, row }) => row ?? `    - id: ${name}
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: ${name}
        transport: stdio
        command: node
`).join('')
  writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n${rows || '    - id: unrelated\n      name: something-else\n'}`)
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_PROFILE_DIR', dir)
  return { home, dir }
}

/** Install a plugin into a profile, as the profile's own package manager would, and return the name settings use. */
function modulePlugin(profileDir: string, name = 'dsh-fake-plugin'): string {
  const dir = join(profileDir, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: './index.mjs' }))
  writeFileSync(join(dir, 'index.mjs'), 'export default function plugin() { return undefined }\n')
  return name
}

interface AgentOptions {
  /** Tools the worker's scope resolves after activation, by the names the model sees. */
  tools?: string[]
  /** Whether the composition has a tool registry at all. */
  toolsService?: boolean
  /** What the mounted server's activation does: resolve (with or without tools) or reject. */
  activation?: () => Promise<void>
  /** Whether registering a prompt section throws, as an upstream prompt-order rename would make it. */
  sectionsThrow?: boolean
}

/** An agent context that records what was mounted into it and what prompt sections it was given. */
function recordingAgent(options: AgentOptions = {}) {
  const plugins: { plugin: unknown; config?: unknown }[] = []
  const sections: { name: string; text: string }[] = []
  const systemPrompt = { getSectionOrder: () => 640,
    section: (definition: { name: string; text: string }) => {
      if (options.sectionsThrow) throw new TypeError('prompt section order must be a finite number')
      sections.push(definition)
      return () => {}
    } }
  const tools = { getAll: () => (options.tools ?? []).map(name => ({ name })) }
  const activation = options.activation ?? (async () => {})
  const ctx = {
    systemPrompt,
    // `inject` itself returns a thenable whose settlement follows the callback, and it calls back after a microtask: the
    // delayed callback is what makes a throwing registration a rejection of that thenable rather than of a promise that
    // was never associated with it.
    inject: async (_deps: string[], callback: (inner: { systemPrompt: typeof systemPrompt }) => void) => {
      await Promise.resolve()
      callback({ systemPrompt })
      return undefined
    },
    get: (name: string) => name === 'systemPrompt' ? systemPrompt
      : name === 'tools' && options.toolsService !== false ? tools : undefined,
    plugin: (plugin: unknown, config?: unknown) => {
      plugins.push({ plugin, config })
      return { await: activation, dispose: async () => {} }
    },
  } as unknown as Context
  return { ctx, plugins, sections }
}

/** Let the background activation watches settle, as they do after the listener that started them returns. */
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

/** Run the plugin's `agent/created` hook against one agent, as Cordis does when a Session starts. */
async function start(selection: WorkerMcpSelection, agent: { ctx: Context }) {
  const created: ((payload: { agent: { ctx: Context } }) => unknown)[] = []
  const warn = vi.fn()
  const info = vi.fn()
  applyWorkerMcp({ superagentWorkerMcp: selection, logger: { warn, info },
    on: (_event: string, listener: (payload: { agent: { ctx: Context } }) => unknown) => { created.push(listener); return () => {} },
  } as unknown as Context)
  for (const listener of created) await listener({ agent })
  await flush()
  return { warn, info }
}

const selection = (enabled: string[], plugins: string[]): WorkerMcpSelection => ({ enabled: () => enabled, plugins: () => plugins })

it('mounts the plugins and servers the settings name, and forgets an earlier failure once one mounts', async () => {
  const { dir } = workerProfile([{ name: 'dbx' }])
  const agent = recordingAgent({ tools: ['mcp__dbx__query', 'bash'] })
  const plugin = modulePlugin(dir)
  // An earlier attempt failed; the panel must stop reporting a mount that now works.
  recordWorkerMountFailure('plugin', plugin, 'not-installed', 'Cannot find package')
  recordWorkerMountFailure('mcp', 'dbx', 'not-configured', 'the profile no longer configures dbx')
  await start(selection(['dbx'], [plugin]), agent)
  expect(agent.plugins).toHaveLength(2)
  expect(agent.plugins[0]!.plugin).toBeTypeOf('function')
  expect(agent.plugins[1]!.config).toMatchObject({ serverName: 'dbx', transport: 'stdio' })
  expect(workerMountFailures()).toEqual([])
})

it('resolves the profile through the one function that knows its sources, never through the variable here', () => {
  // A Host started by the watchdog exports only DSH_HOME, and a `link:` install runs this module from a checkout that no
  // profile contains. Both cases make a direct read of the variable wrong, so the decision stays in resolveInstalledProfile.
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'executor', 'worker-mcp.ts'), 'utf8')
  // Pinned to the call that does the resolving: keeping the import while reading the variable again would still pass a
  // plain `toContain`.
  expect(source).toMatch(/const profile = resolveInstalledProfile\(\)/)
  expect(source).toMatch(/profileMcpServers\(\s*profile\.dir\s*\)/)
  expect(source).not.toContain('process.env.DSH_PROFILE_DIR')
})

/** A checkout standing in for this repository: a manifest naming the package, and the `lib` a module runs from. */
function fakeCheckout(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-checkout-'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@chenkai114/dsh-superagent-dingtalk', version: '0.0.42' }))
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'lib', 'worker-mcp.js'), '')
  return root
}

/** A DSH home with one profile per name, before anything is installed into them. */
function fakeHome(profiles: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
  for (const name of profiles) mkdirSync(join(home, 'profiles', name), { recursive: true })
  return home
}

/** Install a profile's entry for this package: a link to `target`, or a copy named by its manifest version. */
function installInto(profileDir: string, target: string | 'copy', version = '0.0.42'): void {
  const holder = join(profileDir, 'node_modules', '@chenkai114', 'dsh-superagent-dingtalk')
  mkdirSync(dirname(holder), { recursive: true })
  if (target !== 'copy') return void symlinkSync(target, holder, 'dir')
  mkdirSync(holder, { recursive: true })
  writeFileSync(join(holder, 'package.json'), JSON.stringify({ name: '@chenkai114/dsh-superagent-dingtalk', version }))
}

it('finds the profile that installs this package by link, which is the only evidence a link: install leaves', () => {
  // The module runs from its checkout, so neither the variable nor the module's own path names a profile. The profile that
  // links the checkout is what its plugins must resolve from, so this is the answer that replaces guessing.
  const checkout = fakeCheckout()
  const home = fakeHome(['web'])
  const profileDir = join(home, 'profiles', 'web')
  installInto(profileDir, checkout)
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  expect(profilesInstalling(home, checkout)).toMatchObject([{ dir: profileDir, by: 'path' }])
  vi.stubEnv('DSH_PROFILE_DIR', '')
  const resolution = resolveInstalledProfile(join(checkout, 'lib', 'worker-mcp.js'), home)
  expect(resolution.dir).toBe(profileDir)
  expect(resolution.why).toContain('link')
})

it('recognises an installed copy by its manifest version, so a real install needs no other judgement', () => {
  const checkout = fakeCheckout()
  const home = fakeHome(['web'])
  const profileDir = join(home, 'profiles', 'web')
  installInto(profileDir, 'copy')
  expect(profilesInstalling(home, checkout)).toMatchObject([{ dir: profileDir, by: 'version' }])
  // Another version is a different package generation, not this module's profile.
  const other = fakeHome(['web'])
  installInto(join(other, 'profiles', 'web'), 'copy', '9.9.9')
  expect(profilesInstalling(other, checkout)).toEqual([])
})

it('picks the profile whose composition was written last when two of them install this package', () => {
  // Two profiles can link the same checkout; the one a person last composed is the one they mean.
  const checkout = fakeCheckout()
  const home = fakeHome(['older', 'newer'])
  for (const name of ['older', 'newer']) {
    installInto(join(home, 'profiles', name), checkout)
    writeFileSync(join(home, 'profiles', name, 'cordis.yml'), '[]\n')
  }
  utimesSync(join(home, 'profiles', 'older', 'cordis.yml'), new Date(1_000_000), new Date(1_000_000))
  utimesSync(join(home, 'profiles', 'newer', 'cordis.yml'), new Date(2_000_000), new Date(2_000_000))
  expect(profilesInstalling(home, checkout).map(match => basename(match.dir)).sort()).toEqual(['newer', 'older'])
  vi.stubEnv('DSH_PROFILE_DIR', '')
  const resolution = resolveInstalledProfile(join(checkout, 'lib', 'worker-mcp.js'), home)
  expect(resolution.dir).toBe(join(home, 'profiles', 'newer'))
  // The choice is written down, with what it was chosen over, so the log answers "why this profile".
  expect(resolution.why).toContain(join(home, 'profiles', 'older'))
  expect(resolution.why).toContain('2 profiles')
})

it('names no profile, and says which package it could not place, when none of them installs it', () => {
  const checkout = fakeCheckout()
  const home = fakeHome(['web'])
  expect(profilesInstalling(home, checkout)).toEqual([])
  vi.stubEnv('DSH_PROFILE_DIR', '')
  const resolution = resolveInstalledProfile(join(checkout, 'lib', 'worker-mcp.js'), home)
  expect(resolution.dir).toBeUndefined()
  // The reason names the package and where it looked, which is what a person can act on.
  expect(resolution.problem).toContain('@chenkai114/dsh-superagent-dingtalk')
  expect(resolution.problem).toContain(join(home, 'profiles'))
})

it('imports a plugin from the profile that installs it, not from where this package runs', async () => {
  // A `link:` install runs this package from its checkout, whose own `node_modules` holds none of the profile's plugins.
  // The control below is that same import resolved from here: it finds nothing, which is the failure being fixed.
  const { dir } = workerProfile()
  const name = modulePlugin(dir, 'dsh-plugin-only-in-the-profile')
  await expect(import(name)).rejects.toThrow()
  const agent = recordingAgent()
  await start(selection([], [name]), agent)
  expect(agent.plugins).toHaveLength(1)
  expect(agent.plugins[0]!.plugin).toBeTypeOf('function')
  expect(workerMountFailures()).toEqual([])
})

it('reports a plugin this profile does not install, naming the package, and still mounts the others', async () => {
  const { dir } = workerProfile()
  const agent = recordingAgent()
  const installed = modulePlugin(dir)
  const { warn } = await start(selection([], ['@acme/not-installed-here', installed]), agent)
  expect(agent.plugins).toHaveLength(1)
  // A mounted plugin is not a mounted server: the resource section still describes tools this worker does not have.
  expect(agent.sections.map(section => section.name)).toContain('mcp-resource-servers')
  expect(workerMountFailures()).toMatchObject([{ kind: 'plugin', name: '@acme/not-installed-here', code: 'not-installed', attempts: 1 }])
  // The reason a person reads carries the name, so it is not a stack trace without a subject.
  expect(workerMountFailures()[0]!.reason).toContain('@acme/not-installed-here')
  expect(warn).toHaveBeenCalledOnce()
})

it('says which profile it could not find when this module runs outside every profile', async () => {
  // No profile to resolve from is not a missing plugin: the row has to name the package whose profile is missing, because
  // that is what a person fixes, and a module-resolution error would send them looking in the wrong place.
  vi.stubEnv('DSH_PROFILE_DIR', '')
  vi.stubEnv('DSH_HOME', fakeHome([]))
  const agent = recordingAgent()
  await start(selection(['dbx'], ['@acme/nothing']), agent)
  expect(agent.plugins).toEqual([])
  expect(workerMountFailures().find(failure => failure.kind === 'plugin')).toMatchObject({ name: '@acme/nothing', code: 'profile-unknown' })
  expect(workerMountFailures().find(failure => failure.kind === 'plugin')!.reason)
    .toContain('@chenkai114/dsh-superagent-dingtalk')
  // The servers come from that same profile, so they fail with the same sentence instead of quoting a parse of nothing.
  expect(workerMountFailures().find(failure => failure.kind === 'mcp')).toMatchObject({ name: 'dbx', code: 'profile-unreadable' })
})

it('reports a server the profile no longer configures, and one whose row the client refuses', async () => {
  // A row with no command passes the profile scan and is refused by the client's own schema, which is the other failure path.
  workerProfile([{ name: 'broken', row: `    - id: broken
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: broken
        transport: stdio
` }])
  const agent = recordingAgent()
  await start(selection(['gone', 'broken'], []), agent)
  expect(agent.plugins).toEqual([])
  expect(workerMountFailures().map(({ name, code }) => ({ name, code }))).toEqual([
    { name: 'gone', code: 'not-configured' },
    { name: 'broken', code: 'refused' },
  ])
})

it('reports the composition file it cannot parse rather than silently mounting nothing', async () => {
  const { dir } = workerProfile()
  writeFileSync(join(dir, 'cordis.patch.yml'), 'name: [unclosed\n')
  const agent = recordingAgent()
  await start(selection(['dbx'], []), agent)
  expect(workerMountFailures()).toMatchObject([{ kind: 'mcp', name: 'dbx', code: 'profile-unreadable' }])
})

it('reports a command that is not on this machine, which used to fail inside the client with no trace', async () => {
  workerProfile([{ name: 'gone-binary', row: `    - id: gone-binary
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: gone-binary
        transport: stdio
        command: /nonexistent/bin/dbx-mcp
` }])
  const agent = recordingAgent()
  await start(selection(['gone-binary'], []), agent)
  expect(agent.plugins).toEqual([])
  expect(workerMountFailures()).toMatchObject([{ kind: 'mcp', name: 'gone-binary', code: 'command-missing' }])
})

it('reports a server that mounted but never registered a tool, and one whose activation was refused', async () => {
  // The client reports a connection it never made through its status, not an exception: the missing tool is the signal.
  workerProfile([{ name: 'silent' }, { name: 'rejected' }])
  const quiet = recordingAgent({ tools: [] })
  await start(selection(['silent'], []), quiet)
  expect(workerMountFailures()).toMatchObject([{ kind: 'mcp', name: 'silent', code: 'unavailable' }])
  resetWorkerMountFailures()
  const refusing = recordingAgent({ activation: async () => { throw new Error('transport closed') } })
  await start(selection(['rejected'], []), refusing)
  expect(workerMountFailures()).toMatchObject([{ kind: 'mcp', name: 'rejected', code: 'refused', reason: 'Error: transport closed' }])
})

it('says nothing about tools when the composition has no tool registry, which is not a failed connection', async () => {
  workerProfile([{ name: 'dbx' }])
  const agent = recordingAgent({ toolsService: false })
  await start(selection(['dbx'], []), agent)
  expect(workerMountFailures()).toEqual([])
})

it('rejects instead of hanging when a prompt section cannot be registered', async () => {
  // `agent/created` is a serial dispatch: a promise that never settles would hold the Session forever, with no error, no
  // record and no log. A missing prompt-order constant has to surface as this rejection.
  workerProfile()
  const agent = recordingAgent({ sectionsThrow: true })
  await expect(start(selection([], []), agent)).rejects.toThrow('order must be a finite number')
})

it('keeps the prompt honest: a mounted server keeps its own section, and the resource section only goes when nothing mounted',
  async () => {
    workerProfile([{ name: 'dbx' }, { name: 'rea' }])
    // Mounted dbx: its own sections are this worker's truth, the unread servers' are not, and the resource tools exist here.
    const withServer = recordingAgent({ tools: ['mcp__dbx__query'] })
    await start(selection(['dbx'], []), withServer)
    expect(withServer.sections.map(section => section.name)).toEqual(['mcp:rea', 'mcp:rea:tools'])
    // Nothing mounted, which is the default Executor: every inherited section describes a capability it lacks.
    const empty = recordingAgent()
    resetWorkerMountFailures()
    await start(selection([], []), empty)
    expect(empty.sections.map(section => section.name)).toEqual(['mcp-resource-servers', 'mcp:dbx', 'mcp:dbx:tools',
      'mcp:rea', 'mcp:rea:tools'])
  })

/** Compose the plugin into one Session's scope as its preset does, and announce that Session's agent. */
async function announce(root: Context, ctx: Context, key: unknown, chosen: WorkerMcpSelection): Promise<void> {
  // The plugin injects the agent registry; a test composition provides a stand-in so the fiber activates.
  root.reflect.provide('agents', {})
  root.reflect.provide('superagentWorkerMcp', chosen)
  await ctx.plugin({ name: workerMcpName, inject: workerMcpInject, apply: applyWorkerMcp })
  const agent = { ctx, id: 'agent', session: {} } as never
  await root.serial(scopeTarget(agent, key as never), 'agent/created', { agent, source: 'startup' })
  await flush()
}

it('shadows the inherited text in the worker scope alone, so the main Session keeps its MCP prompt', async () => {
  workerProfile([{ name: 'rea' }])
  const root = new Context()
  // SystemPrompt injects the Session projection registry; these tests assemble without a Session, so registering is all it needs.
  root.reflect.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) } as never)
  await root.plugin(SystemPrompt)
  const order = root.systemPrompt.getSectionOrder('MCP_SERVERS')
  root.systemPrompt.section({ name: 'mcp-resource-servers', order, text: '## MCP resource servers\n\nUse list_mcp_resources.' })
  root.systemPrompt.section({ name: 'mcp:rea', order, text: '### MCP server: rea\n\nUse the REA tools.' })
  const key = {}
  const scope = createScope(root, key)
  try {
    await announce(root, scope.ctx, key, selection([], []))
    expect(renderPrompt(await root.systemPrompt.assemble({ scope: key }))).not.toContain('MCP resource servers')
    expect(renderPrompt(await root.systemPrompt.assemble({ scope: key }))).not.toContain('MCP server: rea')
    // Another Session has the tools, so it keeps the text.
    expect(renderPrompt(await root.systemPrompt.assemble())).toContain('MCP resource servers')
  } finally { await scope.dispose(); await root.fiber.dispose() }
})

it('handles only the agent its dispatch names, never a sibling Session', async () => {
  // The listener is composed inside the worker's preset, so its events must be routed by scope: an unscoped listener would
  // shadow the main Session's prompt and mount a second set of servers into it.
  workerProfile()
  const root = new Context()
  // SystemPrompt injects the Session projection registry; these tests assemble without a Session, so registering is all it needs.
  root.reflect.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) } as never)
  await root.plugin(SystemPrompt)
  const order = root.systemPrompt.getSectionOrder('MCP_SERVERS')
  root.systemPrompt.section({ name: 'mcp-resource-servers', order, text: '## MCP resource servers' })
  const mainKey = {}
  const workerKey = {}
  const mainScope = createScope(root, mainKey)
  const workerScope = createScope(root, workerKey)
  try {
    await announce(root, workerScope.ctx, workerKey, selection([], []))
    // A sibling generation's Session, announced the same way, must keep its text.
    const mainAgent = { ctx: mainScope.ctx, id: 'main', session: {} } as never
    await root.serial(scopeTarget(mainAgent, mainKey), 'agent/created', { agent: mainAgent, source: 'startup' })
    expect(renderPrompt(await root.systemPrompt.assemble({ scope: workerKey }))).not.toContain('MCP resource servers')
    expect(renderPrompt(await root.systemPrompt.assemble({ scope: mainKey }))).toContain('MCP resource servers')
  } finally {
    await workerScope.dispose(); await mainScope.dispose(); await root.fiber.dispose()
  }
})

it('keeps a credential out of a recorded reason without cutting the JSON that names the field', () => {
  // A connection error quotes the address it used, and an mcp-client row carries its key in the query string.
  expect(redactMountReason('connect failed for https://mimir.example.com/mcp?key=abc&x=1'))
    .toBe('connect failed for https://mimir.example.com/mcp?…')
  // User information is a credential too.
  expect(redactMountReason('spawn failed for https://alice:hunter2@host/mcp'))
    .toBe('spawn failed for https://…@host/mcp')
  // A JSON snippet keeps its closing quote and brace, so the message still says which field failed.
  expect(redactMountReason('{"url":"https://h/mcp?key=abc"} is invalid')).toBe('{"url":"https://h/mcp?…"} is invalid')
  expect(redactMountReason('headers: {Authorization: Bearer abc.def}')).toBe('headers: {Authorization: Bearer …}')
  expect(redactMountReason('command dbx-cli --api-key sk-live-1 failed')).toBe('command dbx-cli --api-key … failed')
  expect(redactMountReason('env API_KEY=sk-live-2 is unset')).toBe('env API_KEY=… is unset')
  // The JSON forms put a quote between the name and the separator, and a header name may carry a prefix.
  expect(redactMountReason('{"token":"sk-live-4"}')).toBe('{"token":"…"}')
  expect(redactMountReason('{"X-Api-Key": "sk-live-5"}')).toBe('{"X-Api-Key": "…"}')
  // A gateway that puts its key in the path is the usual shape for a streamable-http row.
  expect(redactMountReason('GET https://mcp-gw.example.com/server/5271ad46982c202dd6d9a7e3eccca0dce?key=abc'))
    .toBe('GET https://mcp-gw.example.com/server/…?…')
  // A value that only looks like a word is not a credential: a validation message keeps its words.
  expect(redactMountReason('headers.token: expected string')).toBe('headers.token: expected string')
})

it('logs the same redacted reason it records, so the log cannot leak what the panel hides', async () => {
  workerProfile([{ name: 'remote' }])
  const agent = recordingAgent({ activation: async () => { throw new Error('connect failed for https://h/mcp?key=live-key') } })
  const { warn } = await start(selection(['remote'], []), agent)
  const logged = warn.mock.calls.map(call => call.join(' ')).join('\n')
  expect(logged).toContain('https://h/mcp?…')
  expect(logged).not.toContain('live-key')
})
