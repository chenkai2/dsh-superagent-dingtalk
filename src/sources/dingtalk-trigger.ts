/** Normalizes DingTalk messages from the Stream callback and the dws history read into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'

export const SOURCE = 'dingtalk'
/** Conversation kinds DingTalk reports: `1` is a one-to-one conversation, `2` a group. */
const DIRECT = '1'
/** Constructs a DingTalk reply channel address; `messageId` is the message a reply quotes, when one is known. */
export const dingtalkChannel = (conversationId: string, messageId?: string, extra: Record<string, string> = {}): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${conversationId}`, address: { conversationId, ...messageId ? { messageId } : {}, ...extra } })
/** One conversation is one Thread: a group's messages and a direct conversation's messages each reply in place. */
export const dingtalkThreadId = (conversationId: string): string => `${SOURCE}:${conversationId}`
/**
 * Where a conversation's replies go, when it is not the conversation itself: a group that only takes tickets answers in the
 * group its configuration names. The `name` is the source group's own, shown in the body because the destination never read
 * the request and must still be able to place it.
 */
export interface DingtalkReplyTarget { conversationId: string; name?: string }
/** Deterministic Trigger ID for a DingTalk message, so every read path for it produces the same ID and the Engine deduplicates. */
export const dingtalkTriggerId = (messageId: string): string => key(SOURCE, messageId)

/**
 * Parses a DingTalk timestamp into ISO-8601. The Stream callback sends epoch milliseconds, while `dws chat message list`
 * prints Shanghai wall-clock time without an offset; an unqualified value is read as UTC+08:00.
 * @param value Epoch milliseconds, or `YYYY-MM-DD HH:mm:ss`.
 * @returns The instant as an ISO-8601 string.
 * @throws when the value is neither form.
 */
export function dingtalkTime(value: string | number): string {
  if (typeof value === 'number' || /^\d{11,}$/.test(String(value))) return new Date(Number(value)).toISOString()
  const text = String(value).trim().replace(' ', 'T')
  const time = Date.parse(/[+-]\d{2}:?\d{2}$|Z$/.test(text) ? text : `${text}+08:00`)
  if (!Number.isFinite(time)) throw new Error(`Unreadable DingTalk message time: ${String(value)}`)
  return new Date(time).toISOString()
}

/** A message read by `dws chat message list`; `sendType` distinguishes a person from a robot. */
export const DwsMessageSchema = z.looseObject({
  messageId: z.string(),
  openConversationId: z.string().nullish(),
  conversationId: z.string().nullish(),
  createTime: z.string(),
  sender: z.string().default(''),
  senderId: z.string().default(''),
  senderOpenDingTalkId: z.string().nullish(),
  sendType: z.string().default('user'),
  /**
   * Set to `DWS` (and to other tool names later) on a message an AI tool sent through the operator's own account. Such a
   * message is a person's account speaking, not a person: it must never become a request, or the agent would answer itself.
   */
  messageAiSendFlag: z.string().nullish(),
  text: z.string().default(''),
})
export type DwsMessage = z.infer<typeof DwsMessageSchema>

/**
 * A message as the Stream callback delivers it. A message that addresses the robot arrives as `richText`, whose text is a
 * JSON `content` string, not as `text`; a plain text message carries `text.content` instead.
 */
export const StreamMessageSchema = z.looseObject({
  msgId: z.string(),
  conversationId: z.string(),
  conversationType: z.string().default('2'),
  conversationTitle: z.string().optional(),
  chatbotUserId: z.string().optional(),
  robotCode: z.string().optional(),
  senderId: z.string().default(''),
  senderNick: z.string().default(''),
  senderStaffId: z.string().optional(),
  createAt: z.number(),
  msgtype: z.string().default('text'),
  text: z.looseObject({ content: z.string().default('') }).optional(),
  /** The rich-text body of a message that addresses the robot; the platform sends it as an object, not JSON text. */
  content: z.union([z.string(), z.looseObject({ richText: z.array(z.looseObject({ text: z.string().optional() })).optional() })]).optional(),
  /** Whether the robot is among the addressed members; the platform sets it for every group message it delivers. */
  isInAtList: z.boolean().optional(),
  sessionWebhook: z.string().optional(),
  sessionWebhookExpiredTime: z.number().optional(),
  atUsers: z.array(z.looseObject({ dingtalkId: z.string().optional(), staffId: z.string().optional() })).default([]),
})
export type StreamMessage = z.infer<typeof StreamMessageSchema>

/**
 * Flattens a Stream message body to plain text. A rich-text body is a JSON `content` whose `richText` array carries text
 * runs in order, so a mention and the request that follows it read as one sentence.
 * @param message The message as the Stream callback delivered it.
 * @returns The text, or an empty string when the body carries none this Source can read.
 */
export function streamText(message: StreamMessage): string {
  const content = message.content
  if (content !== undefined) {
    const body = typeof content === 'string' ? parseRichText(content) : content
    const runs = body?.richText
    if (Array.isArray(runs)) return runs.map(run => typeof run?.text === 'string' ? run.text : '').join('')
  }
  return message.text?.content ?? ''
}

/** Reads a rich-text body the platform sent as a JSON string; anything else reads as no runs. */
function parseRichText(value: string): { richText?: { text?: string }[] } | undefined {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed !== null && typeof parsed === 'object' ? parsed as { richText?: { text?: string }[] } : undefined
  } catch { return undefined /* A body that is not JSON falls through to `text`. */ }
}

/**
 * Whether `text` addresses one of the configured names, which is one way a message dispatches work.
 * The platform reports a structured mention only for the robot itself, so this text match is what carries a person's own
 * name in a group with no addressable robot.
 * @param text The message body.
 * @param names The names to look for.
 * @returns True when the text names one of them with an `@`.
 */
export function addressedTo(text: string, names: readonly string[]): boolean {
  return names.some(name => name.length > 0 && text.includes(`@${name}`))
}

/** What a normalized message carries into a Trigger, independent of which transport read it. */
export interface DingtalkMessageInput {
  messageId: string
  conversationId: string
  /** Milliseconds since the epoch, or a Shanghai wall-clock string. */
  at: string | number
  text: string
  senderId: string
  /** Other IDs the same person has on the platform, such as a staff ID the other transport reports. */
  senderAliases?: string[]
  senderName?: string
  /** `true` for a person; the history read reports robots as `robot`. */
  human: boolean
  direct: boolean
  /**
   * Whether the message addresses the agent. The history read decides it from the configured names in the text, because it
   * carries no structural mention; Stream adds those names to the platform's own `isInAtList`.
   */
  mentioned: boolean
  /** Present on a message the Stream callback delivered; a reply can go there without any sending permission. */
  sessionWebhook?: string | undefined
  sessionWebhookExpiredTime?: number | undefined
  robotCode?: string | undefined
  /** The conversation's display name, when the transport reports one. */
  conversationTitle?: string | undefined
  /** Set when a Thread's message is quoted, so a reply can quote it too. */
  quoteMessageId?: string | undefined
  /** Where this conversation's replies go, when a `replyConversationId` names another group. */
  replyTo?: DingtalkReplyTarget | undefined
  /**
   * The Thread this message belongs to, when it answers a ticket another group opened rather than starting work where it was
   * written. Absent means the conversation's own Thread. It moves only the attribution: the Channel still answers in the
   * conversation the message arrived in.
   */
  thread?: string | undefined
}

/**
 * The Channel a message answers on: the group's configured reply target when it has one, and the group itself otherwise.
 * The Thread stays the source conversation's either way, so a reply target is never a Thread this Source reads, and the
 * address keeps the source conversation beside the destination for the body and for troubleshooting.
 * @param input The message as either transport normalized it.
 * @returns The Channel, whose `thread` names the conversation the request was written in.
 */
function replyChannel(input: DingtalkMessageInput): ChannelRef {
  const target = input.replyTo
  if (!target) return dingtalkChannel(input.conversationId, input.messageId)
  return { source: SOURCE, thread: dingtalkThreadId(input.conversationId), address: {
    conversationId: target.conversationId,
    ...input.messageId ? { messageId: input.messageId } : {},
    replyFrom: input.conversationId,
    ...target.name ? { replyFromName: target.name } : {},
  } }
}

/**
 * Builds a Trigger for a normalized DingTalk message.
 * @param input The message as either transport normalized it.
 * @returns The Trigger, or `undefined` when the text is empty and the message can carry no request.
 */
export function dingtalkTrigger(input: DingtalkMessageInput): Trigger | undefined {
  const text = input.text
  if (!text.trim()) return undefined
  const thread = input.thread ?? dingtalkThreadId(input.conversationId)
  return {
    id: dingtalkTriggerId(input.messageId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: input.senderId },
    human: input.human,
    ...(input.direct ? { addressed: 'direct' as const } : input.mentioned ? { addressed: 'mention' as const } : {}),
    at: dingtalkTime(input.at),
    text,
    channel: replyChannel(input),
    meta: {
      conversationId: input.conversationId,
      messageId: input.messageId,
      senderName: input.senderName ?? '',
      actorIds: [input.senderId, ...input.senderAliases ?? []].filter((id, index, all) => id && all.indexOf(id) === index),
      sendType: input.human ? 'user' : 'robot',
      direct: input.direct,
      mentioned: input.mentioned,
      ...input.sessionWebhook ? { sessionWebhook: input.sessionWebhook } : {},
      ...input.sessionWebhookExpiredTime ? { sessionWebhookExpiredTime: input.sessionWebhookExpiredTime } : {},
      ...input.robotCode ? { robotCode: input.robotCode } : {},
      ...input.conversationTitle ? { conversationTitle: input.conversationTitle } : {},
      ...input.quoteMessageId ? { quoteMessageId: input.quoteMessageId } : {},
    },
  }
}
