/**
 * Runtime settings schemas, assessment validation, and policy gate evaluation.
 * Who may originate work is configured per Source in that Source's own identities; the Policy never maps a person across Sources.
 */
import { LIMITS } from './limits.ts'
import { z } from 'zod'
import { ADMISSION_DEFAULTS, type Admission, type AdmissionCell, type AdmissionRow } from './admission.ts'
import { key, type AssessmentOutcome, type Mandate, type Policy, type PolicyEffect, type SourceScope, type Strength, type Thread, type Ticket,
  type Trigger, type ActorRef, type GateResult } from './core/index.ts'
import { sameName } from './infra/text.ts'
import { routinePatternProblem } from './routine-pattern.ts'
import { WORKER_COMMANDS } from './infra/environment.ts'

export const RuleIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const RuleMatchSchema = z.object({ rule_id: RuleIdSchema, reason: z.string().trim().min(1).max(500) }).strict()
export type RuleMatch = z.infer<typeof RuleMatchSchema>
export const RuleAssessmentSchema = RuleMatchSchema.extend({ matched: z.boolean() }).strict()
export type RuleAssessment = z.infer<typeof RuleAssessmentSchema>
export const AdmissionDirectionSchema = z.object({
  implementation_requested: z.boolean(),
  target_basis: z.enum(['specified', 'existing-standard', 'undetermined']),
  requires_design_decision: z.boolean(),
  evidence: z.string().trim().min(1).max(700),
}).strict()
export type AdmissionDirection = z.infer<typeof AdmissionDirectionSchema>
/** Check whether an assessment established implementation intent and a settled target without open design decisions. */
export function directionAllowed(value: unknown): value is AdmissionDirection {
  const result = AdmissionDirectionSchema.safeParse(value)
  return result.success && result.data.implementation_requested && result.data.target_basis !== 'undetermined' && !result.data.requires_design_decision
}
export interface Assessment {
  decision: 'accept' | 'ignore' | 'unavailable'; rule_assessments: RuleAssessment[]; direction: unknown
  title: string; scope: string; reason: string; intent_evidence?: string | null; acknowledgement?: string | null; worktree_name?: string
  /** The project this request named, or a phrase that names one; never a path. */
  project?: string | null
}
/**
 * Validate an assessment against enabled rules and convert it into an engine `AssessmentOutcome`.
 * Acceptance requires a settled direction, at least one matched enabled rule, and `intent_evidence`, and accepts an
 * inferred candidate only in `auto` mode (otherwise recording it as `would_accept`).
 * @throws when `rule_assessments` does not cover every enabled rule exactly once, or an accept omits `intent_evidence`.
 */
export function assessmentOutcome(assessment: Assessment, settings: Pick<Settings, 'policy' | 'eval'>, strength: Strength): AssessmentOutcome {
  const enabled = settings.policy.rules.filter(rule => rule.enabled)
  const judged = assessment.rule_assessments
  const ids = new Set(judged.map(item => item.rule_id))
  if (judged.length !== enabled.length || ids.size !== judged.length || enabled.some(rule => !ids.has(rule.id))) {
    throw new Error('Exactly one assessment for every enabled rule is required; disabled, unknown or missing rule IDs are not allowed')
  }
  const matches = judged.filter(item => item.matched).map(({ rule_id, reason }) => ({ rule_id, reason }))
  const evidence = assessment.intent_evidence ? { intent_evidence: assessment.intent_evidence } : {}
  const audit = { matches, rule_assessments: judged, direction: assessment.direction, ...evidence }
  if (assessment.decision !== 'accept') return { kind: assessment.decision, reason: assessment.reason, audit }
  if (!directionAllowed(assessment.direction)) return { kind: 'ignore', audit, reason: { code: 'directionUnsettled' } }
  if (!matches.length) return { kind: 'ignore', audit, reason: { code: 'noRuleMatched' } }
  if (!assessment.intent_evidence) throw new Error('Acceptance requires intent_evidence')
  const { title, scope, worktree_name: name } = assessment
  if (strength === 'inferred' && settings.eval.mode !== 'auto') {
    const proposal = { title, scope, worktree_name: name }
    return { kind: 'ignore', audit: { ...audit, would_accept: true, proposal }, reason: { code: 'observed', values: { text: assessment.reason } } }
  }
  return { kind: 'accept', title, scope, reason: assessment.reason, ...(assessment.acknowledgement ? { acknowledgement: assessment.acknowledgement } : {}),
    rules: matches.map(match => match.rule_id), audit, ...(name ? { name } : {}),
    ...(assessment.project ? { project: assessment.project } : {}) }
}
/**
 * The built-in rules a new Policy starts with. A saved rule set keeps its own rules through an upgrade, so the rules here
 * are also what the panel offers to add to a set that predates one of them.
 */
export const DEFAULT_RULES: readonly Rule[] = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore. Locating an element or calling it inconsistent, unattractive or hard to understand does not establish a target. Do not invent visual style, information hierarchy, rendering or interaction decisions. No redesign, new interaction or behavior. A known spacing defect does not authorize adjacent undefined restyling; assess only a clearly separable authorized scope. If direction or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question.' },
  { id: 'repository', name: 'Repository management', enabled: true, instruction: 'Explicit requests to manage a repository itself rather than change its code: who is on it and with which permission role, branch and tag protection, webhooks, repository settings, merge-request templates, CI configuration, releases and tags. '
    + '明确要求对某个仓库做这类动作即命中本条，即使不产生任何代码 diff（例如“加下某人的权限”“把他设成 maintainer”“加个 webhook”“发个 tag”）。'
    + 'A read-only question ("how many stars does this repository have") is not a request. A request that needs a maintainer/owner role or a token still matches: attempt it, and name the missing tool and permission when it cannot be done.' },
]
/** An assessment rule; its instruction may also specify PR reviewers and whether to wait for their approval. */
export const RuleSchema = z.object({ id: RuleIdSchema, name: z.string().trim().min(1).max(LIMITS.ruleName), enabled: z.boolean(),
  instruction: z.string().trim().min(1).max(LIMITS.ruleInstruction) }).strict()
export type Rule = z.infer<typeof RuleSchema>
export const RoleModelSchema = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1), reasoningEffort: z.string().trim().min(1).optional() }).strict()
export type RoleModel = z.infer<typeof RoleModelSchema>

export const AllowedSchema = z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()
const Weak = z.enum(['inferred', 'ignore'])
export const AdmissionRowSchema: z.ZodType<AdmissionRow> = z.object({ listedUnaddressed: Weak.optional(), unlistedAddressed: z.enum(['explicit', 'inferred', 'ignore']).optional(), unlistedUnaddressed: Weak.optional() }).strict()
export const AdmissionTableSchema = z.record(z.string(), AdmissionRowSchema)
export const SourcePolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]), admission: AdmissionTableSchema.default({}) }).catchall(z.unknown())
export type SourcePolicy = z.infer<typeof SourcePolicySchema>
export const PolicyConfigSchema = z.object({
  rules: z.array(RuleSchema).refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Duplicate rule IDs')
    // A parsed Policy owns its rules, so editing one never reaches the shared defaults.
    .default(() => DEFAULT_RULES.map(rule => ({ ...rule }))),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourcePolicySchema).default({}),
}).strict()
export const EvalConfigSchema = z.object({
  mode: z.enum(['off', 'observe', 'auto']).default('observe'),
  timeoutSeconds: z.number().int().min(LIMITS.evalTimeoutSeconds.min).max(LIMITS.evalTimeoutSeconds.max).default(120),
  model: RoleModelSchema.nullable().default(null),
}).strict()
const CommandNameSchema = z.string().regex(/^[A-Za-z0-9._-]+$/).refine(name => name !== '.' && name !== '..', 'Not a command name')
  .refine(name => !WORKER_COMMANDS.includes(name), `${WORKER_COMMANDS.join(', ')} cannot be blocked`)
/** Bounds of a routine's command timeout, in seconds. */
export const ROUTINE_TIMEOUT_SECONDS = LIMITS.routineTimeoutSeconds
/** Bounds of how long a routine run waits for a person's confirmation, in hours. */
export const ROUTINE_CONFIRM_HOURS = LIMITS.routineConfirmHours
/** The default number of hours a routine run waits for a person's confirmation. */
export const ROUTINE_CONFIRM_HOURS_DEFAULT = 24
/** The default word that confirms a routine run. */
export const ROUTINE_CONFIRM_KEYWORD = '确认'
/**
 * A regular expression a message is matched against, refused when it does not compile or would backtrack exponentially:
 * a routine is matched on the message path, where a slow expression blocks every Source instead of failing one match.
 */
const RoutinePatternSchema = z.string().trim().min(1)
  .superRefine((value, ctx) => {
    const problem = routinePatternProblem(value)
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })
/** Which messages a routine answers: the conversation, optionally one sender and one pattern within the message. */
export const RoutineMatchSchema = z.object({
  /** `openConversationId` of the conversation, as the Source reports it. */
  group: z.string().trim().min(1).max(200),
  /**
   * One platform ID the message's sender is known by (`actor.id` or one of `meta.actorIds`, such as a staffId or an
   * openDingTalkId); a display name is never matched, because a person can change it. Empty answers anyone.
   */
  sender: z.string().trim().min(1).max(200).optional(),
  /** A regular expression the message text must match; empty answers every message the other fields already select. */
  matches: RoutinePatternSchema.optional(),
}).strict()
/** The command a routine runs when a message matches. */
export const RoutineCommandSchema = z.object({
  /**
   * A command line run through the system shell (`/bin/sh -c`), in the orchestrator's own working directory and with its
   * environment. It is trusted configuration: it runs with this process's permissions, not the Executor's sandbox.
   */
  command: z.string().trim().min(1).max(4000),
  /** `message` feeds the message that matched to the command's stdin; `none` leaves stdin empty. */
  stdin: z.enum(['message', 'none']).default('none'),
  /** How long the command may run before it is stopped. */
  timeoutSeconds: z.number().int().min(ROUTINE_TIMEOUT_SECONDS.min).max(ROUTINE_TIMEOUT_SECONDS.max).default(120),
}).strict()
/** Where a routine's result goes: a conversation ID of the same Source. */
export const RoutineReportSchema = z.object({ to: z.string().trim().min(1).max(200) }).strict()
/** The confirmation a routine's run waits for, and the command that confirmation runs. */
export const RoutineConfirmSchema = z.object({
  /** The word a person writes, alone or before `#N`; also accepted as `<keyword> <routine name> #N`. */
  keyword: z.string().trim().min(1).max(20).default(ROUTINE_CONFIRM_KEYWORD),
  /** A command line, run under the same shell and stdin rule as the routine's own command. */
  command: z.string().trim().min(1).max(4000),
  /** How long the run waits for its confirmation before it expires. */
  ttlHours: z.number().int().min(ROUTINE_CONFIRM_HOURS.min).max(ROUTINE_CONFIRM_HOURS.max).default(ROUTINE_CONFIRM_HOURS_DEFAULT),
}).strict()
/**
 * One automation rule: a message in a conversation matching `when` runs `run.command` and reports into `report.to`,
 * without opening a Ticket. A rule that also states `confirm` waits for a person's word before running its second command.
 */
export const RoutineSchema = z.object({
  /** Stable ID, referenced by the run records and by a confirmation that names the routine. */
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  name: z.string().trim().min(1).max(LIMITS.ruleName),
  /** A disabled rule is kept in the list and never matched. */
  enabled: z.boolean().default(true),
  when: RoutineMatchSchema,
  run: RoutineCommandSchema,
  report: RoutineReportSchema,
  confirm: RoutineConfirmSchema.optional(),
  /**
   * Platform IDs also allowed to confirm this rule's runs, beside the person who started one. The panel does not offer
   * this field: the product's default is that only the initiator confirms, and an override is a configuration decision.
   */
  confirmers: z.array(z.string().trim().min(1).max(200)).optional(),
}).strict()
export type Routine = z.infer<typeof RoutineSchema>
/** Executor settings: worker model, concurrency, the work root the project index scans (empty defaults to `<stateDir>/work`; it no longer places a Ticket), `prepare` command, blocked commands, and the routines this installation runs on matching messages. */
export const ExecutorConfigSchema = z.object({
  model: RoleModelSchema.nullable().default(null),
  maxWorkers: z.number().int().min(LIMITS.maxWorkers.min).max(LIMITS.maxWorkers.max).default(3),
  // Ticket directories live under `<stateDir>/worktrees`; this is the work root the project index scans, never where a Ticket works.
  directory: z.string().trim().refine(path => path === '' || path.startsWith('/'), 'An absolute path for the work root the project index scans, or empty for <stateDir>/work').default(''),
  prepare: z.string().max(LIMITS.prepareCommand).default(''),
  blockedCommands: z.array(CommandNameSchema).default([]),
  /**
   * MCP servers this installation's profile configures that an Executor Session also gets, by `serverName`. Empty leaves
   * the Executor with the tools it has always had; a name here mounts that server's client into each worker.
   */
  workerMcp: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,32}$/)).default([]),
  /**
   * Plugins an Executor Session also gets, by module name (for example a memory plugin or a search provider). Each is
   * mounted into the worker's own context, so whatever it brings — tools, services, background work — belongs to that
   * worker alone, and the plugin decides how its settings and credentials are found.
   */
  workerPlugins: z.array(z.string().regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/)).default([]),
  /**
   * Automation rules this installation runs. They belong to the Executor, not to a Source: a rule names a conversation and
   * runs a command, and belongs to whatever Source can address that conversation. A matching message is taken by its rule
   * before the Policy judges it, so a rule reports without opening a Ticket.
   */
  routines: z.array(RoutineSchema).refine(routines => new Set(routines.map(routine => routine.id)).size === routines.length, 'Duplicate routine IDs')
    .default([]),
}).strict()
export const SourceInstanceSchema = z.object({ enabled: z.boolean().default(true), config: z.record(z.string(), z.unknown()).default({}) }).strict()
export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceInstanceSchema).default({}),
  policy: PolicyConfigSchema.default(() => PolicyConfigSchema.parse({})),
  eval: EvalConfigSchema.default(() => EvalConfigSchema.parse({})),
  executor: ExecutorConfigSchema.default(() => ExecutorConfigSchema.parse({})),
}).strict()
export type Settings = z.infer<typeof SettingsSchema>
/**
 * The built-in rules the saved rule set does not have yet, by id, in their default order.
 * An upgrade never rewrites a saved Policy, so the panel offers these instead of adding them silently.
 * @param settings The settings whose Policy rules are already saved.
 * @returns Copies, so adding one to a draft never changes the shared defaults.
 */
export function unaddedDefaultRules(settings: Pick<Settings, 'policy'>): Rule[] {
  return DEFAULT_RULES.filter(rule => !settings.policy.rules.some(saved => saved.id === rule.id)).map(rule => ({ ...rule }))
}
export type SettingsBlock = 'policy' | 'eval' | 'executor' | `source:${string}`
export type SettingsSave = SettingsBlock | 'pause'
export type SettingsOrigin = 'panel' | 'tool' | 'sync'

export const POLICY_REVISION = 'mandate-v3'
/**
 * Compute a version hash for settings that affect work authorization.
 * Changes to models, concurrency, pause state, or polling intervals do not invalidate existing decisions.
 */
export function policyVersion(settings: Settings): string {
  return key(POLICY_REVISION, JSON.stringify({ rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources }))
}
/** Every id a Trigger's sender is known by, as the Source recorded them in `meta.actorIds`. */
export function actorAliases(meta: Record<string, unknown>): string[] {
  return Array.isArray(meta.actorIds) ? meta.actorIds.filter((id): id is string => typeof id === 'string') : []
}
export function allowedSender(settings: Settings, actor: ActorRef, aliases: readonly string[] = []): z.infer<typeof AllowedSchema> | undefined {
  const ids = [actor.id, ...aliases]
  return settings.policy.sources[actor.source]?.allowed.find(entry => ids.some(id => sameName(entry.id, id)))
}
/**
 * Look up `actor` or one of `aliases` in the Source's `bots` policy list (validated by the Source's kind), whose messages are
 * admitted as inferred candidates at most. A bot row accepts any id without spaces, so an operator may type one the transport
 * reports only among the sender's aliases; `allowedSender` reads people the same way, and a list read by one id alone silently
 * misses those entries.
 */
export function listedBot(settings: Settings, actor: ActorRef, aliases: readonly string[] = []): z.infer<typeof AllowedSchema> | undefined {
  const bots = z.array(AllowedSchema).catch([]).parse(settings.policy.sources[actor.source]?.bots ?? [])
  const ids = [actor.id, ...aliases]
  return bots.find(entry => ids.some(id => sameName(entry.id, id)))
}
export const anyoneAllowed = (settings: Settings): boolean => Object.values(settings.policy.sources).some(part => part.allowed.length > 0)
const senderName = (entry: z.infer<typeof AllowedSchema>): string => entry.name || entry.id

/** Check whether a thread has tickets of its own (excluding context-only subscriptions). */
const participating = (thread: Thread, tickets: Ticket[]): boolean =>
  [...thread.subscriptions, ...tickets.map(ticket => ticket.id)].some(id => !thread.context?.includes(id))
const listened = (sources: SourceScope, source: string, meta: Record<string, unknown>) => sources.scope({ source, meta })

function admissionCell(allowed: boolean, addressed: boolean): AdmissionCell | undefined {
  return allowed ? addressed ? undefined : 'listedUnaddressed' : addressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
}
function admissionOf(settings: Settings, source: string, row: string | undefined, cell: AdmissionCell): Admission {
  return (row === undefined ? undefined : settings.policy.sources[source]?.admission[row]?.[cell]) ?? ADMISSION_DEFAULTS[cell]
}
const STRENGTH: Readonly<Record<Admission, number>> = { ignore: 0, inferred: 1, explicit: 2 }

/** Compute how a settings change from `old` to `now` affects the authorization or matched rules of each open ticket. */
export function policyEffects(tickets: readonly Ticket[], old: Settings, now: Settings, scope: (settings: Settings) => SourceScope):
  Map<string, PolicyEffect> {
  const before = settingsPolicy(old, scope(old)), after = settingsPolicy(now, scope(now))
  const effects = new Map<string, PolicyEffect>()
  for (const ticket of tickets) {
    const rules = (ticket.mandate.basis.rules ?? []).flatMap((id): NonNullable<PolicyEffect['rules']> => {
      const was = old.policy.rules.find(rule => rule.id === id), is = now.policy.rules.find(rule => rule.id === id)
      if (!is?.enabled) return was?.enabled ? [{ id, name: was.name, change: 'disabled' }] : []
      return JSON.stringify(was) === JSON.stringify(is) ? [] : [{ id, name: is.name, change: 'changed', instruction: is.instruction }]
    })
    const effect: PolicyEffect = rules.length ? { rules } : {}
    if (before.revalidate(ticket.mandate) && !after.revalidate(ticket.mandate)) {
      // With the previous accept mode and rules, the Mandate holds unless the sender or receiving scope lost authorization.
      const asBefore = { ...now, eval: old.eval, policy: { ...now.policy, rules: old.policy.rules } }
      if (!settingsPolicy(asBefore, scope(now)).revalidate(ticket.mandate)) {
        Object.assign(effect, { requesterAllowed: false, requester: ticket.mandate.actor })
      } else if (ticket.mandate.strength === 'inferred' && old.eval.mode === 'auto' && now.eval.mode !== 'auto') effect.proactive = false
    }
    if (Object.keys(effect).length) effects.set(ticket.id, effect)
  }
  return effects
}
/** Build the active Policy for gating incoming Triggers and revalidating existing Ticket Mandates. */
export function settingsPolicy(settings: Settings, sources: SourceScope): Policy {
  const version = policyVersion(settings)
  const mode = settings.eval.mode
  /** Gate non-human triggers: only listed bots (as inferred candidates) and senderless system/CI events may pass; other bots are rejected. */
  const machineGate = (trigger: Trigger): GateResult => {
    const bot = trigger.actor.id ? listedBot(settings, trigger.actor, actorAliases(trigger.meta)) : undefined
    if (trigger.actor.id && !bot) return { admissible: false, reason: 'not_human' }
    const scope = listened(sources, trigger.source, trigger.meta)
    if (!scope.listened || !(trigger.addressed || scope.observed)) return { admissible: false, reason: 'not_human' }
    const recorded = { source: trigger.source, scope: trigger.meta, ...scope.row === undefined ? {} : { row: scope.row } }
    const addressed = trigger.addressed ? { addressed: trigger.addressed } : {}
    if (bot) {
      if (mode === 'off') return { admissible: false, reason: 'admission_ignored' }
      const basis = { ...recorded, via: 'bot' as const, sender: senderName(bot), ...addressed, observation: { mode } }
      return { admissible: true, strength: 'inferred', basis }
    }
    const cell = 'unlistedUnaddressed' as const
    if (admissionOf(settings, trigger.source, scope.row, cell) !== 'inferred' || mode === 'off') {
      return { admissible: false, reason: 'admission_ignored' }
    }
    return { admissible: true, strength: 'inferred', basis: { ...recorded, via: 'admission', cell, observation: { mode } } }
  }
  return {
    version, paused: settings.paused, evalTimeoutMs: settings.eval.timeoutSeconds * 1000,
    gate(trigger: Trigger, thread, tickets) {
      if (!trigger.human) return machineGate(trigger)
      const aliases = actorAliases(trigger.meta)
      const allowed = allowedSender(settings, trigger.actor, aliases)
      const scope = listened(sources, trigger.source, trigger.meta)
      const row = scope.listened ? scope.row : undefined
      const recorded = { source: trigger.source, scope: trigger.meta, ...row === undefined ? {} : { row }, ...aliases.length ? { actorIds: aliases } : {}, ...allowed ? { sender: senderName(allowed) } : {} }
      if (allowed && trigger.addressed) return { admissible: true, strength: 'explicit', basis: { ...recorded, via: 'addressed', addressed: trigger.addressed } }
      const cell = admissionCell(!!allowed, !!trigger.addressed)!
      // Unaddressed messages only use the admission table when the Source observes all messages in that scope.
      const receivable = !!trigger.addressed || (scope.listened && scope.observed)
      const admission = receivable ? admissionOf(settings, trigger.source, row, cell) : 'ignore'
      const basis = { ...recorded, via: 'admission' as const, cell, ...trigger.addressed ? { addressed: trigger.addressed } : {} }
      // Check explicit admission cells before thread follow-ups so a thread's tickets never weaken an explicit request to a follow-up.
      if (admission === 'explicit') return { admissible: true, strength: 'explicit', basis }
      // Direct-message threads belong to one sender (no follow-up for others), and inferred follow-ups require an accept mode other than off (when off, the table decides).
      if (!(trigger.addressed === 'direct' && !allowed) && (allowed || mode !== 'off') && participating(thread, tickets)) {
        return { admissible: true, strength: allowed ? 'explicit' : 'inferred', basis: { ...recorded, via: 'followup' } }
      }
      if (admission === 'inferred' && mode !== 'off') return { admissible: true, strength: 'inferred', basis: { ...basis, observation: { mode } } }
      return { admissible: false, reason: !allowed ? 'not_a_member' : receivable && admission === 'ignore' ? 'admission_ignored' : 'no_mention' }
    },
    admitsInferred: rules => mode === 'auto' && rules.length > 0 && rules.every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id)),
    revalidate(mandate: Mandate) {
      // Revalidation rules follow docs/002 (Eval path; Resume revalidates).
      const { basis } = mandate
      const { source } = basis
      const current = source && basis.scope ? listened(sources, source, basis.scope) : undefined
      if (current && !current.listened) return false
      const rulesOn = (rules: string[] | undefined) => (rules ?? []).every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id))
      // Explicit follow-ups remain valid; inferred follow-ups require auto mode and enabled matched rules.
      if (basis.via === 'followup') return mandate.strength === 'explicit' || (mode === 'auto' && rulesOn(basis.rules))
      // A bot's candidate holds only while the bot remains on its Source's bot list and passes the observation checks below.
      if (basis.via === 'bot' && !listedBot(settings, mandate.actor)) return false
      // An admission-table Mandate holds while the sender's current cell still grants at least the original strength.
      if (basis.via === 'admission') {
        const { cell } = basis
        const listed = !!allowedSender(settings, mandate.actor, mandate.basis.actorIds ?? [])
        // A listed sender who addresses the agent is always explicit and uses no table cell.
        if (cell === 'unlistedAddressed' && listed) return true
        // A sender added to the allowed list since acceptance moves to the listed cell, and still undergoes observation checks below.
        const now = cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : cell
        if (now === 'listedUnaddressed' && !listed) return false
        const admission = admissionOf(settings, source ?? '', current?.listened ? current.row : undefined, now)
        if (STRENGTH[admission] < STRENGTH[mandate.strength]) return false
        if (mandate.strength === 'explicit') return true
      } else if (basis.via !== 'bot' && !allowedSender(settings, mandate.actor, basis.actorIds ?? [])) return false
      // Observed/inferred Mandates hold only while auto mode is active and all matched rules remain enabled.
      if ((basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot') && basis.observation) return mode === 'auto' && rulesOn(basis.rules)
      return true
    },
  }
}
