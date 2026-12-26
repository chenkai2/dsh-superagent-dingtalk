# Changelog

All notable changes to `@chenkai114/dsh-superagent-dingtalk`. This project publishes from a GitHub Release,
so a version here without a link is one whose release was superseded before publishing.

## Unreleased

### Changed

- **适配 DeepSeek Harness 0.3.0-alpha.1**（只改接口，不改行为）：
  - `ModelCatalog` 换包：`@deepseek-ai/dsh-api-session-controller/types` → `@deepseek-ai/dsh-api-settings-controller/types`；
  - `sessionController.inspect(id).events` → `sessionController.events(address, signal)`：0.3.0 按消息分页返回，`transcript()`
    现在逐页向前读取到日志开头，`ticket/<id>/message/<n>` 的下标仍是日志位置；
  - `tools.schemas(scope)` → `tools.getAll(scope)`：worker 的 MCP 挂载检查沿用同一条判断；
  - `ConfigFormSnapshot.mode`（`host` / `memory`）：0.3.0 删除了进程内设置模式，远端浏览器改用写回宿主的设置，因此去掉
    `memory` 分支，不可写的命名空间仍显示为只读；
  - `ModelSelectionRef` → `ModelSelection`，`AssembledSection` 补 `order`（测试侧同步）。
- `@deepseek-ai/schemastery` 提到 `3.20.0-alpha.4`、`@deepseek-ai/dsh-mcp-client` 提到 `0.3.0-alpha.1`，与 DSH 0.3.0 一致，
  避免同一进程里出现两份 schemastery。

## 0.0.53 — 2026-12-27

### Changed

- 适配 DeepSeek Harness 0.4.x：`engines.dsh` 从 `^0.3.0-alpha.1` 放宽为 `>=0.3.0-alpha.1 <0.5.0-0`
  （旧的 `^0.3.0-alpha.1` 不接受 0.4.0-rc.1，插件会被宿主跳过）。

## 0.0.52 — 2026-12-22

### Added

- **用短 token 确认**：每次等待确认的运行有自己的标识（如 `#r3f9`），在回报消息末尾单独给出、可直接复制；
  `#r3f9` 即确认，`#r3f9 daogou改为130` 则连同调整一起确认。旧的「确认 #N」仍可用。
- 确认时可以把调整交给命令（`ROUTINE_CONFIRM_TEXT`），插件不解析业务语义。

### Changed

- **回报消息排版**：命令输出改按「标签: 值」渲染成两列表格，其余行按普通段落；计划数字单独一个可复制块；
  不再把整段输出塞进代码块（钉钉会渲染成很难读的大框，且 `====` 会被当成标题下划线）。
- 超长输出改为**按行截断**并在末尾标记省略，不再从行中间切断。
- 确认执行完成的消息改称「已确认执行」，正文报「已写入」的实际值。

### Fixed

- 确认命令带 `--brief` 时不再报 `not allowed with argument --confirm`（两者本是互斥组）。
- 过期/已确认/被拒绝的回复只给一句结果，不再附带可复制指令。
## 0.0.51 — 2026-12-21

### Added

- **自动化规则（`executor.routines`）**：一条消息满足「群 + 发送者 ID + 正则」时，直接执行规则配置的命令
  （可把消息正文喂给 stdin），把结果发回指定会话，不再走接单判定。命中规则的消息不会建需求工单；
  不命中的消息照旧走 policy。每条规则按到达顺序分配 `#N`，同一消息只执行一次（重启重读历史不重跑）。
- **人工确认**：规则可配置确认命令；运行结束后进入等待，只有**发起人**在该会话回复「确认 #N」
  （或「确认 <规则名> #N」；仅一条待确认时裸「确认」）才执行第二步。过期（默认 24 小时）回「已过期，未执行」；
  同一编号只能确认一次；非发起人确认只回帖拒绝、不改状态，发起人仍可确认。
- **运行记录**：概览与 `GET routines/runs` 展示编号、规则、状态、时间与摘要；非零退出、超时、空输出都算失败并落一条系统问题。
- **面板**：「设置 → 来源 → 钉钉」新增「自动化」子页，逐条编辑规则，页面上写明三条安全提示。

### Changed

- 规则命令以**最小环境**执行（`PATH`/`HOME`/`LANG`/`TZ`/`TMPDIR`/`USER` 与代理变量），不继承其余环境变量，
  需要凭据的命令请自行读文件（例如 `~/.nevis/token`）。
- 命令超时与停机按**进程组**终止（`detached` + `kill(-pid)`），并给 `stop()` 10 秒兜底，避免孤儿进程与卡住关闭。
- 正则保存时拒绝回溯风险写法（量词包住交替、分组外四个以上无上限量词），单次匹配超过 100ms 会停用该规则并报问题。

## 0.0.50 — 2026-12-17

### Added

- **在回复群里回答工单会归到原工单**：当某个群被指定为另一个群的「回复到」、且它本身也被监听时，
  在这个群里发言若正好在回答来源群某张 open 工单（问过问题的，或该线程唯一的 open 单），
  这条消息就归到**来源群的线程**、成为那张工单的输入；跟工单无关的发言仍在本地线程建新单。
  同一个回复群被多个群指定时报一条可读的歧义说明，不猜。发送目标始终取消息到达的群，不会漂移。
- 「需要你决定」发往**已被监听**的回复群时，结尾改为「直接回复这条消息」；只有该群不被监听（回复到那里没人读）
  才提示回来源群。

## 0.0.49 — 2026-12-16

### Added

- **一个群只收工单，回复统一发到另一个群**：群配置新增可选的「回复到」(`replyConversationId`)。留空仍是回原群；
  配了就只用该群收消息、去重与归线程，所有回执（已收到 / 工单结果 / 需要你决定）发往指定的群。
  - 回复目标**不需要**加入监听列表：它总是允许发送，但不会被轮询，因此不会把那边的话读成新工单。
  - 跨群回执在标题下加一行 `来自群 <原群名>`（原群名查不到时回落会话 id 尾部）；同群回复不加。
  - 「需要你决定」发往回复群时，结尾改为「要回复请回到来源群…这里只接收通知，不读消息」，避免把人引到没人读的群。
  - 机器人被永久拒绝、改用本人身份补发时，同样发往回复群。
- 面板的群列表支持填/选「回复到」，候选复用已记录的群名，也允许手填会话 id。

## 0.0.48 — 2026-12-12

### Changed

- **适配 DSH 0.3.0-alpha.1**，`engines.dsh` 收窄为 `^0.3.0-alpha.1`（不再支持 0.2.x：下面的接口在 0.2.x 不存在）。
  - `ModelCatalog` 从 `dsh-api-session-controller/types` 移到 `dsh-api-settings-controller/types`，并把后者显式声明为依赖。
  - `sessionController.inspect(id)` 已删除：工单 transcript 改为用 `events({address}, signal)` **逐页读到底**再拼接，
    `ticket/<id>/message/<n>` 的下标仍是日志位置；调用方未给 `signal` 时用 60 秒超时兜底。
  - `tools.schemas(scope)` → `tools.getAll(scope)`（worker 的 MCP 挂载检查）。
  - `ModelSelectionRef` → `ModelSelection`；`ConfigFormSnapshot.mode` 随 0.3.0 移除 memory 模式而去掉对应分支
    （不可写仍显示只读，`unavailable` 仍表示正在重启）。
  - 依赖跟随宿主：`schemastery` → `3.20.0-alpha.4`、`dsh-mcp-client` devDep → `0.3.0-alpha.1`；
    新增 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`，否则 pnpm 11 的 `--frozen-lockfile` 会拒绝 lockfile。

## 0.0.47 — 2026-12-11

### Fixed

- **AI 代发的回执被读回成新请求**：历史轮询的守卫（`ingestible`）本来会跳过带 `messageAiSendFlag` 的消息，
  但 `dws chat message list` 只返回 `--fields` 点名的字段，而这份清单里没有它 —— 于是守卫读到 `undefined` 恒为真，
  一条正文含派活标记的 AI 回执被当成新需求建了单。现在请求该字段，并以两条测试钉住完整链路：
  ① 读取必须点名该字段；② 同一页里带标记的消息不进 Trigger、真人的消息照常进。

## 0.0.46 — 2026-12-09

### Fixed

- **回复发不出去时无限重试**：钉钉对「机器人不在这个群」返回 `business error: success=false`（`errorCode 1001`）
  并标明 `retryable: false`，但 outbox 仍按可重试处理，结果同一条消息重试 21 次、面板堆出十几条同样的问题。
  现在**非可重试的失败只尝试一次**，落 `failed` 终态并移除重试任务；可重试的（网络、超时、5xx）行为不变。
- **失败原因不可读**：现在给出可执行的说明与证据，例如
  「机器人不在这个群，或应用的 RobotCode 不正确：请把机器人加进该群，并核对应用信息里的 RobotCode（errorCode 1001，trace_id: …）」。
  同一会话的同类失败在面板聚合为一条（带条数），不再刷屏。
- **机器人发不出去就只能等死**：机器人在群里发不出来时，**自动改用本人身份（`dws`）补发一次**，正文不变，
  receipt 记 `deliveredBy: bot | operator`。可用设置 `replyFallback: 'operator' | 'never'` 关闭（默认 `operator`）。
  机器人与本人身份都失败时，两个错误与两个 trace 一并记录，落终态，不再重试。

## 0.0.45 — 2026-12-08

### Fixed

- **面板「无法加载模型建议」**：DSH 升级把模型目录 API 从 `sessionController.modelCatalog()` 改成
  `modelController.catalog()`，旧调用直接抛错。现在按名字探测两个接口（`context.get`），新接口优先、
  旧接口退回，两者都没有时才报一条可读原因。
- **宿主接口散落各处**：13 个 DSH 服务、56 处调用收敛到 `src/app/host-api.ts`，并加了一条架构守卫
  （`ctx.tools` 之类再出现在别的文件里，测试会红）。下次 DSH 改名只需改这一处。

### Added

- **钉钉两处的 ID 输入改成可挑选**：「能发起工作的用户」「哪些机器人算候选」不再要人手抄 staffId；
  候选项显示 `姓名 · ID 形态 + 尾部`，同一个人的密文与明文 id 会合成一条。
- **只在同名冲突时才查部门**：候选项默认即时（零 `dws` 调用）；出现两个同名的人时，才对这组人做一次
  批量 `user get` 补部门/工号，用于区分。第二次命中缓存。
- 从候选选出的人，姓名自动带出并只读显示；解析不到的手填 id 仍可起一个显示名（`name` 本就可选）。

## 0.0.44 — 2026-12-02

### Added

- **仓库管理类请求可以接单**：新增内置规则 `Repository management`（默认启用）——加成员、改权限角色、分支/标签保护、
  webhook、仓库设置、MR 模板、CI 配置、发布与标签，即使不产生代码 diff 也算任务。**只读询问**（如「这个仓库多少 star」）
  不算请求，不会建单。需要 maintainer/owner 角色或 token 时仍然接单，由 worker 尝试并点名缺什么。
- **面板能发现内置规则**：已保存的策略只含你改过的那几条，升级不会追加默认规则；现在接单规则区块下方会列出
  「可添加的默认规则」（名称 + 说明 + 启用），点一下加入草稿，保存即生效。

### Fixed

- **`@ 名字` 不算派活**：Stream 通道以前只认平台给的「机器人有没有被 @」，完全忽略设置里的「派活标记」名单，
  于是 `@陈凯 加下权限` 被当成“没找机器人”。现在两条通道都用同一份名单，`@ 名字` 与 `@ 机器人` 等价；
  名单为空时行为不变，私聊仍只按私聊判定。

## 0.0.43 — 2026-12-01

### Added

- **执行目录根可以选择**：设置页的「项目工作根」旁边多了文件夹选择器，逐级浏览选目录；只读（不建、不删、不读文件内容），
  选中只写回输入框，仍由原来的保存流程确认。
- **被过滤的插件逐条说明原因**：以前是一句概括（假定所有被过滤的都是本插件自身），现在每行给出「名字 — 原因」，
  原因以原因码返回、由面板按界面语言渲染；不认识的码原样显示。本插件自身的那条写明后果：
  **挂进 worker 会让 worker 自己建单，形成递归**。

### Fixed

- **`link:` 安装时 worker 的插件与 MCP 全部挂不上**（`ERR_MODULE_NOT_FOUND`）：worker 以前按**自身文件位置**解析插件，
  软链让它运行在仓库里，于是找不到 profile 的插件。现在改为从**所属 profile** 解析（先 `DSH_PROFILE_DIR`，
  再按自身路径推断，最后扫描 `$DSH_HOME/profiles/*` 找安装本包的那个），组合文件（MCP 列表）同源读取，
  并在日志里写明选了哪个 profile、为什么。
- **会话不跟工单目录走**：目录迁移后仍复用旧 Session（cwd 是旧的）→ `working-directory does not exist`，
  一条消息先失败一次、重试才成功。现在**按目录判定**：工单目录与已有 Session 的 cwd 不一致就新建 Session，
  历史工单（迁移发生在旧版本）同样覆盖。
- **托管旧目录被重复重建**：只为**当前**目录建目录/重建工作树；已不再使用的托管旧路径不再重建（空则清、有内容则记录遗留）。
- **索引路径写法**：`project.path` 与 `skipped[].path` 改用配置写法（`<root>/<name>`），身份判定与去重仍按 realpath。

## 0.0.42 — 2026-11-30

### Fixed

- **目录迁移后仍复用旧 Session**：工单的 `execution.directory` 从旧位置迁到项目根后，已有 Session 的 cwd 不会跟着变，
  下一次唤醒恢复它就用旧路径 → `working-directory does not exist`（实测一条消息先失败一次、重试才成功）。
  现在迁移时结束该工单仍 live 的 assignment，下一次执行新建 assignment 与新 Session。
- **完成的工单其工作树被删掉，导致下次回复再失败一次**：清理改为保留仍有 Session 在其中工作的目录。

## 0.0.41 — 2026-11-30

### Fixed

- **发布流水线被一条随时间腐烂的测试挡住**：`panel-settings.spec.tsx` 的夹具把挂载失败时间写死成 11/26，
  而界面在超过阈值后把相对时间（「3 小时前」）改渲染成绝对日期（「11月26日 15:00」），断言要求「…前」，
  于是从发布当天起每天都失败。夹具改成相对当前时间（两小时前），断言不变——断言放宽等于放过时间显示坏掉。

    0.0.40 因这条失败**从未发布到 npm**；本版包含 0.0.40 的全部改动。

## 0.0.40 — 2026-11-30

### Fixed

- **Session 指向已被清理的目录**：工单结束清理掉目录后，任何恢复该 Session 的动作（GUI、启动恢复、resume）都会报
  `working-directory does not exist`。现在 launch、resume 与**启动对账**都会先确保目录存在（无项目 `mkdir -p`，
  有项目走自愈重建），并且清理**不删还有 Session 在用的目录**。
- **11/27 之前接受的老工单被唤醒时没有项目**：这类工单 `project` 为空、目录在 `<stateDir>/worktrees/`，
  唤醒后看不到项目代码。现在唤醒时补一次解析，写入 `project` 与 `writeRoot`；旧目录**只在我们托管且为空**时
  迁到项目根，否则保留并说明代码在 `writeRoot`。目录冻结在旧工作根里的工单仍不接管。

## 0.0.39 — 2026-11-27

### Changed

- **工单在项目里开会话，写代码落在该项目的 `.worktrees/`**：会话 cwd 是项目根（只读，能看全仓、能跑只读命令），
  改动必须在 `<project>/.worktrees/<工单名>` 里做，分支也在那里建。无项目的工单仍用 `<stateDir>/worktrees/`。
  `.worktrees/` 自动写进该仓库的 `.git/info/exclude`（本地生效、不提交），项目的 `git status` 保持干净。
- 隔离从**路径保证**降级为**指令 + 事后检测**：工单报 ready 时若项目主目录 `git status` 非空，工单记 `failed`
  并说明改动路径。这是「会话要在项目里」这一体验的代价，已在文档写明。

### Fixed

- **代码兜底建单的工单没有项目**：模型选 ignore 时由 `decideAddressed` 构造 accept，此前只补了标题与回执，
  没解析项目——于是最需要隔离的那类工单恰好没有项目。现在同样走 `resolveProject`，纯项目名也能命中。
- **Session 指向已被清理的目录**：launch 与 resume 都会先确保目录存在（无项目 `mkdir -p`，有项目走自愈重建），
  不再出现「working directory 不存在」。

## 0.0.38 — 2026-11-27

### Fixed

- **被 @ 的消息在被判成「推断候选」时仍会消失**：准入可以把一条 @ 了 agent 的消息当作推断候选，评估
  路径于是还能把它忽略——这是 0.0.37 只守住 `orchestrator_route` 留下的另一个入口。现在两条路径共用
  同一个判定（`src/app/addressed.ts` 的 `decideAddressed`），命中即建单，模型没有选择余地。
  人的 @ 本身就是开单授权，因此 accept 带一个**只由代码设置**的 `forced` 标记，模型无法构造它。
- **已结束的工单不再参与归属判定**：`deferred` 只列 open 的工单。此前两张早已结束的工单会让新消息
  被判「有歧义」，进而被评估忽略。

## 0.0.37 — 2026-11-27

### Added

- **按项目执行**（设计见 `docs/009`）：派活时可指定项目，工单在该项目的**隔离工作树**里运行，不再在工
  作根里新建空目录。解析由代码算（`named`/`indexed`/`alias`），判不出来就留空、走空目录——**不猜**。
  会话目录固定在 `<stateDir>/worktrees/`，`executor.directory` 只作为项目根、不再决定工单目录。
- **项目索引**：扫描工作根下的仓库（支持 worktree 形态的 `.git` 文件、跳过 bare 与子模块、按
  `realpath(commonDir)` 去重），后台生成、不阻塞启动；面板可看生成时间、跳过原因、与上次快照的差异。
- **纠正记录**：人在会话里说「这不是 A 是 B」时，工单以 `stopped`（`by: human`）结束、不再被下一句
  人话唤醒，纠正写进工单历史，并把说法学成别名（SQLite 权威源），下次同类请求直接判对。
- 回复语言跟随用户：中文请求回中文、其它回英文；零字消息按同会话上一条有正文的人消息判定。

### Fixed

- **被 @ 的消息不会再被静默忽略**：模型选 `ignore` 时由代码改成建单（`orchestrator_route`），带审计标记
  `acceptedAddressed`；机器人（Source 的 `bots` 名单，按 id 与别名双重匹配）仍可忽略。
- **确认语不再超 IM 词数上限**：长中文请求会被截到 100 词并以 `…` 收尾——此前会让飞书投递永久失败。
- 纯提及、纯空白、无正文的消息不再建出空标题工单，改为回一句 decline。
- 纠正通知同样受词数约束（此前 40 字以上的项目名会让通知永远投不出去）。
- 索引在「配置的根不存在」时保留旧快照，不再静默清空；持久化文件里的坏条目逐条丢弃并报原因。
- 清理工作树时先判定目录身份，避免删掉**别的项目**的工作树。

### Changed

- `executor.prepare` 的约定变了：有项目的工单由引擎先建工作树，`prepare` 在其后运行、可用于装依赖。
  **照抄旧文档里 `git worktree add` 的部署必须删掉那一步**，否则会 `already exists` 失败。

## 0.0.36 — 2026-11-27

### Fixed

- **取消工单后没有任何回音**：真机事故——人在群里派工单、worker 提问、人回「取消这个需求吧」，工单以 `dropped` 结束但群里一条消息都没有。
  引擎现在在 `dropped` 结束时补一条通知（起始会话、幂等、引 summary 首行、语言跟随请求），并收窄主会话的 `orchestrator_reply`
  描述：dropped 的结束已经说过，除非有实质不同的信息否则不要再发；worker 侧不再被要求做它没有能力做的事。

- **停机时在跑的工单没人管**：正常退出只走重启后的 `resume()`，停机路径没有处理，用户看到的是消息发出去了、没有下文。
  现在停机即把仍在跑的 assignment 标为中断，在工单起始会话回一条通知（内容：被主机重启打断、本次没有产出、重启后自动继续、
  需要停止就回复「取消」），并对已提问的工单补发一次该问题（幂等，重启多次也只到人一次）。见 PR #2。
- **执行器读不到 profile 配置**：`worker-mcp` 用 `process.env.DSH_PROFILE_DIR` 取 profile，而守护进程托管的 host
  没有这个变量 —— 面板列得出 7 个 MCP、worker 一个都挂不上，还每次会话新增 7 条假错误。改用 `installedProfileDir()`
  （从包自身安装位置推断），与面板路由同一口径。
- **执行器提示词承诺它没有的 MCP 能力**：DSH 的 systemPrompt 同名段按「最近作用域」继承，profile 全局挂的 mcp-client 段
  被每个 Session 继承，而工具不落到 worker。现在在 worker 作用域遮蔽这些段（worker 自己挂上的不遮蔽），主会话不受影响。
- **挂载失败静默**：插件/MCP 挂不上只写日志。现在记入执行页，含原因、失败次数与相对时间；`command-missing` /
  `unavailable` / `refused` 三态区分「命令不在这台机器或 Host 的 PATH 上」「激活了但没有工具」「被拒」。
- **脱敏**：失败原因里的凭据（URL query/userinfo/fragment、`Authorization`、`--api-key`、`key=value`、JSON 形态）
  在写日志与上屏前统一替换，日志与面板同源。
- 文案插值 bug：`{{count}}` 写成 `{count}`，面板显示成「已过滤 {1} 个」。

## 0.0.35 — 2026-11-26

### Fixed

- 答案投给了线程上所有工单：上一版只放开了「歧义」闸，投递仍遍历每个跟帖工单。现在只投给提问的那一张，并补测试。

## 0.0.34 — 2026-11-26

### Fixed

- 未 @ 的回答到不了工单：线程上挂着多张工单时，未 @ 的人消息被判「有歧义」挂起交给评估，评估再忽略它。
  现在若线程上恰有一张工单在等你回答，消息直接投给它。

## 0.0.33 — 2026-11-26

### Fixed

- 启动/关闭窗口内到达的消息被永久丢弃：`source_not_installed` 被当作终态过滤。该 reason 是窗口不是判断，
  现在把消息交还 Source（`SourceNotReady`），轮询不推进游标、下次重投。

## 0.0.32 — 2026-11-26

### Fixed

- MCP 行存的是绝对命令路径，升级搬迁后指向不存在的文件，服务器静默起不来。设置列表现在标出「命令不存在」。

## 0.0.31 — 2026-11-26

### Changed

- 路由工具的描述明确：被 @ 的消息是请求，`ignore` 只用于未 @ 的消息。

## 0.0.30 — 2026-11-26

### Added

- 执行器能读别的会话：worker preset 带上会话查询工具（`session_search` / `session_trace` / `session_event_read`）。

## 0.0.29 — 2026-11-26

### Fixed

- 全选会把本插件自己挂进执行器（等于在 worker 里再起一个编排器、去锁同一个 stateDir）。现在从可选项过滤并说明原因。

## 0.0.28 — 2026-11-26

### Fixed

- 通过反向代理访问面板全部 403：管理路由把 Host 硬编码为回环地址。改为与宿主一致的同源判定
  （回环不看端口；有 Origin 时必须与所服务 Host 一致），认证在 handler 之前已完成。

## 0.0.23 — 2026-11-26

### Fixed

- 插件列表混进残留备份目录（`dsh-genui.bak-0.10.0` 等）。要求清单里的名字与目录名一致。

## 0.0.22 — 2026-11-26

### Fixed

- 两个空列表共用一句提示，MCP 那个说「先装插件」，而 MCP 来自 `cordis.patch.yml` 的 `mcp-client` 行。

## 0.0.21 — 2026-11-26

### Fixed

- 两个列表都是空的：宿主进程只导出 `DSH_HOME`、没有 `DSH_PROFILE_DIR`；扫描 `node_modules` 时跳过 `@scope/` 子包。

## 0.0.20 — 2026-11-26

### Changed

- 执行器的两个集成设置改成可选列表（带全选），插件显示版本与描述，MCP 显示传输与端点（不显示含 key 的查询串）。

## 0.0.19 — 2026-11-26

### Added

- 按名单把**整个插件**挂进执行器会话（不只是 MCP 配置）：插件自带 MCP、服务与后台工作，挂在哪个 ctx 就作用于哪个 ctx。

## 0.0.17 — 2026-11-26

### Added

- 「执行器可用的 MCP」：设置只存 serverName，传输与凭据留在 profile，公开包里没有地址。

### Fixed

- profile 组合文件解析失败时静默返回空列表，改为明确报错。

## 0.0.16 — 2026-11-26

### Fixed

- 讨论消息的「差点抵达」工单记在模型里（`TriggerDisposition.deferred`），便于判断归属。

## 0.0.15 — 2026-11-26

### Added

- 群可配置「每条 @ 新建工单」：`ScopeResult.fresh` 让被 @ 的消息成为独立请求，而不是并进已有工单。

## 0.0.14 — 2026-11-26

### Added

- 婉拒（`decline`）：明确不做某请求时，在提出请求的会话回一句理由，不需要工单，幂等只发一次。

## 0.0.11 — 2026-11-26

### Added

- 通道健康按能力解耦：`dws` 收、回帖机器人发，谁通了都不影响其它功能。

## 0.0.9 — 2026-11-26

### Fixed

- 不再要求手填 conversationId（群名自动刷新）；`choose` 字段在标签为空时不退化成手填输入框。

## 0.0.7 — 2026-11-26

### Fixed

- 后续轮次再次回复同一段文字被当作重复丢弃：回复 id 带上 attempt（assignment）标识。

## 0.0.4 — 2026-11-26

### Changed

- 群机器人只需 token（加签）。

## 0.0.2 — 2026-11-25

### Changed

- 改为 GitHub Release + OIDC 发布（Trusted Publishing），无需 token。
