# dsh-superagent-dingtalk

> **非官方 fork。** 基于 DeepSeek 的 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT，研究原型），只做加法：上游的 GitHub 与飞书 Source 原样保留，新增一个**钉钉** Source。

给 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 加一条钉钉通道：在群里 @ 机器人派活，它自己开工作面、干活，再把结果以**机器人身份**发回原对话；需要你拍板时会发一条「需要你决定」，你回一句它就接着干。

> **DSH 版本要求：`0.3.0-alpha.1`。** 本版本按 DSH 0.3.0 的接口适配（`ModelCatalog` 换到 `@deepseek-ai/dsh-api-settings-controller/types`、`sessionController.inspect` → `events`、`tools.schemas` → `getAll`、`ConfigFormSnapshot` 去掉 `mode`）。`package.json` 的 `engines.dsh` 仍写着 `^0.2.1-alpha.2 || ^0.3.0-alpha.1`，但 0.2.1 的宿主没有 `sessionController.events` 与 `tools.getAll`：装到 0.2.1 上时 `ticket/<id>/transcript` 读取与 worker 的 MCP 挂载检查会失败，`@deepseek-ai/schemastery` 也对不上。升级 DSH 到 `0.3.0-alpha.1` 再装本版本。

```sh
dsh plugin --profile superagent add @chenkai114/dsh-superagent-dingtalk
```

装完在 `cordis.patch.yml` 里把 `dsh-superagent-dingtalk` 那行的 `disabled` 去掉，重启后到面板 **来源 → 钉钉** 填配置。详细步骤见 [docs/006-deployment.md](docs/006-deployment.md) 的 DingTalk 小节。

## 它解决的两个真问题

**读和写必须用不同身份。** 钉钉没有「机器人读群全量消息」的接口，但**操作者本人的 OAuth 身份**能读到自己在的群的全部消息；反过来，机器人只能收到 @ 它的消息，却能稳定发消息。所以：

- **读**：`dws` 以操作者身份轮询，拿到全量消息与历史；
- **写**：默认以**机器人身份**发出（`sessionWebhook`、群机器人 webhook、或 `dws ... send-by-bot`）；机器人被永久拒绝（`retryable: false`，例如机器人不在群里、RobotCode 不对）时，可用 `replyFallback`（默认开）改用 `dws chat message send` 以**你本人身份**补发一次，且回执里记下 `deliveredBy`。

结果是 agent 的话默认署名机器人，不会冒充操作者；只有机器人确实发不出去、且你允许时才由你本人身份送达，事后可查是哪一种。

**「谁在说话」有三个正交信号。** `sendType: user` + 无标记是真人；`sendType: user` + `messageAiSendFlag` 是工具借你的账号发的（客户端显示「通过AI发送」），必须跳过，否则 agent 会把自己上一轮的输出当成新指令；`sendType: robot` 是机器人。详见下文。

## 这个 fork 增加了什么

本仓库是 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的 fork，只做加法：官方模板里的 GitHub 与飞书 Source 原样保留，新增一个 **钉钉** Source（`dsh-superagent/dingtalk-watch`）。

| 需求 | 实现 |
| --- | --- |
| 支持 dws 通道 | `dws chat message list` 以**操作者本人身份**读群消息，含没有 @ 机器人的消息与历史；轮询游标存在 KV 里，重启不丢 |
| 可设置 Stream 模式的钉钉机器人 | `streamClientId` / `streamClientSecret`，走官方 `dingtalk-stream` 长连接接收 `/v1.0/im/bot/messages/get` |
| 设置监听的群 | `groups` 每行一个 `openConversationId`，可选「仅 @」或「全部消息」；另有「其他群」与「接收私聊」开关 |
| 一个群只收工单、回复发到另一个群 | `groups` 每行的「回复到」填另一个群的 `openConversationId`：本群仍负责收消息、去重与线程归属，回复（已收到 / 工单结果 / 需要你决定）都发到那个群，正文在标题下多一行「来自群 …」 |
| 设置群 Bot 的 token + * | `bots` 每行一个自定义机器人（`access_token` + 可选的加签 *），只管发不管收 |
| 待决策消息反馈给用户 | 工单的 `attention` 问题渲染成「需要你决定」的结构化消息，正文末尾写明如何回复；用户回复即为该工单的新输入，执行器继续 |
| 优化消息展示样式 | 回复按用途分三种标题（需要你决定 / 工单结果 / 已收到），Markdown 渲染，超长自动截断并指向面板 |

### 为什么读和写用两种身份

钉钉没有「以机器人身份读取群全量消息」的接口，但**操作者的 OAuth 身份**能读到自己在的群的全部消息；反过来，机器人身份只能收到 @ 它的消息，却可以稳定地发消息。

所以这个 Source 把两件事拆开：

- **读**：`dws` 以操作者身份轮询，拿到全量消息与历史；
- **写**：默认以**机器人身份**发出（`sessionWebhook`、群机器人 webhook、或 `dws chat message send-by-bot`）。机器人被钉钉永久拒绝时（`retryable: false`，例如 error 1001「robot 不存在」或 RobotCode 不正确），`replyFallback` 默认 `operator`，会用 `dws chat message send` 把同一条正文以**你本人身份**补发一次；设成 `never` 则直接落失败终态。回执里记 `deliveredBy: 'bot' | 'operator'`，日志与面板都能查到是谁发的。

结果是 agent 的话默认署名机器人，不会冒充操作者；只有在机器人确实发不出去、且你允许时，才由你本人身份送达，事后可查是哪一种。同理，读到 `sendType: robot` 的消息时它属于机器人，执行器会把它排除在「谁在派活」之外，避免把自己的输出当成新指令。

### 怎么分辨「谁在说话」

钉钉给了三个正交信号，合起来能唯一判定一条消息是谁发的：

| `sendType` | `messageAiSendFlag` | 含义 | 本 Source 的处理 |
| --- | --- | --- | --- |
| `user` | 无 | 真人打的字 | 人可以派活 |
| `user` | `DWS` | **工具通过操作者账号发的**（客户端显示「通过AI发送」） | 跳过：这是 agent 自己的输出，当输入会自激 |
| `robot` | — | 机器人发的 | 只能作为候选，永远不能单独授权工作 |

第二行是这套设计的关键。`dws chat message send` 以操作者身份发出，`sendType` 是 `user`，光看这个字段无法和自己的发言区分；钉钉用 `messageAiSendFlag` 补上了这层。所以：

- 回复**默认**走机器人身份（`sendType: robot`）；只有机器人被永久拒绝、且 `replyFallback` 开着时，才用 `dws chat message send` 以你本人身份补发一次（`sendType: user` + `messageAiSendFlag`），正文不变、回执记 `deliveredBy`；
- 历史读取时，带 `messageAiSendFlag` 的消息**直接跳过**，避免把自己的话读成新指令——操作者身份的回退由这条规则兜底；
- **`dws --fields` 必须列上 `messageAiSendFlag`**：钉钉只返回被请求的字段，漏掉它时守卫读到的是 `undefined`，「跳过自己的话」会静默失效（`src/sources/dingtalk-dws.ts` 的 `FIELDS` 有测试钉住）；
- 实测限制：Stream 回调的报文里**没有**这个字段，只有 `dws chat message list` 有；轮询路径有结构化的双重保护。

### 打开它

钉钉 Source 在 bundle 里默认 `disabled: true`。启用方式：

1. 在 profile 的 `cordis.patch.yml` 里把 `dsh-superagent-dingtalk` 那一行的 `disabled` 去掉；
2. 重启 `dsh-superagent`，打开面板 → **来源 → 钉钉**；
3. 填 `dws 命令`（通常是 `dws` 或包装脚本的绝对路径），至少填一个群；
4. 二选一配收件：Stream 机器人（实时、只收 @）或群机器人 webhook（只发）；
5. 在**策略**里把能派活的钉钉账号（staffId 或 openDingTalkId）加进允许名单——名单为空时任何请求都不会变成工单。

### 三条通道谁必需

| 通道 | 收 | 发 | 什么时候必需 |
|---|---|---|---|
| `dws`（你的个人身份） | ✅ 全部消息 | ⚠️ 只能以你本人身份，插件不用于回帖 | 有它，下面两条都可省 |
| Stream（应用机器人） | ✅ 只收 @ 和单聊 | ✅ 回调地址就地回 | **没有可用的 dws 时必需** |
| 回帖署名机器人（webhook） | ❌ 收不到任何消息 | ✅ | 可省：回帖走回调地址或应用机器人 |

一句话：**收消息必须有 dws 或 Stream 之一；回帖必须有署名机器人、Stream 回调地址、或 dws + robotCode 之一。** 群机器人只决定回帖署谁的名，它永远收不到消息。

### 群怎么加进来

你在钉钉里拿不到群的 `openConversationId`，所以不用手填。把**应用机器人**拉进群，然后 @ 它发一条命令：

```
@你的机器人 启用
```

也认 `开启`、`enable`、`start`（可带句号或感叹号）。它会把**发命令的这个群**连同群名一起写进接收列表，并在群里回一句确认；默认只接收 @ 机器人的消息。

两条限制：

- 命令必须来自**允许名单**里的人——登记下来的群，后续是以操作者身份去读的。
- 只对**应用机器人（Stream）**有效：自定义 webhook 机器人只发不收，拿不到群信息。

之后在 DSH 设置 → 钉钉的群行上改「仅 @ / 全部消息」，或直接删掉那一行。

### 只收工单的群，回复统一发到另一个群

有些群只用来说需求，不想把「已收到 / 工单结果」刷在里面。在 DSH 设置 → 来源 → 钉钉的群行上填「回复到」（或从已记下的群名里选一个；也可以直接填 ID，那个群不必已经在本表里），此后：

- **收**还在本群：轮询、去重、线程归属（`thread` 仍是 `dingtalk:<本群 id>`）都不变；
- **发**都到那个群：已收到、工单结果、需要你决定、结束通知一律发到「回复到」的群，正文在标题下多一行 `来自群 <本群名>`，让那边知道是哪条任务；本群名查不到时用群 ID 的尾部。只在真的换了群时才加这一行；「需要你决定」还会注明回来源群回复，因为回复目标只发不收；
- **回复目标不必在接收列表里**，也不会因此开始收它的消息：它只是发送目的地。同一行留空 = 回复回本群（默认）。
- **回复群自己也监听时**（很多人这么配），那边**没 @ 机器人**的发言若对得上工单群某张 open 工单（它问过的问题单，或唯一的 open 单），就归到那张工单的线程，执行器读成该工单的输入；回复仍回到发言所在的那个群。@ 机器人的消息、机器人自己的消息、或那边眼下没有 open 工单时，仍按回复群自己的线程建单；同一个回复群被多个群指定时不做猜测，保持本群线程并在健康信息里说明。

机器人被永久拒绝时，`replyFallback` 的补发也发到同一个「回复到」的群，正文不变。配置项见 [docs/006-deployment.md](docs/006-deployment.md#dingtalk) 的 DingTalk 小节，回复目的地与接收范围的区别见 [docs/002-authorization.md](docs/002-authorization.md#reply-destination)。

### 自动化规则（`executor.routines`）

在 DSH 设置 → 来源 → 钉钉 → **自动化**里可以配规则：群里一条消息满足「群 + 发送者 + 正则」时直接跑一条命令，把结果发回你指定的群，**不建工单**。可选的确认命令只有**发起这条运行的那个人**在回报群里回这条运行的 token（如 `#r3f9`）后才执行；回复里可以在 token 后面直接写要改的参数（如 `#r3f9 daogou改为120`），命令从 `ROUTINE_CONFIRM_TEXT` 读取；确认一次就是确认整份计划——点名的按你给的值，没点名的按算法值写入；回报正文的排版：命令输出里以 `[copy] ` 开头的那一行去掉前缀后**单独成一个代码块**（方便一键复制），其余行里连续的「标签: 值」合成两列表格，其他行各自成段（`====` 不会被当标题；不用引用块，因为它在钉钉里会缩成一坨），输出太长时按行截断并在末尾加 `…`；确认执行完成的那条消息摘要写「已确认执行」而不是「执行成功」，并且不再给可复制块（值已经写入）；旧的「确认 #编号」写法仍然可用。别人回只会收到一句拒绝（同一个人每分钟最多回一次，其余只记日志），这条运行仍在等发起人，不会被作废。正则过慢（单次匹配超过 100ms）的规则会被就地停用并在健康信息里说明，避免一条规则拖死整个进程；保存时也不收「分组之外的无上限量词达到 4 个」的表达式（3 个及以下照常可用，`^\s*\w+\s*$` 不受影响）。

命令以本机用户身份执行（不是 Executor 沙箱），但拿到的是**最小环境**：只有 `PATH`、`HOME`、`LANG`、`TZ`、`TMPDIR`、`USER` 和大小写两套 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，本进程的其它环境变量一律不传——否则一条 `echo $TOKEN` 就会把凭据发进群里。**命令需要凭据时自己去读文件**，例如 `~/.nevis/token`，或先 `source ~/.profile` 再用里面的变量。

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
