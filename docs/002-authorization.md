# 002 Authorization

Authorization determines who may start work and what that work may include. This document builds on [001 Domain model](001-domain.md).

The host enforces allowed lists, rules and Mandates. Messages, comments and quoted documents are inputs to a decision; they cannot change those permissions.

## The gate a message passes first

A Source hands every message to `Runtime.receive`, and one check runs there before the Policy judges anything: the automation rules of `executor.routines`. A rule whose conversation, sender and pattern match takes the message, runs its command, reports the result into the conversation the rule names, and records the run under the rule's own number. That message never reaches the Engine, so it starts no Eval, no Ticket and no Assignment, and no rule can be granted or withheld authority by the Policy.

The rule matches on the conversation and the message body, never on whether the message addresses the bot: a report posted in a group without mentioning the agent is exactly what these rules are for. Only a person's message is matched — a bot's message, or the agent's own report read back from the group, is left to the Policy's bot rules, so a rule can never answer itself.

Everything the check does not take continues unchanged to the two paths below, which is why a rule must be narrow enough to mean what it says: a message that both asks for work and fits a rule belongs to the rule.

A rule that states `confirm` runs its first command, reports what it printed below one summary line, and then waits. A line the command starts with `[copy] ` is published alone in a code fence, right below that summary, without the prefix, so a person can copy it in one tap; consecutive `label: value` lines become one two-column table — the label is 1 to 20 characters before the first `:` or `：`, a run stops at any other line and at twenty rows — and every other line stays a paragraph of its own. Nothing in the body is quoted: a quote collapses into one block in the chat, and a table or a paragraph keeps the lines and the `====` rules as written. The body is cut at a line boundary, with `…` when something was dropped, and three backticks inside it become full-width so only the report's own fences remain. A command that prints no `[copy] ` line gets no first fence at all, and a failure is laid out the same way. A run stays `pending` for `ttlHours` (24 by default), and the report ends with one line and, in a fence of its own, the instruction to reply with: the run's token, `#r3f9`, which names that run and no other, so a person copies it whole and needs no rule name and no number. A reply may carry the changes to apply after the token, as in `#r3f9 daogou改为120，api-shop 30`; the confirmation command reads them from `ROUTINE_CONFIRM_TEXT`, empty when the reply only quotes the token, and the report then adds one line, `按你的调整：…`, quoting what the person wrote. A confirmation that ran says so in its summary — `#3 已确认执行（退出码 0）`, not `执行成功` — and never offers a copy line: the script prints `已写入：…` with the values it applied, and a `[copy] ` line an older script still prints there is ordinary text, because the plan it names is already written. A confirmation accepts the whole plan: the command writes every value it is responsible for, using the person's words where they named one and its own algorithm where they did not; the plugin passes the words through and never reads them. The older form still works — `<keyword> #3` or `<keyword> <rule name> #3`, with the space optional, or the bare keyword while exactly one run waits — and a token is read before it. A token that names no waiting run is answered, never ignored: `#r3f9 这条已经处理过或已过期。` A number is unique within its rule and is never reused; past its deadline the run is `expired` and every later confirmation of it is refused without running anything.

Only the person who started a run confirms it, whether the reply quotes the token or the older number. The run records the IDs its message's sender is known by, and a confirmation from anyone else changes nothing: no command runs, the run keeps waiting, the group is told who may confirm it, and the attempt is logged. A rule may list `confirmers`, further IDs allowed beside the initiator, which the panel does not offer because the default is the initiator alone; the refusal names them beside the initiator, by ID, because a run records no name for them. A rule's `when.sender` names one of those platform IDs, never a display name: a person can change a nickname, and a rule matching one would answer whoever takes it next. `when.matches` is a regular expression of at most 200 characters. No quantifier may wrap a group that holds a quantifier or an alternation — `(a+)+` and `(a|a)+` are refused — and one expression may hold at most three unbounded quantifiers outside its groups, so `a*a*a*a*b` is refused while `\d{2,4}-\d{2,4}` and `^\s*\w+\s*$` stay acceptable; a bounded range does not count. These are refused because the pattern runs on the message path, where one expression that backtracks would block every Source and every turn instead of failing one match.

A rule's command runs in a minimal environment: `PATH`, `HOME`, `LANG`, `TZ`, `TMPDIR`, `USER` and the `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` variables in either case, and none of the orchestrator's other settings, so a report cannot carry a credential by echoing one into the group. A command that needs a credential reads it from a file, such as `~/.nevis/token`.

A command's timeout and the orchestrator's shutdown signal its whole process group, so a pipeline's children stop with the shell. A platform without process groups gets the shell alone: `process.kill(-pid)` is POSIX, and the fallback signals only the shell, which leaves that command's children running.

The pattern checks decide what may be saved, not what a saved pattern does: a match that takes longer than 100ms is still possible, so every match is timed, and a rule whose match exceeds that is disabled — its message is treated as no match, and the health entry names the rule and the time. The threshold is a constant, `SLOW_MATCH_MS` in `src/app/routines.ts`. The disabling belongs to the expression that was slow: saving a different expression for the same rule re-enables it, without restarting the process.

A refusal is answered once per person per run per minute: later attempts by the same person are only logged, so no member of the group can flood it by repeating a confirmation. The run itself is untouched by any of those attempts.

The check on a confirmation's initiator is fail-closed. A run recorded before this rule existed carries no initiator, so nobody can confirm it: it stays `pending` until it expires, and the group's answer says only the initiator may confirm it. Send the request again as a new message to get a run that names you.

## Two paths for a Trigger

### Eval: deciding whether to start work

The Source records whether a message addresses the agent: `mention` for a mention of the bot or agent account, and `direct` for a direct message. The gate checks the sender and the Source's Policy:

- An allowed person who addresses the agent makes an explicit request.
- A person's follow-up on a Thread with Tickets follows the rules below.
- Other human messages use the admission table for their receiving scope.
- A bot on the Source's bot list can produce an inferred candidate, never an explicit request. Other bots are not admitted.

### Subscriptions: continuing existing work

Every message on a subscribed Thread reaches its subscribed Tickets as context, including messages from bots and CI. This delivery bypasses the gate and grants no new authority. Each Ticket remains limited by its Mandate.

A person's message on a Ticket's own Thread belongs to that Ticket's Executor to decide. The same applies when the main Session attaches a message to a Ticket. While an Executor owns the message, it takes no Eval and gets no Decision. Each Executor either handles the request within its Ticket's scope or hands it back for routing elsewhere.

Ownership continues while the Ticket is live, even if a person removes its Subscription. It also covers an ended Ticket that was not stopped by a person and has the message waiting to resume it.

The main Session receives a follow-up notice. While an Executor owns the message, the main Session may only stop work on the person's request; accept, attach, ignore and requeue are refused. A stop still passes through the gate with the follow-up strength described below.

A person who says the ticket's project is wrong is asking for that stop and for what they said to be recorded. `orchestrator_ticket_project_correct` is that stop plus the record: it passes the same gate as a stop, appends what they named without rewriting the project the ticket ran in, ends the ticket as `stopped` by a person, and teaches the project index that phrase as an alias, so the next request of that kind resolves to the project they named. That outcome is what keeps it stopped, because an end by its Executor (`dropped`) leaves the ticket resumable by the next message, and a resumed ticket keeps the Session whose working directory is the project the person just rejected.

### Handing back and releasing follow-ups

An Executor hands a message back once when it asks for work beyond the Ticket's scope or belongs to another Ticket. The Ticket keeps its Subscription. If an attached Thread is unrelated, the Executor hands back the messages it owns there.

A message goes to a fresh Eval only after no Ticket still owns it. Its candidate includes the Executors' reasons. The gate judges it as an ordinary message on that Thread, and the main Session can accept it, attach it elsewhere or ignore it. Handing back a message the Ticket did not own, such as a bot message or one a person already sent to Eval, queues nothing.

When a Ticket ends, it releases follow-ups its Executor did not read or take up. These include messages never delivered to the Executor and messages delivered after its last Report or turn end, provided it neither acknowledged, answered nor handed them back. Each released message goes to Eval when no other Ticket owns it. A stop ends only the stopped Ticket's work.

A stopped Ticket does not send its stop message to Eval again unless another Ticket handed it back. The main Session that stopped it may accept the rest of the message as new work.

A person can send an owned follow-up to Eval from the panel. If the main Session then attaches it back to a live Ticket, the Executor receives it again. The panel also offers re-evaluation when no effective judgement covers the message.

### Context-only subscriptions

An Executor can follow a related Thread, such as another Issue or pull request, for context. Its messages reach the Ticket but grant no authority or follow-up strength. Human messages there do not resume an ended Ticket unless the main Session attaches a message from that Thread. Notes from the main Session about other work are also context only.

Human messages that reach no Ticket, including Threads whose Tickets were stopped by a person, take the Eval path. Bot messages take that path independently of their delivery to subscribed Tickets.

## Strength

| Strength | Cases |
| --- | --- |
| explicit | A person on the list addresses the agent, or follows up on a Thread that already has a Ticket; a cell of the admission table set to explicit request |
| inferred | A person not on the list follows up on a Thread with a Ticket, unless their cell of the admission table is explicit; a cell of the admission table set to inferred candidate; a message of a bot on the Source's bot list that addresses the agent or arrives where the Source receives every message |
| not admitted | Any other bot's message, everything the admission table ignores, and every inferred case while the accept mode is `off` |

For an unlisted person, an explicit admission cell takes precedence even on a Thread with Tickets and works in every accept mode. Otherwise their follow-up is inferred and is not admitted in `off` mode. Messages on Threads followed only for context use the admission table instead of follow-up strength.

## Admission

Each Source's Policy has an admission table. Its rows are receiving scopes:

- **Feishu:** each configured chat, other chats the bot receives mentions from, and direct messages. Other chats are received only when **其他群** is set to **仅 @** on the Feishu card.
- **GitHub:** new Issues, new pull requests, comments and the default branch's CI.

A row has up to three cells. Each cell decides whether a message becomes an explicit request, an inferred candidate or nothing:

| Cell | Choices | Default |
| --- | --- | --- |
| On the list, not addressing the agent | inferred, ignore | inferred |
| Not on the list, addressing the agent | explicit, inferred, ignore | ignore |
| Not on the list, not addressing the agent | inferred, ignore | ignore |

Cells for unaddressed messages are available only where the Source receives every message, such as a Feishu chat set to **全部消息** or a GitHub scope with its receive-all switch enabled. A CI result has no sender, so its row offers only the last cell. Bot messages use the bot list instead of these cells.

Setting the unlisted-addressed cell to explicit lets anyone in that scope request work by mentioning the agent. This can be useful for a dedicated support chat. Inferred candidates still depend on the accept mode. Follow-ups normally bypass this table, except that an explicit cell still grants explicit strength.

The admission table is part of the Policy version. Weakening a cell does not immediately stop open Tickets accepted under it. It can revoke their Mandates when they are revalidated before resuming.

### Bots and automated reviewers

The host recognizes GitHub Apps, logins ending in `[bot]`, and Feishu bots as bots. A Source can list bots such as `dependabot[bot]` whose messages may become inferred candidates. They must either address the agent or post in a scope that receives every message. They cannot make explicit requests or stop Tickets.

An automated reviewer using an ordinary account counts as a person to the host. Its comments reach subscribed Tickets and generate follow-up notices. Team prompt text must identify such accounts as automated reviewers.

## Routing candidates

The main Session routes explicit candidates with `orchestrator_route`. One call can contain several accept, attach, stop or ignore decisions. Each item is processed independently: a refused item or a missing field does not prevent the others from running.

An inferred candidate normally needs a full assessment. There is one shortcut: if its card clearly touches no enabled rule, such as plain chat or unrelated discussion, the main Session may ignore it directly. The Decision records `ignoredFromCard` to distinguish this from a rule assessment. The main Session reads the enabled rules in its Policy prompt section.

Accepting an inferred candidate otherwise requires an assessment. Direct accept refuses a Trigger that the gate did not admit as explicit, and one exception runs through both paths: a person's message that addressed the agent is accepted by the code even at inferred strength, because the address is the authority to open its Ticket, not the rule assessment (`audit.acceptedAddressed`, `docs/007`).

## Accept mode and rules

The accept mode is part of the Policy:

| Mode | Effect |
| --- | --- |
| `off` | Nothing inferred becomes a candidate, such as an unaddressed message, a bot's message or the follow-up of a person not on the list |
| `observe` (default) | Inferred candidates are assessed; a positive assessment is recorded as ignore marked "would accept", and nothing is accepted |
| `auto` | A positive assessment of an inferred candidate accepts it |

Explicit requests work in every mode. Start in `observe` and switch to `auto` after reviewing the recorded Decisions. Each assessment judges every enabled rule exactly once, whether it matches or not. A proactive accept requires at least one matching rule.

Each rule describes a kind of proactive work. The Ticket's Mandate records the matched rules, and its Executor receives their names and instructions.

The built-in rules cover copy fixes, visual fixes and repository management. Repository management covers actions on a repository itself: members and their permission roles, branch and tag protection, webhooks, repository settings, merge-request templates, CI configuration, releases and tags. Its rule matches an explicit request for such an action even when it produces no code diff, so a request to add a member is assessed as work instead of being turned away as “not a code change”. A read-only question about a repository is not a request, and an action the agent cannot complete still matches: the Executor attempts it and names the missing tool, token or role in its report.

A saved rule set belongs to its operator: an upgrade keeps the rules it stores, so a new built-in rule reaches a new Policy or one where the operator adds it, not an installation whose rules were saved before it existed. The rule block lists each built-in rule the saved set lacks, with **Enable** to append it to the draft unchanged and save it; a rule the operator removes is offered there again.

For that Ticket, a rule's process and communication requirements override the defaults. A silence rule can suppress an acknowledgement; a review rule can name the required reviewer and approval before merge. Requirements that apply to every Ticket belong in team prompt sections instead.

## Reply destination

A Source answers where the request was written, and the DingTalk Source can move that destination per group. `groups[].replyConversationId` names another conversation that receives every reply for requests written in that group; leaving it empty answers in the group itself, which is the default and what every other Source does.

The source group keeps its role: it receives the messages, owns the Thread (`dingtalk:<group id>`), and supplies the receiving scope the admission table and Mandate revalidation read. Only `channel.address.conversationId` changes, to the reply destination; the Trigger's `meta.conversationId` stays the source group, so the panel, the Thread and `DSH_SUPERAGENT_DINGTALK_CHAT` keep naming where the request came from. The reply body names it too (`来自群 …`), because the destination never read the request and must be able to place it.

A reply destination is a sending target, not a scope. It does not need to be in `groups`, it is never polled, and naming it does not make its messages candidates: the Source's `scope` still listens only to the configured groups and the other-chats switch. Replies to it are allowed even so, because a destination admitted by listening alone would be settled `channelIgnored` and the group that only collects tickets would never hear back. `replyFallback` changes the signer, not the destination: an operator resend goes to the same conversation.

### Thread attribution of a message written in the reply destination

An operator may also listen to the destination group, so that people answer there. Such a message then either answers a Ticket another group opened or is work of its own, and the Source decides before the Engine sees it:

- **Only an unaddressed person's message answers a Ticket.** A message that addresses the agent is a request in its own right and keeps the destination's Thread, where it becomes a candidate or opens a Ticket there; a bot's message is context a Ticket reads from its own Thread.
- **One group must own the destination.** With exactly one group naming it in `replyConversationId`, the Source looks at that group's Thread (`dingtalk:<group id>`) for an open Ticket that would take the message, by the rule Intake applies on arrival: the Ticket that asked a question, or the only open Ticket following the Thread. When one exists, the message takes that Thread, and Intake delivers it to that Ticket as an Input. The Channel still names the conversation it arrived in, so replies answer there.
- **Several groups owning one destination is ambiguity.** Replies arrive there for two or more groups, so no Thread can be chosen from configuration. The message keeps its own Thread and the Source reports a readable note, `… 同时是「…」「…」的回复目标，无法确定这张单属于哪个群 …`, instead of attaching work to a guess.
- **No open Ticket means no rewrite.** The destination's Thread stands, and the message is assessed like any other message written there.

Attribution changes only `trigger.threads`. `channel.address.conversationId`, `channel.thread` and `meta.conversationId` still name the conversation the message arrived in, so a reply goes back to the person who wrote it, and a Ticket's own replies keep going where its configuration sends them.

## Reply identity

A Channel normally speaks as the bot its Source configured, so a reply is never attributed to the operator. When that bot is permanently refused — DingTalk answers `retryable: false`, for example because the robot is not in the group or its RobotCode is wrong — the DingTalk Source may send the same message once more as the operator, when `replyFallback` is `operator` (the default). `replyFallback: never` ends the message as failed instead.

The fallback changes the signer, not the words: the body is the same Markdown and carries no claim about who sent it. The receipt records `deliveredBy` (`bot` or `operator`), and a failed receipt keeps the actionable reason, the server's error code and `trace_id`. A permanent refusal is attempted once and settles as `failed`; transient failures (the network, a timeout, a 5xx, or `retryable: true`) keep the Outbox's retries. The overview coalesces terminal failures by conversation and cause, so a backlog reports one problem rather than one per message.

## Policy version

Rules, accept mode and each Source's Policy form the Policy version. Every Mandate records the version under which it was accepted.

A version change discards running Evals and queues their Triggers again. It also sends a policy-changed Input to each affected live Ticket. The Input explains whether:

- a matched rule changed, including its new text, or no longer applies;
- the requester may no longer start work; or
- proactive work is no longer accepted, for example because the mode changed from `auto`.

Unaffected Tickets receive no notice. The change does not immediately revoke live Tickets' Mandates.

Source configuration is separate from Policy. It controls what enters the system: which chats are read and whether a scope receives all messages or only mentions. A Mandate records its Source and receiving scope. Resuming needs the Source to still listen to the Thread, but does not require it to still receive every message there.

Replies wait while their Source is off. They are dropped if the Source no longer listens to their destination.

A condition on what the Executor may do with its own result, such as when it may merge, does not decide who may authorize work. It is part of the agent's instructions, not of the Policy.

## Resume and stop

An ended Ticket keeps its Mandate. A person's message on one of its own Threads can resume the same work without a new Eval or Decision, regardless of who sent it. Bots and CI do not wake ended Tickets. The Executor decides whether the request fits the scope and ends the round if it does not.

Only three operations change a Mandate: accept creates it, a person's stop withdraws it, and failed revalidation revokes it. A Ticket stopped by a person stays ended and receives nothing more. Work requested there needs a new accept.

### Revalidation before resume

The Source must still listen to the original Thread. The remaining checks depend on the Mandate's basis:

- An explicit follow-up Mandate passes.
- An inferred Mandate needs `auto` mode and its matched rules still enabled.
- A Mandate admitted by a table cell must still receive at least its original strength under today's table and sender membership. Removing a sender from the list can therefore revoke a Mandate accepted through the listed-sender cell.
- A bot's Mandate requires that bot to remain on the Source's bot list. Inferred table and bot Mandates also need `auto` mode and enabled matched rules.
- Other Mandates require the sender to remain on the Source's allowed list.

If revalidation fails, the Ticket stays ended and takes none of its waiting messages. Each message is treated as having reached no Ticket; if no other Ticket owns it, it goes to Eval. The main Session is not told it reached a worker. This also applies after a processing pause. Attaching to the Ticket is refused, and further work requires a new accept.

- **A person saying "stop" in a Thread is an ordinary Trigger,** and Eval decides stop. An Executor cannot declare that a person asked it to stop.
- **Stop in the panel is a command.** It acts on the Ticket directly and is recorded as a manual stop.
- **Waiting conditions belong to Sources.** A condition such as "no assignee for N hours" would be a Source that waits and checks again itself; Eval never waits.

## When Eval does not finish

The time limit starts when the candidate reaches the main Session. Time spent waiting for delivery does not count, and an undelivered candidate never expires.

An expired Eval queues its Triggers for another attempt. After two consecutive retries, the third expiry records `unavailable`. An assessment failure also records `unavailable`; a later Trigger can start a new Eval. A Policy change or a decision made against an outdated Policy records `unavailable` and immediately queues the batch under the current version.

The `evals` health entry reports unresolved unavailable Decisions from the last hour. `scripts/dsh-superagent status` includes that error.

The panel asks for human attention only when the unavailable Decision is less than 24 hours old, is still the latest Decision on its Thread, has not been dismissed, and the Thread is neither queued nor evaluating. A person can evaluate the Trigger again or dismiss the problem.
