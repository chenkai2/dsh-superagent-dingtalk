/** The DSH host-service accessors, and the rule that no other module names a host service. */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { agentPresetsOf, agentsOf, llmOf, localeOf, loggerOf, modelCatalog, permissionPresetsOf, sessionControllerOf,
  sessionPersistenceOf, sessionPreset, sessionProjectionsOf, slotsOf, systemPromptOf, toolsOf, uiWorkspaceOf, webServerOf,
  workspaceRegistryOf } from '../src/app/host-api.ts'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
/** The services whose `ctx.<name>` access moved into `host-api.ts`; a composition reads each through an accessor. */
const HOST_SERVICES = ['agents', 'sessionController', 'sessionPersistence', 'tools', 'systemPrompt', 'llm', 'permissionPresets',
  'workspaceRegistry', 'webServer', 'logger', 'locale', 'slots', 'uiWorkspace'] as const
const catalog = { default: { provider: 'p', model: 'm1' }, groups: [{ id: 'p', name: 'Provider', models: [{ id: 'm1', name: 'One' }] }], failures: [] }
const session = {} as Agent['session']

/** A context exposing `services` as its fields and through `get`, the two ways this plugin reads a host service. */
const hostContext = (services: Record<string, unknown> = {}): Context =>
  ({ ...services, get: (name: string) => services[name] }) as unknown as Context

it('reads the model catalog from the newer controller when the release has one', async () => {
  const newer = vi.fn(async () => catalog), older = vi.fn(async () => catalog)
  expect(await modelCatalog(hostContext({ modelController: { catalog: newer }, sessionController: { modelCatalog: older } }))).toBe(catalog)
  expect(newer).toHaveBeenCalledOnce()
  expect(older).not.toHaveBeenCalled()
})

it('falls back to the Session controller when only the older catalog reader exists', async () => {
  const older = vi.fn(async () => catalog)
  expect(await modelCatalog(hostContext({ sessionController: { modelCatalog: older } }))).toBe(catalog)
  expect(older).toHaveBeenCalledOnce()
})

it('reaches a service the plugin does not inject by name, never as a property an inject guard refuses', async () => {
  const guarded = {
    get: (name: string) => name === 'modelController' ? { catalog: async () => catalog } : undefined,
    // Cordis refuses a property read of a service the plugin never listed in `inject`, with this message.
    get modelController(): never { throw new Error('cannot get property "modelController" without inject') },
  } as unknown as Context
  expect(await modelCatalog(guarded)).toBe(catalog)
})

it('says which surfaces it looked for when a release has no model catalog', async () => {
  await expect(modelCatalog(hostContext())).rejects.toThrow('modelController.catalog nor sessionController.modelCatalog')
})

it('reads the selected preset from the newer registry when it has one', () => {
  const presetForSession = vi.fn(() => 'dsh-superagent-router'), stateOf = vi.fn(() => 'older-preset')
  const context = hostContext({ agentPresets: { presetForSession }, sessionProjections: { stateOf } })
  expect(sessionPreset(context, session)).toBe('dsh-superagent-router')
  expect(presetForSession).toHaveBeenCalledWith(session)
  expect(stateOf).not.toHaveBeenCalled()
})

it('falls back to the agentPreset projection when the registry cannot name the preset', () => {
  const stateOf = vi.fn(() => 'dsh-superagent-worker')
  expect(sessionPreset(hostContext({ agentPresets: {}, sessionProjections: { stateOf } }), session)).toBe('dsh-superagent-worker')
  expect(stateOf).toHaveBeenCalledWith(session, 'agentPreset')
})

it('keeps a registry that answers null from reaching for the projection', () => {
  const stateOf = vi.fn(() => 'older-preset')
  expect(sessionPreset(hostContext({ agentPresets: { presetForSession: () => null }, sessionProjections: { stateOf } }), session)).toBeNull()
  expect(stateOf).not.toHaveBeenCalled()
})

it('records no selected preset when the release exposes neither surface', () => {
  expect(sessionPreset(hostContext(), session)).toBeUndefined()
})

it('hands each host service through as the instance the context carries', () => {
  const services = Object.fromEntries(HOST_SERVICES.map(name => [name, { service: name }]))
  const context = hostContext(services)
  const accessors = { agents: agentsOf, sessionController: sessionControllerOf, sessionPersistence: sessionPersistenceOf, tools: toolsOf,
    systemPrompt: systemPromptOf, llm: llmOf, permissionPresets: permissionPresetsOf, workspaceRegistry: workspaceRegistryOf,
    webServer: webServerOf, logger: loggerOf, locale: localeOf, slots: slotsOf, uiWorkspace: uiWorkspaceOf }
  for (const [name, accessor] of Object.entries(accessors)) expect(accessor(context)).toBe(services[name])
})

it('reads the preset registry and the projections only when a composition mounts them', () => {
  expect(agentPresetsOf(hostContext())).toBeUndefined()
  expect(sessionProjectionsOf(hostContext())).toBeUndefined()
  const agentPresets = { select: async () => 'ok' }, sessionProjections = { stateOf: () => undefined }
  const context = hostContext({ agentPresets, sessionProjections })
  expect(agentPresetsOf(context)).toBe(agentPresets)
  expect(sessionProjectionsOf(context)).toBe(sessionProjections)
})

it('names no host service outside host-api.ts', () => {
  const offenders = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(path => /\.tsx?$/.test(path) && path !== 'app/host-api.ts')
    .flatMap(path => {
      const text = readFileSync(join(SRC, path), 'utf8')
      return HOST_SERVICES.filter(name => new RegExp(`\\bctx\\.${name}\\b`).test(text)).map(name => `src/${path}: ctx.${name}`)
    })
  expect(offenders).toEqual([])
})