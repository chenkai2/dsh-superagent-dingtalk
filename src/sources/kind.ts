/** SourceKind plugin contract: configuration schema, UI form fields, policy integration, channel adapter, and thread context reader. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { z } from 'zod'
import type { OutboundMessage, ScopeResult, Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import type { Commands } from '../infra/commands.ts'
import type { SourceContext, SourceHost } from './host.ts'

export interface Localized { zh: string; en: string }
/**
 * One person or bot as a Source reported them: every ID it named them by, which is how two forms of one person are
 * recognised, the name it showed, and the department the platform names, with its place in the organization behind it.
 */
export interface KnownPerson { source: string; name: string; ids: string[]; dept?: string; deptPath?: string }
/** Which form a member's ID is in; a list says so beside the name instead of leaving two same-named people alike. */
export type PersonIdForm = 'openDingTalkId' | 'staffId' | 'sealed' | 'id'
/** One further fact beside a candidate that tells two same-named people apart; `hint` says more without taking room. */
export interface PersonFact { kind: 'staffId' | 'dept'; value: string; hint?: string }
/**
 * One line of a Policy list's candidates instead of an ID a person has to copy: `id` is the form worth saving (the one
 * a later message is most likely to match), `shown` writes it short enough to read, and `facts` carries what separates
 * two people of one name.
 */
export interface PersonCandidate {
  id: string
  name: string
  source: string
  form: PersonIdForm
  shown: string
  facts: PersonFact[]
}
/**
 * A rows column of Source IDs that the Source can offer by name: `source` names the kind the candidates come from,
 * `label` is the prompt of the candidate list, and `only` keeps the list to the people or the bots a Policy treats
 * differently. The value stays free text, because a person may still know an ID the platform's directory does not
 * answer.
 */
export interface PeoplePick { source: string; label: Localized; only?: 'person' | 'bot' }
/**
 * `auto` marks a rows column whose value comes from the person the first column names, such as a display name: the
 * panel writes it read-only once a candidate is chosen, and leaves it editable, with this prompt, while nothing is
 * resolved. `advanced` folds a rarely changed field (such as a polling tunable) behind the card's Advanced section.
 */
interface FieldBase { key: string; label: Localized; hint?: Localized; advanced?: true }
/**
 * Configuration field specification; `rows` edits a list of records keyed by its first column, `choose` picks from
 * resolved source labels, and `fact` displays a read-only value from `facts`.
 */
export type FieldSpec =
  | FieldBase & { type: 'switch' }
  | FieldBase & { type: 'select'; options: { value: string; label: Localized }[] }
  | FieldBase & { type: 'number'; min: number; max: number }
  | FieldBase & { type: 'text'; pattern?: string; readonly?: boolean; choose?: Localized }
  | FieldBase & { type: 'fact'; settings?: 'deployment' }
  | FieldBase & { type: 'rows'; columns: ({ key: string; label: Localized; type: 'text'; pattern?: string; optional?: boolean; choose?: Localized; refresh?: Localized; empty?: Localized; people?: PeoplePick; auto?: Localized } | { key: string; label: Localized; type: 'select'; options: { value: string; label: Localized }[] })[] }

export interface VariableSpec { key: string; description: Localized }
export interface EnvironmentInput<C> { deployment: Deployment; config: C; trigger?: Trigger }
export interface AdmissionRowView { id: string; label: Localized | string; note: Localized; cells: { listedUnaddressed: boolean; unlistedAddressed: boolean; unlistedUnaddressed: boolean } }
/** Policy extension for a source kind, defining allowed senders, admission table rows, and optional external roster sync. */
export interface SourcePolicyPart<P extends Record<string, unknown>> {
  /** Validates the Source's part of the Policy, including `allowed` (senders who may originate work). */
  schema: z.ZodType<P>
  /** Form fields of the policy part; the first is `allowed`. */
  fields: FieldSpec[]
  /** Describes what the Source marks as addressed to the agent, which an allowed sender's explicit request requires. */
  explicit: Localized
  /** Fallback display labels for unlisted human or bot senders when raw sender IDs are not human-readable. */
  unnamed?: { person: Localized; bot: Localized }
  /** Receiving scopes of the Policy's admission table under `config` (matching `scope().row`); kinds without `rows` use the table's defaults. */
  rows?(config: Record<string, unknown>): AdmissionRowView[]
  /** Optional external roster sync (such as chat members); `ready` reports whether `part` names a target to refresh from. */
  sync?: { label: Localized; ready(part: P): boolean; run(host: SourceHost, part: P, signal: AbortSignal): Promise<P> }
}
/** UI link for a channel address; `triggerId` names the Trigger whose own deep link is preferred when available. */
export interface ChannelLink { url: string; label: Localized; triggerId?: string }
/** Deployment links a Channel may use; `dingtalk` maps a conversation id to a web address when the deployment knows one. */
export type ChannelLinks = Partial<Pick<Deployment, 'repository' | 'feishu'>> & { dingtalk?: Record<string, string> }
/** Which identity signed a message that went out: the configured bot, or the operator's own account. */
export type DeliverySender = 'bot' | 'operator'
/**
 * A refusal no retry can fix, kept on the receipt so the panel and the log can name the cause instead of counting
 * attempts forever. `reason` is the actionable sentence a person reads, in both languages; `detail` says the same in
 * English for the log and API readers.
 */
export interface SendFailure {
  /** Stable cause the panel switches on: a robot the conversation does not contain (or a wrong RobotCode), any other permanent refusal, or a refused operator fallback. */
  code: 'robotMissing' | 'permanent' | 'operatorFailed'
  reason: Localized
  detail: string
  /** The trace ID of the failed bot call, which DingTalk support asks for. */
  traceId?: string
  /** DingTalk's business error code of the failed bot call, such as `1001`. */
  errorCode?: string
  /** What the operator-identity fallback reported when it was tried and also failed. */
  fallback?: { detail: string; traceId?: string; errorCode?: string }
}
/** What became of one outbound message: who sent it, that the target can never receive it, or why sending ended. */
export type SendOutcome =
  | { status: 'sent'; by: DeliverySender }
  | { status: 'gone' }
  | { status: 'failed'; failure: SendFailure }
/** Outbound messaging adapter for a source kind's threads. */
export interface SourceChannel<C> {
  /** Whether a reply may still go to `address`; without it, every address may receive replies. */
  allowed?(address: Record<string, string>, config: C): boolean
  /**
   * Sends a message idempotently by ID; answers `sent` with the identity that signed it, `gone` when the target
   * conversation no longer accepts replies, or `failed` when a permanent refusal ended delivery and a retry cannot help.
   * @throws when delivery failed but may succeed on a later retry.
   */
  send(host: Pick<SourceContext, 'commands' | 'config'>, message: OutboundMessage): Promise<SendOutcome>
  /** Returns the URL and label for `address`; `url` is empty when `links` lack the required deployment info. */
  link(address: Record<string, string>, links: ChannelLinks): ChannelLink
}
/** Normalized message returned by thread context readers; `bot` marks a non-human sender whose message can never authorize work on its own (at most an inferred candidate). */
export interface ContextMessage {
  id: string; from: string; at: string; text: string
  bot?: true; deleted?: true; reply_to?: string; url?: string; path?: string; line?: number
}
export type ContextPartName = 'thread' | 'root' | 'parent'
export interface ContextPart { messages: ContextMessage[]; next?: string | undefined; body: Record<string, unknown>; status?: string }
/** Bounded thread context reader used by assessments to inspect messages and images around a trigger. */
export interface ThreadContext<C> {
  /** The ID of the Trigger's own message among the messages of its Thread. */
  messageId(trigger: Trigger): string
  /** Reads a page of thread messages (`thread`, first page when `cursor` is omitted), the topic root (`root`), or the replied-to message (`parent`). */
  read(commands: Commands, trigger: Trigger, part: ContextPartName, cursor: string | undefined, config: C): Promise<ContextPart>
  /** Extracts image keys from message text that `image` can read; omitted for kinds without image support. */
  images?(text: string): string[]
  /** Reads one image of a message in the Trigger's Thread as an attachment for `agent`. */
  image?(agent: Agent, commands: Commands, trigger: Trigger, message: { id: string; text: string }, key: string, stateDir: string,
    signal: AbortSignal): Promise<unknown>
}
export interface TriggerContext {
  readonly messageId: string
  read(commands: Commands, part: ContextPartName, cursor?: string): Promise<ContextPart>
  images(text: string): string[]
  /** @throws for a kind without image support. */
  image(agent: Agent, commands: Commands, message: { id: string; text: string }, key: string, stateDir: string,
    signal: AbortSignal): Promise<unknown>
}
/** One line of a settings-page probe: what was checked, whether it holds, and what was observed. */
export interface SourceCheckItem {
  key: string
  ok: boolean
  /** Observation in the operator's words, e.g. a version number or the reason a check failed. */
  detail: string
}
/** Result of probing a kind's surroundings from the settings page, in the order a person should read it. */
export interface SourceCheck {
  ok: boolean
  items: SourceCheckItem[]
}

/** Pluggable source kind descriptor registered with SourceRegistry. */
export interface SourceKind<C extends Record<string, unknown> = Record<string, unknown>> {
  /** Stable ID; a default instance with the same ID exists when none is stored. */
  kind: string
  title: Localized
  description: Localized
  /** Read-only status facts derived from `deployment` (undefined while waiting for setup), keyed by field key. */
  facts?(deployment: Deployment | undefined): Record<string, Localized | string>
  /** Validates stored and submitted configuration and fills defaults. */
  schema: z.ZodType<C>
  fields: FieldSpec[]
  /** Health entry names owned by this kind under `health[...]`; no other kind or core loop may report them. */
  health: string[]
  /** Listening rule for a trigger (or recorded Mandate basis) of this kind; kinds without `scope` listen to everything they produce and observe none of it. */
  scope?(input: { meta: Record<string, unknown> }, config: C): ScopeResult
  /** Outbound reply adapter; kinds without `channel` produce no replies or channel checks. */
  channel?: SourceChannel<C>
  /** Bounded context reader for assessments; assessments of a kind without `threadContext` read none. */
  threadContext?: ThreadContext<C>
  /** Maps a search query to candidate Thread keys (such as `github:12`) and Trigger search terms (such as a Feishu `om_` ID). */
  find?(query: string): { threads: string[]; terms: string[] }
  /** Returns the ID of the Trigger whose message this Trigger replies to, when derivable without a network read. */
  repliesTo?(trigger: Trigger): string | undefined
  /** Policy section for kinds whose senders have their own identity. */
  policy?: SourcePolicyPart<Record<string, unknown> & { allowed: { id: string; name?: string }[] }>
  /** Probes the tooling this kind needs (a CLI, credentials) so the settings page can report it on demand. */
  check?(host: Pick<SourceContext, 'commands' | 'config'>): Promise<SourceCheck>
  /**
   * Candidates for this kind's Policy list IDs that only the platform can name: `search` looks a person or bot up by
   * name, which the panel adds to the IDs the recent Triggers already carry. A kind without it offers those alone.
   */
  people?: {
    /**
     * The people this Source recorded before any of their messages became a Trigger, such as a bot seen posting in a
     * group the read starts at its newest message.
     * @param host The Source host, whose `context` gives this kind's stored state.
     * @returns Those people, each naming this kind.
     */
    known?(host: SourceHost): KnownPerson[]
    /**
     * Searches the platform's directory.
     * @param host The Source host, whose `context` gives this kind's commands and configuration.
     * @param query What the operator typed.
     * @param signal Stops the search, which the panel bounds to a few seconds.
     * @returns The people the directory names, `source` being this kind's ID.
     */
    search?(host: SourceHost, query: string, signal: AbortSignal): Promise<KnownPerson[]>
    /**
     * Reads what only the platform can say about people the exchange already named, such as their department, asking
     * it of the whole list rather than of one person at a time.
     * @param host The Source host, whose `context` gives this kind's commands and configuration.
     * @param people The people a list is about to show, in its order.
     * @param signal Stops the reads with the list's own deadline; a kind that cannot answer returns them unchanged.
     * @returns The same people in the same order, each with whatever it could add.
     */
    enrich?(host: SourceHost, people: readonly KnownPerson[], signal: AbortSignal): Promise<KnownPerson[]>
    /**
     * Names one person for a list, and chooses the form a save writes: the one a later message is most likely to match.
     * @param person Every ID the Source reported for them, merged, with the name and department it showed.
     * @returns The candidate line, whose `id` is what a Policy entry then holds.
     */
    describe(person: KnownPerson): PersonCandidate
  }
  /** Rereads display names for row keys (such as chat names), stores the resolved names in `KV.sources.labels(kind)`, and returns them. */
  refreshLabels?(host: SourceHost, signal?: AbortSignal): Promise<Record<string, string>>
  /** Variables the kind registers with the execution environment and how their values are computed. */
  environment?: { variables: readonly VariableSpec[]; values(input: EnvironmentInput<C>): Record<string, string> }
}

export interface SourceInstance<C extends Record<string, unknown> = Record<string, unknown>> { id: string; kind: string; enabled: boolean; config: C }
