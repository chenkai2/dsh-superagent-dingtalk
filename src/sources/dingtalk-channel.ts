/** DingTalk outbound channel: replies in the conversation a message came from, signed by a bot or, when the bot cannot post, the operator. */
import { createHmac } from 'node:crypto'
import type { OutboundMessage } from '../core/index.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks, Localized, SendFailure, SendOutcome } from './kind.ts'
import { DwsError, sendDwsBot, sendDwsOperator, type DwsFailure } from './dingtalk-dws.ts'
import { dwsOf, streamOf, type DingtalkConfig } from './dingtalk-config.ts'
import { SOURCE } from './dingtalk-trigger.ts'

/** One custom group robot: the webhook token, and the signing secret when the robot requires a signature. */
export interface WebhookBot {
  name: string
  conversationId: string
  token: string
  secret?: string
}
/** A group robot as the channel reads it. */
export type ChannelBot = WebhookBot
/** DingTalk rejects a markdown body beyond about 5,000 bytes; the renderer keeps each message well inside that. */
const MAX_TEXT = 3_800

/**
 * How a message names a conversation whose display name the deployment never recorded: the last path part of the ID, and
 * for an opaque single part its tail. A reader needs to tell two groups apart, not to read an internal ID whole.
 * @param conversationId The conversation's `openConversationId`.
 * @returns A short label for it.
 */
function shortId(conversationId: string): string {
  const part = conversationId.slice(conversationId.lastIndexOf('/') + 1)
  return part.length > 16 ? part.slice(-8) : part || conversationId
}

/**
 * The line that tells a reply target which conversation asked, so someone reading it can place the request. It is empty
 * unless the reply went to another conversation: a group that answers its own requests needs no reminder.
 * @param address The Channel address the message goes to.
 * @returns The origin line and its blank line, or an empty string.
 */
function originLine(address: Record<string, string>): string {
  const from = address.replyFrom
  if (!from || from === address.conversationId) return ''
  return `来自群 ${address.replyFromName || shortId(from)}\n\n`
}

/** The heading and body one message renders as: the heading names the purpose, so a reader knows what to do. */
function render(message: OutboundMessage, answeredHere: boolean): { title: string; text: string } {
  const body = message.text.trim()
  const cut = body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT)}\n\n…（内容过长已截断，完整内容见面板）` : body
  const origin = originLine(message.channel.address)
  switch (message.purpose) {
    // A question sent to another group can be answered there only when that group is listened to and its answer reaches
    // this Ticket; otherwise the destination is a sending target and a reply would reach nobody, so it names where to answer.
    case 'attention':
      return { title: '需要你决定', text: `### 🙋 需要你决定\n\n${origin}${cut}\n\n---\n\n${origin && !answeredHere
        ? '要回复请回到来源群，在那里回复这条工单；这里只接收通知，不读消息。'
        : '直接回复这条消息告诉我你的决定，例如回复序号或补充要求。'}` }
    case 'result':
      return { title: '工单结果', text: `### ✅ 工单结果\n\n${origin}${cut}` }
    case 'answer':
      return { title: '回答', text: `### 💬 回答\n\n${origin}${cut}` }
    default:
      return { title: '已收到', text: `### 👀 已收到\n\n${origin}${cut}` }
  }
}

/** The signature a robot that requires one needs, as DingTalk documents it: HMAC-SHA256 over `<timestamp>\n<secret>`. */
function signed(bot: WebhookBot, timestamp: number): string {
  if (!bot.secret) return `timestamp=${timestamp}`
  const digest = createHmac('sha256', bot.secret).update(`${timestamp}\n${bot.secret}`).digest('base64')
  return `timestamp=${timestamp}&sign=${encodeURIComponent(digest)}`
}

/** Posts a markdown message through a custom group robot, which needs no application credentials. */
async function sendWebhook(bot: WebhookBot, title: string, text: string): Promise<void> {
  const timestamp = Date.now()
  const response = await fetch(`https://oapi.dingtalk.com/robot/send?access_token=${encodeURIComponent(bot.token)}&${signed(bot, timestamp)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
  })
  const body = await response.json().catch(() => ({})) as { errcode?: number; errmsg?: string }
  if (body.errcode !== 0) {
    // 300001 is an invalid token and 310000 a signature mismatch: both are configuration, so the message can never arrive.
    const gone = body.errcode === 300001 || body.errcode === 310000
    const error = new Error(`DingTalk robot ${bot.name || bot.conversationId} refused the message: ${body.errmsg ?? 'unknown error'} (${body.errcode ?? response.status})`)
    if (gone) throw Object.assign(error, { gone: true })
    throw error
  }
}

/** The server reference a person pastes into a support ticket: the business code and the trace, in each language's punctuation. */
function reference(failure: DwsFailure, language: 'zh' | 'en'): string {
  return [failure.errorCode ? `errorCode ${failure.errorCode}` : '', failure.traceId ? `trace_id: ${failure.traceId}` : '']
    .filter(Boolean).join(language === 'zh' ? '，' : ', ')
}
/** The actionable sentence for a bot send a retry cannot fix: what is wrong, and what to change. */
function botSentence(failure: DwsFailure): Localized {
  const zhRef = reference(failure, 'zh'), enRef = reference(failure, 'en')
  if (failure.robotMissing) return {
    zh: `机器人不在这个群，或应用的 RobotCode 不正确：请把机器人加进该群，并核对应用信息里的 RobotCode${zhRef ? `（${zhRef}）` : ''}`,
    en: `The robot is not in this chat, or the app's RobotCode is wrong: add the robot to the chat and check the RobotCode in the app settings${enRef ? ` (${enRef})` : ''}`,
  }
  const said = failure.errorMessage ?? failure.reason ?? 'unknown error'
  return {
    zh: `钉钉拒绝了这条消息，重试不会成功：${said}${zhRef ? `（${zhRef}）` : ''}`,
    en: `DingTalk refused this message and a retry cannot help: ${said}${enRef ? ` (${enRef})` : ''}`,
  }
}
/** What a permanent bot failure leaves on the receipt, with the operator fallback's own error when that was tried too. */
function sendFailure(bot: DwsFailure, fallback?: unknown): SendFailure {
  const reason = botSentence(bot)
  const base: SendFailure = { code: bot.robotMissing ? 'robotMissing' : 'permanent', reason, detail: reason.en,
    ...bot.traceId ? { traceId: bot.traceId } : {}, ...bot.errorCode ? { errorCode: bot.errorCode } : {} }
  if (fallback === undefined) return base
  const failure = fallback instanceof DwsError ? fallback.failure : undefined
  const said = failure?.errorMessage ?? (fallback instanceof Error ? fallback.message : String(fallback))
  const zhRef = failure ? reference(failure, 'zh') : '', enRef = failure ? reference(failure, 'en') : ''
  const zh = `${reason.zh}；改用你本人身份发送也失败了：${said}${zhRef ? `（${zhRef}）` : ''}`
  const en = `${reason.en} Sending as you failed too: ${said}${enRef ? ` (${enRef})` : ''}`
  return { ...base, code: 'operatorFailed', reason: { zh, en }, detail: en,
    fallback: { detail: said, ...failure?.traceId ? { traceId: failure.traceId } : {}, ...failure?.errorCode ? { errorCode: failure.errorCode } : {} } }
}
/**
 * Sends one message through the bot that covers its conversation, and, when that robot permanently cannot post, once
 * more as the operator if the Source allows it. The body never names the identity: only the receipt and the log do.
 * @param host The Source context.
 * @param message The queued message.
 * @returns The identity that sent it, that the conversation can never receive it, or why a permanent refusal ended it.
 */
export async function sendDingtalk(host: Pick<SourceContext, 'commands' | 'config'>, message: OutboundMessage): Promise<SendOutcome> {
  const config = host.config<DingtalkConfig>(SOURCE)
  const conversationId = message.channel.address.conversationId
  if (!conversationId) throw new Error('Missing DingTalk reply target')
  // A reply group that is listened to carries the answer back to this Ticket, so it is asked to answer in place.
  const answeredHere = config?.groups.some(group => group.conversationId === conversationId) ?? false
  const { title, text } = render(message, answeredHere)
  // 1. The one-time address the Stream callback carried replies in place with no sending permission.
  const webhook = message.channel.address.sessionWebhook
  const expiresAt = Number(message.channel.address.sessionWebhookExpiresAt ?? 0)
  if (webhook && (!expiresAt || expiresAt > Date.now())) {
    const response = await fetch(webhook, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
    })
    if (response.ok) return { status: 'sent', by: 'bot' }
    // An expired or rejected address falls through to a configured sender instead of dropping the message.
  }
  // 2. A group robot configured for this conversation needs no application credentials.
  // A robot with no group of its own posts into every conversation that has none of its own.
  const bot = config?.bots.find(item => item.conversationId === conversationId) ?? config?.bots.find(item => !item.conversationId)
  if (bot) {
    try { await sendWebhook(bot, title, text) }
    catch (error) {
      if ((error as { gone?: boolean }).gone) return { status: 'gone' }
      throw error
    }
    return { status: 'sent', by: 'bot' }
  }
  // 3. The application robot through dws, which keeps the message signed by a bot.
  const dws = config ? dwsOf(config) : undefined
  // A robot code stands on its own, so a deployment that only reads through dws can still post as the robot.
  const robotCode = config ? config.streamRobotCode || config.streamClientId : undefined
  if (dws?.enabled && robotCode) {
    try {
      await sendDwsBot(host.commands, dws.cli, robotCode, conversationId, title, text)
      return { status: 'sent', by: 'bot' }
    } catch (error) {
      // Only a refusal no retry can fix is answered this way once; a timeout or a 5xx keeps the Outbox's retries.
      if (!(error instanceof DwsError) || error.failure.retryable) throw error
      if (config?.replyFallback === 'never') return { status: 'failed', failure: sendFailure(error.failure) }
      try {
        await sendDwsOperator(host.commands, dws.cli, conversationId, title, text)
        return { status: 'sent', by: 'operator' }
      } catch (fallback) { return { status: 'failed', failure: sendFailure(error.failure, fallback) } }
    }
  }
  throw new Error(`No DingTalk sender covers conversation ${conversationId}: set a group robot for it, or enable dws with an application robot code`)
}

/**
 * Names the conversation a message went to. DingTalk has no stable web address for a conversation, so the link is empty
 * unless the deployment knows one.
 * @param address The channel address.
 * @param links Deployment links.
 * @returns The label the panel shows.
 */
export function dingtalkLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const name = address.conversationName ?? address.conversationId ?? ''
  return { url: links.dingtalk?.[address.conversationId ?? ''] ?? '', label: { zh: `钉钉群 ${name}`, en: `DingTalk chat ${name}` } }
}
