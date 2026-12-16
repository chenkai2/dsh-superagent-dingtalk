/** DingTalk source kind definition and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { dingtalkLink, sendDingtalk } from './dingtalk-channel.ts'
import { checkDingtalk } from './dingtalk-check.ts'
import { refreshGroupNames } from './dingtalk-groups.ts'
import { DingtalkConfigSchema, dwsOf, isReplyTarget, streamOf, type DingtalkConfig } from './dingtalk-config.ts'
import { runDingtalk } from './dingtalk-loops.ts'
import { describePerson, enrichPeople, knownBots, searchContacts } from './dingtalk-people.ts'
import { dingtalkThreadContext } from './dingtalk-read.ts'
import { sourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'

export { addressedTo, SOURCE, dingtalkChannel, dingtalkThreadId, dingtalkTime, dingtalkTrigger, dingtalkTriggerId } from './dingtalk-trigger.ts'
export type { DingtalkMessageInput, StreamMessage } from './dingtalk-trigger.ts'
export { StreamMessageSchema, streamText } from './dingtalk-trigger.ts'
export { DingtalkConfigSchema, dwsOf, streamOf } from './dingtalk-config.ts'
export type { DingtalkConfig, DingtalkGroup } from './dingtalk-config.ts'
export { runDingtalk } from './dingtalk-loops.ts'
export { DingtalkStream } from './dingtalk-stream.ts'

const SOURCE = 'dingtalk'

/**
 * DingTalk Source: reads a conversation through the operator's `dws` CLI, receives messages addressed to an application
 * robot over the Stream long connection, and replies as a bot. A group whose robot cannot post still hears back as the
 * operator when `replyFallback` allows it, and the receipt records which identity spoke.
 */
export const dingtalkKind: SourceKind<DingtalkConfig> = {
  kind: SOURCE,
  title: { zh: '钉钉', en: 'DingTalk' },
  description: {
    zh: '读取配置的群和私聊：用 dws 以你本人身份读取全量消息，用 Stream 机器人接收 @ 它的消息；回复以机器人身份发出，机器人发不出时可改用你本人身份补发一次。',
    en: 'Reads the configured groups and direct messages: dws reads them as the operator, and a Stream robot receives the messages that address it; replies are posted as a bot, with one fallback to your own identity when the bot cannot post.',
  },
  schema: DingtalkConfigSchema,
  fields: [
    { key: 'mentionNames', type: 'rows', label: { zh: '派活标记（@ 哪些名字算派活）', en: 'Dispatch markers (whose @ counts as dispatching work)' },
      hint: { zh: '只有 @ 了这些名字的消息才算“派活”，其余消息当作讨论或对当前工单的追问，进已有工单而不会新建。**dws 和 Stream 两条通道都按这份名单判断**：dws 读到的消息没有结构化的 @ 信息，只能按文本里的“@名字”判断；Stream 那边平台只报“机器人有没有被 @”，所以填在名单里的名字（包括你自己）@ 了也算派活。可以填机器人在群里的显示名；**没配 Stream 机器人、群里没有机器人可 @ 时，填你自己的名字**——那时 @ 自己就是派活方式。',
        en: 'Only a message that addresses one of these names dispatches work; every other message counts as discussion or a follow-up and joins the existing ticket instead of opening one. **Both transports read this list**: a message read by dws carries no structured mention, so "@name" in the text is the only signal, and Stream receives only whether the robot itself was addressed, so a name here — your own included — counts the same way. Enter the robot\'s display name in the group, or your own name when the group has no robot to address: addressing yourself is then how work is dispatched.' },
      columns: [{ key: 'name', type: 'text', label: { zh: '名字（不含 @）', en: 'Name (without the @)' }, pattern: '.{1,40}' }] },
    { key: 'groups', type: 'rows', label: { zh: '接收的群', en: 'Groups' },
      hint: { zh: '「每条 @」决定这个群怎么用：选「新建工单」时群里每条 @ 都是一件新活，由评估判断它属于哪张工单（判不准会回一句说明）；选「并入本群已有工单」时，本群所有 @ 都交给正在跟这个群的那张工单，适合一个群只讨论一件事。\n\n自动登记：把应用机器人拉进群后，@ 它发一句「启用」（也可以发 开启 / enable / start），本列表会自动加上那个群并回一句确认——只有「能发起工作的钉钉用户」名单里的人发才生效。也可以在这里手选、改接收模式或删除。选“全部消息”时，群里没 @ 机器人的消息也会读到，由策略的接收表决定是否成为候选。\n\n「回复到」留空时，回复回到本群。填（或选）另一个群时，本群只负责收工单，所有回复——已收到、工单结果、需要你决定——都发到那个群，正文在标题下多一行「来自群 …」，说明是哪条任务。只换回复目的地：本群仍负责接收、去重和线程归属。被指定为回复目标的群不必也出现在接收列表里，也不会因此开始收它的消息。',
        en: 'Enrolment: add the app robot to a group and address it with "启用" (also 开启, enable or start); the group is added here automatically and the robot answers once. Only a person on the "DingTalk users who may originate work" list can do it. This list also lets you pick, change the receive mode, or remove one. "All" also reads messages that do not address the robot; the Policy admission table decides whether they become candidates. "Reply to" empty answers in the group itself; naming another group sends every reply there — acknowledgement, result and question — with a "from group …" line under the title that says which request it answers. Only the destination changes: this group still receives, deduplicates and owns the Thread. The reply target does not have to be listed here, and being one does not start reading it.' },
      columns: [
        { key: 'conversationId', type: 'text', label: { zh: '群', en: 'Group' }, pattern: '[^\\s]+',
          choose: { zh: '选择群', en: 'Choose a group' }, refresh: { zh: '刷新群列表', en: 'Refresh groups' } },
        { key: 'name', type: 'text', label: { zh: '群名（可留空）', en: 'Name (optional)' }, optional: true },
        { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
          { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
        { key: 'replyConversationId', type: 'text', label: { zh: '回复到（留空=回本群）', en: 'Reply to (empty = this group)' },
          pattern: '[^\\s]*', optional: true, choose: { zh: '选择接收回复的群', en: 'Choose the group that receives replies' } },
      ] },
    { key: 'otherChats', type: 'switch', label: { zh: '接收其他群里 @ 机器人的消息', en: 'Receive mentions in other groups' } },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
    { key: 'dwsEnabled', type: 'switch', label: { zh: '用 dws 读取消息', en: 'Read messages through dws' },
      hint: { zh: '以你本人身份读取群消息，能看到没有 @ 机器人的消息和历史。关闭后只能靠 Stream 接收 @ 机器人的消息。', en: 'Reads a group as the operator, including messages that do not address the robot and their history. When off, only messages that address the robot through Stream are received.' } },
    { key: 'dwsCli', type: 'text', label: { zh: 'dws 命令', en: 'dws command' },
      hint: { zh: '命令名或绝对路径。执行器以 dws 调用它读取消息；机器人发不出时也用它以你本人身份补发（可在下面关闭）。', en: 'A command name or absolute path. Executors call it as dws to read; when the bot cannot post, it also sends once as you (which the setting below can turn off).' } },
    { key: 'replyFallback', type: 'select', label: { zh: '机器人发不出时改用你本人身份', en: 'Send as you when the robot cannot' },
      hint: { zh: '机器人被永久拒绝（例如机器人不在这个群、或 RobotCode 不正确）时，用 dws 以你本人身份把同一条消息补发一次，回执里记下是谁发的；消息正文不变。选「从不」则直接记为发送失败，不再重试。', en: 'When the bot is permanently refused (for example it is not in the chat, or the RobotCode is wrong), dws sends the same message once as you; the receipt records which identity spoke and the body is unchanged. "Never" ends the message as failed instead.' },
      options: [{ value: 'operator', label: { zh: '改用本人身份（默认）', en: 'Send as the operator (default)' } },
        { value: 'never', label: { zh: '从不', en: 'Never' } }] },
    { key: 'streamClientId', type: 'text', label: { zh: 'Stream 机器人 ClientID（AppKey）', en: 'Stream robot ClientID (AppKey)' },
      hint: { zh: '企业内部应用的 AppKey。应用需添加机器人能力、消息接收模式选 Stream，并发布版本。**没有可用的 dws 时这一项必填**——它是那时唯一的收消息通道；有 dws 时可以留空，只靠轮询。', en: 'The AppKey of the internal application, which needs the robot capability, Stream as its receiving mode, and a published version. **Required when no usable dws is present**, because it is then the only way to receive; with dws it may stay empty and polling is the reader.' } },
    { key: 'streamClientSecret', type: 'text', label: { zh: 'Stream 机器人 Client*', en: 'Stream robot Client*' } },
    { key: 'streamRobotCode', type: 'text', label: { zh: '发送用 robotCode', en: 'robotCode for sending' },
      hint: { zh: '用于经 dws 以应用机器人身份回帖；没有署名机器人时它就是回帖身份。留空则用 AppKey。', en: 'Lets dws post as the application robot, which is the reply identity when no group robot is set. Defaults to the AppKey.' } },
    { key: 'bots', type: 'rows', label: { zh: '回帖署名机器人（只发不收）', en: 'Reply robot (posts only, never receives)' },
      hint: { zh: '钉钉的自定义群机器人只有出方向：你往里发，它显示到群里，它收不到任何消息。所以它只决定“回帖署谁的名”。有 dws 或 Stream 时它可以留空——回帖会走回调地址或应用机器人。有加签时填 *。', en: 'A DingTalk custom group robot is outgoing only: you post to it and it shows the message, but it receives nothing. It therefore only decides whose name a reply carries. With dws or Stream it can be left empty, because replies then go through the callback address or the application robot. Fill the * when it signs its requests.' },
      columns: [
        { key: 'name', type: 'text', label: { zh: '名字（可留空）', en: 'Name (optional)' }, pattern: '.{0,40}', optional: true },
        { key: 'conversationId', type: 'text', label: { zh: '群（留空=所有群）', en: 'Group (empty = every group)' }, pattern: '[^\\s]*', optional: true,
          choose: { zh: '选择机器人所在的群', en: 'Choose the group the robot is in' },
          refresh: { zh: '刷新群列表', en: 'Refresh groups' } },
        { key: 'token', type: 'text', label: { zh: 'access_token', en: 'access_token' }, pattern: '[^\\s]+' },
        { key: 'secret', type: 'text', label: { zh: '*（可选）', en: '* (optional)' }, optional: true },
      ] },
    { key: 'dwsPollSeconds', type: 'number', advanced: true, min: 10, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'dwsPageSize', type: 'number', advanced: true, min: 1, max: 100, label: { zh: '每次读取条数', en: 'Messages per read' } },
    { key: 'readPageSize', type: 'number', advanced: true, min: 1, max: 50, label: { zh: '线程上下文每页条数', en: 'Thread context page size' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed reads before reporting an error' } },
  ],
  health: ['dingtalk', 'dingtalk-dws', 'dingtalk-stream'],
  scope({ meta }, config) {
    if (meta.direct === true) return config.directMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'direct_messages_not_allowed' }
    const group = config.groups.find(item => item.conversationId === meta.conversationId)
    if (group) return { listened: true, observed: group.listen === 'all', row: group.conversationId, fresh: group.dispatch === 'new' }
    return config.otherChats ? { listened: true, observed: false, row: 'other' } : { listened: false, reason: 'chat_not_allowed' }
  },
  channel: {
    // A conversation some group answers in always receives those replies. It is a destination, not a scope: `scope` still
    // listens only to configured groups, so pointing replies at a group adds no message this Source reads.
    allowed: (address, config) => isReplyTarget(config, address.conversationId ?? '')
      || dingtalkKind.scope!({ meta: { conversationId: address.conversationId ?? '', direct: address.direct === 'true' } }, config).listened,
    send: sendDingtalk, link: dingtalkLink,
  },
  refreshLabels: (host, signal) => refreshGroupNames(sourceContext(host, dingtalkKind), signal),
  people: {
    known: host => knownBots(sourceContext(host, dingtalkKind)),
    search: (host, query, signal) => searchContacts(sourceContext(host, dingtalkKind), query, signal),
    enrich: (host, people, signal) => enrichPeople(sourceContext(host, dingtalkKind), people, signal),
    describe: describePerson,
  },
  threadContext: dingtalkThreadContext,
  find: query => ({ threads: [], terms: [...new Set(query.match(/cid\/[A-Za-z0-9+/=]+/g) ?? [])] }),
  policy: {
    unnamed: { person: { zh: '钉钉用户', en: 'DingTalk user' }, bot: { zh: '钉钉机器人', en: 'DingTalk bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate ids').default([]),
      bots: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict())
        .refine(bots => new Set(bots.map(bot => bot.id)).size === bots.length, 'Duplicate ids').optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的钉钉用户', en: 'DingTalk users who may originate work' },
        hint: { zh: '点开这一格可以从「最近发过言的人」里选，也可以输入姓名搜通讯录；两条路都没有的人，仍然可以直接填 staffId 或 openDingTalkId。名单为空时任何请求都不会成为工单。',
          en: 'Opening the cell offers the senders the recent messages name, and typing a name searches the directory; anyone neither route finds can still be entered as a staffId or openDingTalkId. While the list is empty no request can become a Ticket.' },
        columns: [{ key: 'id', type: 'text', label: { zh: 'staffId / openDingTalkId', en: 'staffId / openDingTalkId' }, pattern: '[^\\s]+',
          people: { source: SOURCE, only: 'person', label: { zh: '选择候选，或直接填 id', en: 'Pick a candidate, or type an id' } } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true,
            auto: { zh: '可选：给这一行起个名字', en: 'Optional: a name for this row' } }] },
      { key: 'bots', type: 'rows', label: { zh: '哪些机器人的消息算候选（可留空）', en: 'Bots whose messages count as candidates (optional)' },
        hint: { zh: '留空表示任何机器人的消息都不会成为候选，这是默认且安全的选择。这里填的是**别的机器人**——例如在群里发战报的那个——不是你本人，也不是回帖机器人；它们只能成为推断的候选，不能发起明确请求，也不能停止工单。列表里出现的是已经在这个群里发过言的机器人。',
          en: 'Leave it empty and no bot message becomes a candidate, which is the default and the safe choice. Entries here are **other bots** — the one posting reports into the group, not you and not the reply robot; they can only become inferred candidates, never an explicit request, and never stop a ticket. The choices are the bots already seen posting in this group.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '机器人', en: 'Bot' }, pattern: '[^\\s]+',
          people: { source: SOURCE, only: 'bot', label: { zh: '选择见过的机器人，或直接填 id', en: 'Pick a bot seen here, or type an id' } } },
          { key: 'name', type: 'text', label: { zh: '名字（可留空）', en: 'Name (optional)' }, optional: true,
            auto: { zh: '可选：给这一行起个名字', en: 'Optional: a name for this row' } }] },
    ],
    explicit: { zh: '名单内的人 @ 机器人或私聊机器人，总是明确的请求。', en: 'Someone on the list who mentions the robot or messages it directly always makes an explicit request.' },
    rows(stored) {
      const config = DingtalkConfigSchema.parse(stored)
      const mentions = { zh: '仅 @', en: '@ only' }
      return [
        ...config.groups.map(group => ({ id: group.conversationId, label: group.name || group.conversationId,
          note: group.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
          cells: { listedUnaddressed: group.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: group.listen === 'all' } })),
        { id: 'other', label: { zh: '其他群', en: 'Other groups' }, note: config.otherChats ? mentions : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unaddressedAddressed: false, unlistedAddressed: config.otherChats, unlistedUnaddressed: false } },
        { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false } },
      ]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_DINGTALK_CHAT', description: { zh: '接下工单的钉钉会话 openConversationId；工单不是从钉钉来的时为空', en: 'openConversationId of the DingTalk conversation that started the ticket; empty when the ticket did not start on DingTalk' } },
      { key: 'DSH_SUPERAGENT_DINGTALK_ROBOT', description: { zh: '接收这条消息的机器人；回复以机器人身份发出，机器人发不出时才由运行器以你本人身份补发', en: 'The robot that received the message. Replies are posted as a bot; only when the bot cannot post does the runtime resend as the operator' } },
    ],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_DINGTALK_CHAT: trigger?.source === SOURCE ? String(trigger.meta.conversationId ?? '') : '',
      DSH_SUPERAGENT_DINGTALK_ROBOT: trigger?.source === SOURCE ? String(trigger.meta.robotCode ?? '') : '',
    }),
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {} : {},
  check: ({ commands, config }) => checkDingtalk(commands, config<DingtalkConfig>('dingtalk') ?? DingtalkConfigSchema.parse({})),
}

export const name = 'dsh-superagent-dingtalk'
export const inject = ['orchestrator']
/**
 * Registers the DingTalk Source kind and runs its transports.
 * @param ctx The Cordis context the bundle mounts in.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(dingtalkKind), 'dingtalk: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = runDingtalk(sourceContext(ctx.orchestrator, dingtalkKind), controller.signal)
    return async () => { controller.abort(); await running }
  })
}
