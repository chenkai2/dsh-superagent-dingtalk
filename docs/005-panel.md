# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

A Ticket card marks the project its Executor works in and how code resolved that project, at three strengths a person can tell apart: **named** when the message itself named it, **indexed** when the project index resolved the name, and **alias** when an alias table entry matched. Code computes that basis, and a (?) beside the name says what each one means. When a person said the project was wrong, the card also shows **Corrected: A → B**, or **Corrected to B** when the Ticket had recorded no project to name as `from`; the record is append-only, so a repeated mistake stays visible. These fields reach the card only through the Ticket summary projection, which the project-scoped execution work has not extended yet, so a card shows them once that projection carries them.

The Execution page ends with the project index dispatch reads: when it was generated, how many projects the work root holds, and what changed since the previous snapshot. A change names the repositories that appeared or disappeared, and separately the checkouts the scan newly skips or no longer skips, because a scan that stops reading a directory is how a permission or corruption problem first shows. The directories the scan skipped now are listed with the host's reason, and so is a failed generation. **Refresh index** asks the host to generate it again. The index records facts only and is generated in the background, so the page never compares a project count with a directory count.

Four states are kept apart rather than shown as zero. A host before its first scan is **Generating the index**, with no count and no difference. A host that answers with nothing to count shows an em dash rather than zero. A snapshot with no earlier one to compare against says it is the **first snapshot**: a restarted host reports no previous snapshot, and silence there would hide the shrinkage this page exists to show. A read that fails says why in place of the numbers, and a read that fails after one succeeded keeps the earlier payload marked **Last read** with its time, because numbers from an older snapshot are not current ones.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced. The DingTalk card adds an **Automation** sub-page beside its form.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. The rule block also lists the built-in rules this saved Policy lacks, each with **Enable** to add it to the draft. Each Source tab contains its allowed list, membership sync, admission table and bot list. The allowed list and the bot list offer candidates instead of asking for an ID: opening the ID cell lists the people and robots recent messages named, typing a name searches the Source's own directory, and a typed ID is still accepted for anyone neither route finds. A candidate is never just a name: it reads `陈凯 · 钉钉ID …YLhmt · 员工ID 11561 · 部门 运营研发部`, so two people of one name differ by the ID's form, its tail, the staff ID and the department the directory names (its organization path is in the tooltip). The department is read only where it decides something: two candidates whose names are written the same way are looked up together, in one directory call per list rather than one per person, so a list of distinct names costs nothing and stays instant. Typing a name searches the directory, and then the whole answer carries departments, because that is a question you asked it. A person a message only named by their open ID is looked up by name once, and what that finds is kept, so a list fills in over a few openings rather than in one. Choosing a candidate also fills the row's name and shows it as text, so a person nobody typed is never typed twice; a row whose ID resolves to nobody keeps a field for the label of one's own, and clearing the ID clears that name with it. One person reported under several ID forms is one candidate, saved under the plainest form a later message will match, and a row that can only hold the encrypted `$:LWCP_v1:$…` form says so, because no later message can be matched to it. A directory that cannot answer says so in place, and the typed ID remains the route that always works. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command. **Choose a folder** beside the directory root opens a read-only picker: one directory's subdirectories at a time, its path above them, and Up one level, so a path nobody should type from memory can be reached. **Use this folder** fills the field and does not save it, so the ordinary save still confirms the change. A directory that is empty, cannot be read, or holds more subdirectories than the host lists says so in place, and a path that cannot be read keeps Up one level usable so a person can leave a directory that is gone.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

### DingTalk automation

The DingTalk card in Sources has two sub-pages: **Connection** is the Source's own form, and **Automation** is the rules that run a command when a message matches.

A rule names the group it watches and, optionally, a sender and a regular expression for the message text; it holds the command to run, the standard input that command receives, its timeout, the group the result goes to, and an optional confirmation. Each rule is one foldable card: its head carries the name, the switch and the delete button, and its body carries the condition, the run, the report group and the confirmation. Both group fields offer the names the Source's group list recorded and still accept a typed conversation id; **Refresh groups** reads that list again. A regular expression no message can match is reported on the field itself, and the save is refused until it is fixed. A rule being added starts expanded and unnamed; a saved one starts folded. The rules are saved with the Executor block, which is the same save, draft and history mechanism as the other settings blocks.

The page states three limits a person must read before writing a rule, because a rule runs code and reaches a chat: commands run as the user of this machine and can read and write that user's files and credentials; the run command should be read-only or a dry run, with writes in the confirmation command; and the confirmation command runs only after a person replies 「确认 #编号」 in the report group.

The run records below the rules list the newest first: id, rule, state as a badge, start time and summary. A failed run opens its error in place. A host that does not serve the records says so instead of showing an empty history, because no runs and an endpoint that is absent are different facts.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
