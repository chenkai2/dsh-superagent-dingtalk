/** Reads DingTalk conversations through the official `dws` CLI acting as the operator, and sends as a group bot or the operator. */
import { z } from 'zod'
import { CliError, validItems, type Commands } from '../infra/commands.ts'
import { DwsMessageSchema, type DwsMessage } from './dingtalk-trigger.ts'

/** `dws chat message list` prints the page and its completeness; `messages` is what this Source reads. */
const PageSchema = z.looseObject({ messages: z.array(z.unknown()).default([]), hasMore: z.boolean().default(false) })

/** Formats an instant as the `YYYY-MM-DD HH:mm:ss` in UTC+08:00 that `dws --time` accepts. */
export function dwsTime(instant: string): string {
  const at = new Date(instant)
  if (!Number.isFinite(at.getTime())) throw new Error(`Unreadable cursor time: ${instant}`)
  const shifted = new Date(at.getTime() + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * The message fields this Source reads.
 *
 * `sendType` separates a person from a robot, and `messageAiSendFlag` marks a message an AI tool sent through the operator's
 * own account. The flag only comes back when it is requested, so dropping it here silently disables `ingestible`, and the
 * agent then reads its own replies as new requests.
 */
const FIELDS = 'messageId,createTime,sender,senderId,senderOpenDingTalkId,sendType,text,messageAiSendFlag'

/**
 * One page of a conversation's messages newer than `since`, oldest first.
 * @param commands The deployment's command runner.
 * @param cli The `dws` command name or absolute path.
 * @param conversationId The conversation's `openConversationId`.
 * @param since Exclusive lower bound; the caller advances it to the newest message it ingested.
 * @param limit Messages per page.
 * @returns The readable messages and whether the conversation has more beyond this page.
 */
export async function readDwsPage(commands: Commands, cli: string, conversationId: string, since: string | undefined,
  limit: number, direction: 'newer' | 'older' = 'newer'): Promise<{ messages: DwsMessage[]; hasMore: boolean }> {
  const args = ['chat', 'message', 'list', '--conversation-id', conversationId, '--direction', direction,
    '--limit', String(limit), '--fields', FIELDS, '-f', 'json']
  if (since) args.push('--time', dwsTime(since))
  const page = PageSchema.parse(JSON.parse(await commands.run(cli, args)))
  return { messages: validItems(DwsMessageSchema, page.messages), hasMore: page.hasMore }
}

/** What `dws` said when a send failed: whether a retry can help, and the server's own diagnosis. */
export interface DwsFailure {
  /** False when the server says no retry can succeed; an output that does not say stays retryable. */
  retryable: boolean
  /** The server's failure class, such as `business_error`. */
  reason?: string
  /** The server's trace ID, which its support asks for. */
  traceId?: string
  /** DingTalk's business error code, such as `1001`. */
  errorCode?: string
  /** DingTalk's own explanation, such as the missing robot. */
  errorMessage?: string
  /** The robot is absent from the conversation, or its RobotCode names no robot. */
  robotMissing: boolean
}
/** A `dws` send failure that says whether retrying can help, unlike a timeout or a killed process. */
export class DwsError extends Error {
  constructor(message: string, readonly failure: DwsFailure) { super(message) }
}
/**
 * Reads a failed `dws` command as a send failure. A command that never reached the server (a timeout, a missing
 * binary) keeps its own error, so the Outbox retries it as before.
 */
function dwsError(error: unknown): unknown {
  if (!(error instanceof CliError)) return error
  const { retryable, reason, traceId, errorCode, errorMessage } = error.detail
  const said = `${errorMessage ?? ''} ${error.message}`
  return new DwsError(error.message, {
    retryable: retryable !== false,
    ...reason ? { reason } : {}, ...traceId ? { traceId } : {}, ...errorCode ? { errorCode } : {}, ...errorMessage ? { errorMessage } : {},
    robotMissing: errorCode === '1001' || /robot/i.test(said) && /(不存在|not exist|not found)/i.test(said),
  })
}

/**
 * Sends a message as a group bot through the DingTalk OpenAPI, so the message is signed by the bot rather than the operator.
 * @param commands The deployment's command runner.
 * @param cli The `dws` command name or absolute path.
 * @param robotCode The robot that posts, named on the Settings card.
 * @param conversationId The target conversation.
 * @param title The message title the client shows above the body.
 * @param text The Markdown body.
 * @throws DwsError when the CLI refuses, carrying whether a retry can help and the server's trace.
 */
export async function sendDwsBot(commands: Commands, cli: string, robotCode: string, conversationId: string, title: string,
  text: string): Promise<void> {
  try {
    await commands.run(cli, ['chat', 'message', 'send-by-bot', '--robot-code', robotCode,
      '--conversation-id', conversationId, '--title', title.slice(0, 64), '--text', text])
  } catch (error) { throw dwsError(error) }
}

/**
 * Sends a message as the operator, the identity `dws` is signed in as. A robot that cannot post still leaves this
 * path open, and the message body is unchanged, so a reader sees only the words the agent would have sent.
 * @param commands The deployment's command runner.
 * @param cli The `dws` command name or absolute path.
 * @param conversationId The target conversation.
 * @param title The message title the client shows above the body.
 * @param text The Markdown body.
 * @throws DwsError when the CLI refuses, carrying whether a retry can help and the server's trace.
 */
export async function sendDwsOperator(commands: Commands, cli: string, conversationId: string, title: string,
  text: string): Promise<void> {
  try {
    await commands.run(cli, ['chat', 'message', 'send', '--conversation-id', conversationId,
      '--title', title.slice(0, 64), '--content', text])
  } catch (error) { throw dwsError(error) }
}
