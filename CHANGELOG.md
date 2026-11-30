# Changelog

All notable changes to `@chenkai114/dsh-superagent-dingtalk`. This project publishes from a GitHub Release,
so a version here without a link is one whose release was superseded before publishing.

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