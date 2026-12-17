/** DingTalk Source configuration: which conversations are listened to, and which transports read and write them. */
import { z } from 'zod'

/** One conversation the Source listens to; `all` also reads messages that do not address the robot. */
export const DingtalkGroupSchema = z.object({
  conversationId: z.string().trim().min(1),
  name: z.string().trim().max(60).optional(),
  listen: z.enum(['mentions', 'all']).default('mentions'),
  /**
   * What an addressed message does here. `new` treats it as a request of its own, so the assessment decides whether it opens
   * a ticket or belongs to one already running; `thread` lets the ticket that follows this conversation take it directly,
   * which suits a group where one discussion is one piece of work.
   */
  dispatch: z.enum(['new', 'thread']).default('new'),
  /**
   * Where this group's replies go: an `openConversationId` of another conversation, for a group that only takes tickets.
   * Empty answers in the group itself. The group still receives, deduplicates and owns the Thread; only the destination of
   * a reply changes, and the reply target is never read.
   */
  replyConversationId: z.string().trim().default(''),
}).strict()
export type DingtalkGroup = z.infer<typeof DingtalkGroupSchema>

/** A custom group robot: it posts to its own conversation and needs no application credentials. */
export const DingtalkBotSchema = z.object({
  /** Display name and the `@` handle the history read looks for; empty means the group's own name. */
  name: z.string().trim().max(40).default(''),
  /** Empty means this robot posts into every conversation that has no robot of its own. */
  conversationId: z.string().trim().default(''),
  token: z.string().trim().min(1),
  secret: z.string().trim().min(1).optional(),
}).strict()
export type DingtalkBot = z.infer<typeof DingtalkBotSchema>

/**
 * The Source configuration. Fields are flat because the Settings form edits top-level keys only; the accessors below
 * group them for the code that uses them.
 */
export const DingtalkConfigSchema = z.object({
  groups: z.array(DingtalkGroupSchema)
    .refine(groups => new Set(groups.map(group => group.conversationId)).size === groups.length, 'Duplicate conversation IDs')
    .default([]),
  bots: z.array(DingtalkBotSchema)
    .refine(bots => new Set(bots.map(bot => bot.conversationId).filter(Boolean)).size === bots.map(bot => bot.conversationId).filter(Boolean).length,
      'Duplicate conversation IDs')
    // Names are optional: two robots without one are not duplicates, and only a filled name can collide with another.
    .refine(bots => new Set(bots.map(bot => bot.name).filter(Boolean)).size === bots.map(bot => bot.name).filter(Boolean).length,
      'Duplicate robot names')
    .default([]),
  /** The application robot whose Stream connection receives messages addressed to it. */
  streamClientId: z.string().trim().default(''),
  streamClientSecret: z.string().trim().default(''),
  /** The robot that posts through the OpenAPI; an application robot uses its AppKey. */
  streamRobotCode: z.string().trim().default(''),
  /** The operator's `dws` CLI, which reads a conversation as the operator. */
  dwsEnabled: z.boolean().default(true),
  dwsCli: z.string().trim().min(1).default('dws'),
  /**
   * Who signs a reply whose bot cannot post: the operator's own `dws` identity, or nobody (the message ends failed).
   * DingTalk offers no way to add a bot to a group for it, so a group without the robot would otherwise never hear back.
   */
  replyFallback: z.enum(['operator', 'never']).default('operator'),
  dwsPollSeconds: z.number().int().min(10).max(3600).default(60),
  dwsPageSize: z.number().int().min(1).max(100).default(50),
  /** Robot display names whose `@name` in a message counts as addressing the agent; only a history read needs them. */
  mentionNames: z.array(z.object({ name: z.string().trim().min(1).max(40) }).strict())
    .refine(entries => new Set(entries.map(entry => entry.name)).size === entries.length, 'Duplicate robot names')
    .default([]),
  otherChats: z.boolean().default(false),
  directMessages: z.boolean().default(true),
  readPageSize: z.number().int().min(1).max(50).default(20),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
}).strict()
export type DingtalkConfig = z.infer<typeof DingtalkConfigSchema>

/** The Stream robot credentials and dispatch markers, or `undefined` when either credential half is unset. */
export const streamOf = (config: DingtalkConfig): { clientId: string; clientSecret: string;
  robotCode?: string; mentionNames: string[] } | undefined =>
  config.streamClientId && config.streamClientSecret
    ? { clientId: config.streamClientId, clientSecret: config.streamClientSecret,
      ...config.streamRobotCode ? { robotCode: config.streamRobotCode } : {},
      mentionNames: config.mentionNames.map(entry => entry.name) }
    : undefined

/** The `dws` settings the readers, the poll loop and the channel share. */
export const dwsOf = (config: DingtalkConfig): { enabled: boolean; cli: string; pollSeconds: number; pageSize: number } =>
  ({ enabled: config.dwsEnabled, cli: config.dwsCli, pollSeconds: config.dwsPollSeconds, pageSize: config.dwsPageSize })

/**
 * The conversation a group's replies go to, when `replyConversationId` names one.
 * @param config The Source configuration.
 * @param conversationId The conversation a message came from.
 * @returns The reply conversation, or `undefined` when replies answer in the group itself.
 */
export const replyTargetOf = (config: DingtalkConfig, conversationId: string): string | undefined =>
  config.groups.find(group => group.conversationId === conversationId)?.replyConversationId || undefined

/**
 * Whether some group names `conversationId` as the conversation its replies go to. Such a conversation receives replies
 * without being read: it is a destination, not a scope, so it never becomes a message this Source listens to.
 * @param config The Source configuration.
 * @param conversationId The conversation a reply would go to.
 * @returns True when a configured group answers there.
 */
export const isReplyTarget = (config: DingtalkConfig, conversationId: string): boolean =>
  replySourcesOf(config, conversationId).length > 0

/**
 * The groups whose replies go to `conversationId`, in configuration order. One group is the ordinary case; several make the
 * reverse direction ambiguous, because a message arriving there cannot be placed against one group's Thread by configuration
 * alone.
 * @param config The Source configuration.
 * @param conversationId The conversation a message arrived in.
 * @returns The `openConversationId` of each group that answers there.
 */
export const replySourcesOf = (config: DingtalkConfig, conversationId: string): string[] =>
  conversationId === '' ? [] : config.groups.filter(group => group.replyConversationId === conversationId).map(group => group.conversationId)
