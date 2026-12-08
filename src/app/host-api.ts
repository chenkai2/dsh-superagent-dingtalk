/**
 * The DSH host services this plugin calls, adapted in one place.
 *
 * Every accessor below names a service whose type comes from a `@deepseek-ai/dsh-*` package, so a DSH release that renames a
 * service, or changes one of its methods, changes this module and nothing else. {@link modelCatalog} and
 * {@link sessionPreset} carry a version difference: each tries the newer DSH surface first, falls back to the older one, and
 * reports what is missing instead of failing on a method that a release does not have.
 *
 * The plugin's own services (`orchestrator`, `tickets`, `threads`, `report`, `receive`, `state`, `commands` — the
 * `SourceContext` members declared by `sources/host.ts` and `infra/commands.ts`) are not host services and stay out of here.
 *
 * The panel imports this module too, so it must not import a Node-only module.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

/** DSH's agent preset registry, as this plugin uses it. */
export interface AgentPresets {
  /** Selects `preset` for `agent`, which a DSH release refuses once the Session's first turn ran. */
  select(agent: Agent, preset: string): Promise<string>
  /** The preset DSH last selected for a Session; absent where this release records it only in a Session projection. */
  presetForSession?(session: Agent['session']): string | null
}
/** DSH's Session projections, which recorded the selected preset before `agentPresets.presetForSession` existed. */
export interface SessionProjections { stateOf?(session: Agent['session'], key: string): unknown }
/** The host fields the version adapters read, each optional because a release may expose one surface, both, or neither. */
type VersionedHost = Context & {
  modelController?: { catalog(): Promise<ModelCatalog> }
  sessionController?: { modelCatalog?(): Promise<ModelCatalog> }
}

/**
 * The catalog of models a person may pick from.
 * @param context The context carrying DSH's settings or Session controller.
 * @returns The catalog.
 * @throws when this DSH release exposes no model catalog at all.
 */
export async function modelCatalog(context: Context): Promise<ModelCatalog> {
  const source = context as VersionedHost
  if (typeof source.modelController?.catalog === 'function') return source.modelController.catalog()
  if (typeof source.sessionController?.modelCatalog === 'function') return source.sessionController.modelCatalog()
  throw new Error('this DSH release exposes no model catalog (neither modelController.catalog nor sessionController.modelCatalog)')
}

/**
 * The preset DSH last selected for a Session.
 *
 * `agentPresets.presetForSession` answers this on a release that knows it; earlier releases record it as the `agentPreset`
 * Session projection. Neither existing is not an error: the caller falls back to the preset the Session was created with.
 * @param context The context carrying DSH's preset registry or projections.
 * @param session The Session to read the selected preset of.
 * @returns The preset id, `null` when the registry says none, or `undefined` when this release records none.
 */
export function sessionPreset(context: Context, session: Agent['session']): string | null | undefined {
  const presets = agentPresetsOf(context)
  if (typeof presets?.presetForSession === 'function') return presets.presetForSession(session)
  return sessionProjectionsOf(context)?.stateOf?.(session, 'agentPreset') as string | null | undefined
}

/**
 * DSH's agent preset registry.
 * @param context The context that may carry it.
 * @returns The registry, as an optional DSH service.
 */
export const agentPresetsOf = (context: Context): AgentPresets | undefined => context.get('agentPresets') as AgentPresets | undefined

/**
 * DSH's Session projections.
 * @param context The context that may carry them.
 * @returns The projections, as an optional DSH service.
 */
export const sessionProjectionsOf = (context: Context): SessionProjections | undefined => context.get('sessionProjections') as SessionProjections | undefined

/**
 * DSH's agent registry.
 * @param context The context carrying it.
 * @returns The registry.
 */
export function agentsOf(context: Context) { return context.agents }

/**
 * DSH's Session controller: resolving, creating and renaming Sessions.
 * @param context The context carrying it.
 * @returns The controller.
 */
export function sessionControllerOf(context: Context) { return context.sessionController }

/**
 * DSH's Session persistence: flushing, opening for read.
 * @param context The context carrying it.
 * @returns The service.
 */
export function sessionPersistenceOf(context: Context) { return context.sessionPersistence }

/**
 * DSH's tools registry.
 * @param context The context whose scope the registry is read through.
 * @returns The registry.
 */
export function toolsOf(context: Context) { return context.tools }

/**
 * DSH's system prompt: sections on an agent's prompt.
 * @param context The context whose scope the prompt is read through.
 * @returns The service.
 */
export function systemPromptOf(context: Context) { return context.systemPrompt }

/**
 * DSH's LLM routing: resolving a provider and model to the configuration a call uses.
 * @param context The context carrying it.
 * @returns The service.
 */
export function llmOf(context: Context) { return context.llm }

/**
 * DSH's permission presets, which a Session's permissions are set from.
 * @param context The context carrying it.
 * @returns The service.
 */
export function permissionPresetsOf(context: Context) { return context.permissionPresets }

/**
 * DSH's workspace registry, which a new Session's working directory is created through.
 * @param context The context carrying it.
 * @returns The registry.
 */
export function workspaceRegistryOf(context: Context) { return context.workspaceRegistry }

/**
 * DSH's Web server, which the management routes are registered on.
 * @param context The context carrying it.
 * @returns The server.
 */
export function webServerOf(context: Context) { return context.webServer }

/**
 * DSH's logger.
 * @param context The context carrying it.
 * @returns The logger.
 */
export function loggerOf(context: Context) { return context.logger }

/**
 * DSH's locale registry, which the panel's dictionaries are registered on.
 * @param context The context carrying it.
 * @returns The registry.
 */
export function localeOf(context: Context) { return context.locale }

/**
 * DSH's client slot registry, which the panel and its sidebar entry are registered on.
 * @param context The context carrying it.
 * @returns The registry.
 */
export function slotsOf(context: Context) { return context.slots }

/**
 * DSH's client workspace navigation, which the panel opens Sessions through.
 * @param context The context carrying it.
 * @returns The service.
 */
export function uiWorkspaceOf(context: Context) { return context.uiWorkspace }