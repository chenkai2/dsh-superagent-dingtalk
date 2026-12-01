/** Receives DingTalk robot messages over the official Stream long connection. */
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import { addressedTo, StreamMessageSchema, streamText, type DingtalkMessageInput, type StreamMessage } from './dingtalk-trigger.ts'
import type { Health } from './host.ts'

/** The credentials, identity and dispatch markers of the application robot that receives messages. */
export interface StreamConfig {
  clientId: string
  clientSecret: string
  /** The robot that posts; defaults to `clientId`, which is what an application robot uses. */
  robotCode?: string
  /**
   * Names whose `@name` in the text count as dispatching work, the same list the history read uses. The platform reports a
   * structured mention only for the robot itself, so this is what makes addressing a person count.
   */
  mentionNames: readonly string[]
}

/**
 * Turns one Stream callback message into the domain message the Source receives.
 * @param message The message as the Stream callback delivered it.
 * @param mentionNames The dispatch names whose `@name` in the text count as addressing the agent.
 * @param robotCode The robot this connection receives for.
 * @returns The normalized message, or `undefined` for a message the robot itself sent.
 */
export function streamInput(message: StreamMessage, mentionNames: readonly string[], robotCode: string): DingtalkMessageInput | undefined {
  // A message the robot itself sent must never become a request: it would echo the agent's own words back as work.
  if (message.chatbotUserId && message.senderId === message.chatbotUserId) return undefined
  const direct = message.conversationType === '1'
  // One text carries both the request and its addressing, so a name match and the words that hold it cannot drift apart.
  const text = streamText(message)
  return {
    messageId: message.msgId,
    conversationId: message.conversationId,
    at: message.createAt,
    text,
    senderId: message.senderId,
    senderAliases: [message.senderStaffId, message.senderId].filter((id): id is string => !!id),
    senderName: message.senderNick,
    // TODO: the callback carries no sender type, and `senderStaffId` is absent for some people, so this marks every
    // sender a person. A robot's addressed message here therefore takes the addressed-accept path (docs/007); the
    // history read reports robots as `robot` and docs/008 asks Sources to set `human: false` for them.
    human: true,
    direct,
    // The platform states a robot mention in `isInAtList`; a configured name counts the same way, so addressing the person
    // the robot works for dispatches work exactly as addressing the robot itself does.
    mentioned: !direct && ((message.isInAtList ?? true) || addressedTo(text, mentionNames)),
    robotCode: message.robotCode ?? robotCode,
    conversationTitle: message.conversationTitle,
  }
}

/** What the Stream client reports upward: one normalized message per callback, and its own health. */
export interface StreamHandlers {
  /**
   * Receives a message that addresses the agent: one the platform delivered because it named the robot, or one whose text
   * names a configured dispatch name.
   */
  message(input: DingtalkMessageInput, robotCode: string): Promise<void>
  /** Reports the connection state, so a refused connection shows on the overview instead of failing silently. */
  report(state: Health['state'], detail: string): void
}

/**
 * Holds one Stream connection and turns its callbacks into domain messages.
 * A connection the platform refuses means the application robot is not published or its receiving mode is not Stream;
 * the failure is reported once, because a person must change it in the DingTalk developer console.
 */
export class DingtalkStream {
  private client: DWClient | undefined
  private stopped = false
  constructor(private readonly config: StreamConfig, private readonly handlers: StreamHandlers) {}
  /** The robot code this connection receives for. */
  get robotCode(): string { return this.config.robotCode ?? this.config.clientId }

  /**
   * Opens the connection and registers the robot message topic.
   * @throws when the credentials are rejected, so the Source reports the failure instead of waiting silently.
   */
  async start(): Promise<void> {
    const client = new DWClient({ clientId: this.config.clientId, clientSecret: this.config.clientSecret, keepAlive: true })
    this.client = client
    client.registerCallbackListener(TOPIC_ROBOT, (frame) => {
      this.handleRobot(frame.data)
      return { status: 'SUCCESS' } as const
    })
    client.on('connect', () => this.handlers.report('ready', `Stream connected as ${this.robotCode}`))
    client.on('disconnect', () => { if (!this.stopped) this.handlers.report('starting', 'Stream disconnected; reconnecting') })
    client.on('error', (error: Error) => this.handlers.report('error', `Stream failed: ${error?.message ?? 'unknown error'}`))
    await client.connect()
  }

  /** Closes the connection; a later `start` opens a new one. */
  stop(): void {
    this.stopped = true
    try { this.client?.disconnect() }
    catch { /* The SDK throws when the socket is already gone; nothing is left to release. */ }
    this.client = undefined
  }

  private handleRobot(data: string): void {
    let parsed: ReturnType<typeof StreamMessageSchema.safeParse>
    try { parsed = StreamMessageSchema.safeParse(JSON.parse(data)) }
    catch { return /* A frame this Source cannot read carries no request; it is acknowledged regardless. */ }
    if (!parsed.success) return
    const input = streamInput(parsed.data, this.config.mentionNames, this.robotCode)
    if (!input) return
    void this.handlers.message(input, input.robotCode ?? this.robotCode)
      .catch((error: unknown) => this.handlers.report('error', `Stream message handling failed: ${String(error)}`))
  }
}