# TODO — what is left, and why it matters

状态：每项完成后在标题后加 `— DONE (<commit>)`，不要删条目。
最后更新：2026-11-27 00:34

## 已完成（留档，防止被当成未做）

- **启动窗口的消息被永久丢弃** — `source_not_installed` 从终态改为可重试（0.0.33）。
- **未 @ 的人回复到不了工单** — 线程上恰有一张工单在等你回答时直接投给它（0.0.34）。
- **答案被投给所有跟帖工单** — 只投提问那张，含测试（0.0.35）。
- **MCP 命令路径失效静默** — 设置列表标出「命令不存在」；本机 dbx 路径已修（0.0.32）。
- **执行器可挂任意插件 / MCP** — 设置里两张带全选的列表（0.0.20–0.0.23）。

## P0 — 生命周期

### 1. 关闭前把在跑的工单标为中断并回帖 — DONE (ff656cc) — DONE (8d4ec01)

正常退出（SIGTERM/停止）时，`running` 的 assignment 应被标为中断，并在原会话回一句原因。
现在只有重启后的 `resume()` 处理，正常退出这条路径没人管，用户看到的是「消息发出去了，没下文」。

判据：构造 running assignment → 触发关闭 → 断言状态与回帖各一次（幂等）。

### 2. 重启后对 `blocked` + 有问题的工单补发问题 — DONE (ff656cc) — DONE (8d4ec01)

`resume()` 里 `settled` 分支（报告是 blocked/ready 且有 attention）会保留会话但**不再发任何东西**，
于是 worker 提出的问题永远到不了人（今晚 `93b99a66` 就是这样）。

选定语义：**补发一次**（幂等，按 attention id 派生出站 id），而不是标中断——问题本身是有效成果。

判据：构造「有 attention、出站无对应记录」→ 启动 → 断言补发一条且只发一条。

## P1 — 可见性与验证

### 3. 挂载失败暴露到面板 — DONE (01080a2)

执行器挂插件/MCP 失败目前只在日志（`superagent worker plugin … could not be mounted`）。
应记入健康项或工单卡片，让人在选择处看到「这个没挂上」。

### 4. 真机验证三件事

- `@` 了就该建单（0.0.31 只改了工具描述，未验证）
- 婉拒 `decline` 端到端可达（0.0.14 起有字段，从未成功收到过）
- 未 @ 的回复能到工单（0.0.34/0.0.35，需重启+人工发一句）

## P2 — 执行器能力对等

### 5. worker 能力改为黑名单 + 运行时自动挂载

现状：worker preset 是上游手写的 23 行，天然会漏（今晚已漏两次：MCP、会话查询）。
目标：执行器 = 最小核心 + profile 的工具类插件全集 − 排除表（等人工/本插件自身/客户端 UI）。

### 6. 清理 worker 提示词里指向不存在工具的段落

worker 系统提示里出现过「MCP resource servers … list_mcp_resources」与 `mcp__github__*`，
而它的工具集里没有这些。挂载能力补齐后应复查该段落是否名副其实。

## 已完成 — 项目感知执行（docs/009，0.0.38–0.0.42 全部落地并真机验证）

**2026-11-30 真机验收通过**：一条群消息 → 一次执行 → 认对项目 → 会话在项目根 → 写入在该项目
`.worktrees/` → 旧中立目录不被重建 → 跑完工作树保留 → 路径与配置写法一致；设置页有文件夹选择器。

下面两条接缝已随 #10/#12/#14/#16 收口，保留记录备查。

- ~~**合并后必须接线的一处**~~（已接：`readLearnedProjects` 注入 `ProjectIndex`）：#5 的 `ProjectIndexOptions.learned` 是可选注入、生产装配点没人传；
  #7 提供 `readLearnedProjects()`。两条合并后要在 Runtime 组装 `ProjectIndex` 处注入 adapter，否则人工纠正学到的别名永远不生效。
- ~~**#7 的「唯一项目才执行」暂用子串校验**~~（已改：`resolveProject` 唯一解析点）（索引不在它的分支上）。#5 合入后改成调用 `resolveProject`，让 `basis` 与别名解析统一。
  接上 resolver 时**必须一次性清理已写错的别名行**（短语不是项目名、或恰好遮蔽了更长的项目名，例如 `shop` 盖住 `shop-uni`），
  并同步删掉 `project-corrected` marker，否则同一条消息无法重新教一遍。同一处把 `recordedProject` 的鸭子类型读法
  （`'project' in ticket`）换成 `Ticket.project` 的字段读法。
- ~~面板卡片尚不渲染 `projectCorrections`~~（已补 `ticketSummary` 投影）（`src/app/cards.ts` 不在 #7 文件域），歧义目前只体现在工具结果与库里。

## 已知边界（接受，不再当缺陷）

- **取消之后可能多说一句**：主会话若在通知已送达后才发 result，撤回不了。已把「被鼓励」降为「忽略一句明确指示」；
  要零残留需给 relay 加「已被通知」事实字段（`src/app/notices.ts`），出现再补。
- **`answered` 抑制**：报告之后到达的任何人的消息都被视为在回答，因此重启不再补发该问题。有界（消息仍投给 worker、
  worker 可再问、面板保留 attention），最坏需「问题从未发出 + 之后来了无关人消息」同时成立。
- **失败记录是进程级**：按 `kind:name` 归一，另一个 worker 之后挂成功会清掉前一个的失败；面板表达「本进程最近一次尝试」。
- **`failOnStartupError: true` 的行**：回滚后仍算「已挂载」用于提示词遮蔽。
- **语言判定两份**：`src/core/replies.ts` 内联一份、`src/infra/text.ts` 一份（PR #2 引入）；core 不 import infra，
  合并后需补 parity 测试或把谓词下沉到 core 由 infra re-export。
