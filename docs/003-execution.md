# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. A Ticket with a Project starts that Session in the Project's own main copy, so the worker reads the whole Project, and works in `<project.path>/.worktrees/<name>` (`execution.writeRoot`), which is the only place its writes belong; a Ticket without a Project keeps one directory under `<stateDir>/worktrees`, which is both, and a Ticket's checkout is never the operator's.

A worker Session belongs to a directory, not to an id: it is reused only while the directory it was created in is the Ticket's `execution.directory`, compared with the file system's own resolution so two spellings of one place count as one. DSH fixes a Session's working directory at creation, so a Session created anywhere else is never resumed: the launch records the next `execution.sessionEpoch`, its id carries that number, and a Session of its own is created in the current directory. The old Session keeps its own directory and can still be opened. The directory is the test rather than the epoch, because an epoch only moves when this version moves the directory: a Ticket whose move happened under a version that recorded no epoch kept its id, and only the Session's own directory can say that the id no longer matches.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

A stop marks each Assignment whose worker was still on it as interrupted, the way a restart does, and queues one notice in the conversation its Ticket started in: the run was interrupted with no result, the work continues after the restart, and the person may ask for it to stop. That request is an ordinary message the worker receives, not a command: the main Session decides a stop as it decides any other. The notice waits in the outbox and leaves with the next start, because a stop stops the effect queue before the Executor. An Assignment whose latest Report is `waiting`, `ready`, `blocked` or `failed`, with nothing delivered after it, is left as it is: the person owes the next move. A question the worker asked stays open either way, and a restart asks it again.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, a launch prepares the directory in one order: create the Project's worktree, run the prepare command, then verify the directory.

A Ticket whose Project code resolved (`Ticket.project`) works in a worktree of that Project at `<project.path>/.worktrees/<name>`: `git -C <project.path> worktree add --detach <writeRoot> <project HEAD>`. The hidden directory inside the Project is hidden from that Project's own `git status` by the anchored line `/.worktrees/` in the repository's `info/exclude`, written once and never committed, so the operator's copy stays clean without a tracked file changing. It is detached so the Ticket's work lands only on the `agent/<name>` branch its worker creates; a branch name would also fail whenever the Project's main copy holds it. A path that already is this Project's worktree is reused rather than created again, which both a retry and a prepare command that made it produce.

Creating a worktree heals what an earlier attempt left at the path first: `git worktree prune` clears a registration whose directory is gone, the path is then removed if it exists (a valid worktree and its registration go together; a directory whose `.git` file is gone is no worktree that git can remove, so its files go and the registration is pruned again), and the worktree is added last. All three steps are idempotent, so a retry at the same path succeeds instead of colliding with its own registration.

### The main copy is read-only, and checked

The Session's working directory is the Project's main copy, so a worker can read, search and run read-only commands across the whole Project. Nothing in the file system stops it from writing there: the assignment text says the copy is read-only and that every write belongs in `<project.path>/.worktrees/<name>`, and the check below is what makes that instruction detectable rather than decorative. A worker that writes in the main copy therefore spends the isolation this layout used to give by path alone, and the ticket records it after the fact.

When the worker reports `ready` for a Ticket with a Project, the Executor reads `git -C <project.path> status --porcelain` first. A clean copy passes. A dirty one means the worker wrote where it was told not to, and the report is recorded as `failed` instead, with the changed paths in its summary and on the main Session's notice; the Ticket then waits for a person rather than being completed on work left in the operator's copy.

A worktree that cannot be created fails the Ticket with git's reason, and the worker never starts in an empty directory instead. The same holds for a directory that holds another worktree: it is refused rather than reset, so one Ticket's changes are never mixed into another's or thrown away.

Then the prepare command runs with `sh`, if one is configured, in the parent of the directory it prepares (`<project.path>/.worktrees` or `<stateDir>/worktrees`), with the execution variables of its own Ticket. It has ten minutes to finish. This is a change of contract: a prepare command used to run in the execution root, and one that creates the Ticket's checkout with `git worktree` now finds that the engine already did. Without a prepare command, the Ticket's worktree or, without a Project, an empty directory is the worker's starting point.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

The worktree is verified on every launch, not only when it was created, because one that merely exists may be another Ticket's worktree; with a Project, the Session's own directory is verified too, and must be that Project's checkout. With a Project the check requires that the directory's work tree root is the directory itself and that its repository is the Project's; without one it requires that the directory exists and is no one else's worktree. A Ticket recorded before directories moved keeps the directory in its record and is checked this way; it is never migrated or recomputed, and no project is resolved for it. Resolving one would build a worktree at that frozen path, outside `<stateDir>/worktrees`, where the cleanup never looks.

### Cleaning up a Ticket directory

A Ticket's Session must always have a directory to start in. A launch and a resume both ensure the Ticket's worktree exists before a turn runs, rebuilding a worktree the cleanup removed through the same prune, remove and add path a launch uses, and creating a neutral directory empty; a Project's own main copy is never created, and if it is gone the session fails with that reason instead. Startup reconciles every open Ticket the same way, because a Ticket that never launches again — one waiting for a person, or idle — would otherwise keep a Session pointing at nothing.

Only the directory the Ticket works in now is created. A Ticket that moved to a Project left its neutral `<stateDir>/worktrees/<name>` directory behind, and that path is never restored for it: a Session that still points there must not find a place to run. An empty leftover is removed when a launch or a resume looks, and one holding work is left where it is and logged as a leftover, so the residue is visible and never mistaken for the Ticket's directory.

A Ticket accepted before projects were recorded gets one when it is woken to run again: its own words are resolved once, through the same resolver, and the record keeps the project and a `writeRoot`. Its old directory moves to the Project's main copy only when that directory is one this module owns and holds nothing; otherwise the Ticket keeps the old directory, because whoever worked there would look for that work where it is, and the message it wakes on says that the code is at `writeRoot`. A Ticket that already records a project is never re-resolved.

A move gives the next run a Session of its own: DSH fixes a Session's working directory when it is created, so resuming the old one would run in the path the Ticket left. The move increments `execution.sessionEpoch`, the worker Session id carries it, and every Assignment still running in the old directory is interrupted so the engine starts a fresh one for the new Session. A Ticket that moved before epochs were recorded gets the same treatment on its next launch, because that launch compares the Session's directory with the Ticket's rather than trusting the epoch. The old Session keeps its own directory and can still be opened.

A directory a stored Session still needs is never deleted, whatever the expiry says: DSH keeps Sessions after the Ticket that ran in one ends, and a Session whose directory is gone cannot be opened, from the panel or by recovery. A worktree is kept while any stored Session belongs to its Ticket — the Session ids map back through `sessionEpoch` — and any directory a Session records as its working directory is kept too, which covers a directory no Ticket names any more. The cleanup and the sweep both read the Session store before deciding; when that store cannot be read, nothing is deleted. Deleting such a Session is what releases its worktree, and the expiry rules then apply as usual: disk use follows the Sessions an installation keeps rather than elapsed time, which is why an ended Ticket's worktree usually outlives the Ticket.

A Ticket's directory is removed after the ticket ends, outside the ending transaction: the end runs inside a database transaction, where a file cannot be deleted and a rollback would leave the worktree gone. A launch waits for a cleanup that runs, so a Ticket a person resumed prepares its directory after the removal instead of beside it.

A directory is kept while the Ticket is live, except for `failed` work: a person may still retry it, so its worktree stays for seven days and the retry then starts from a fresh one. A Ticket that ended from a pull request's close keeps its worktree for seven days, and a failed one for seven days too. One that ended with nothing to inspect gives it up at once. Any worktree unused for thirty days goes whatever else says. A directory without a Project is not a worktree and is deleted outright.

Its branches are never deleted, `agent/<name>` among them: it is the root of the Ticket's pull request.

Cleanup runs at startup and every six hours, and a failure is logged and counted on the Executor instance: it never changes a Ticket's outcome. Neither passes touch a directory a stored Session records as its working directory. The startup sweep also removes the registrations of the directories it deleted. It clears only two layers: the direct children of `<stateDir>/worktrees`, and the direct children of a known Project's `.worktrees` directory. A Project's main copy, a directory beside one of those layers, and a registration outside them are the operator's and are left alone; an unregistered directory is removed only when its own `.git` file says it was a ticket worktree.

### The project index

The execution root's repositories are indexed in the background: one entry for each directory directly under the root that holds a `.git` directory or file. A bare repository has no `.git` and is therefore invisible to the scan; a checkout whose `.git` entry makes git report a bare repository, and a submodule, are skipped. Checkouts that share a common directory, such as linked worktrees, become one entry with the main worktree as its representative, so they do not make resolution ambiguous. The index is written to `<stateDir>/projects.json` with each project's name, path, common directory, `remote.origin.url`, HEAD commit, branch and last commit time. A scan reuses a repository's remote and last commit time when its common directory and HEAD did not change; a repository config whose mtime changed makes the next scan read its remote again, so a rename need not wait for HEAD to move. Startup does not wait for it, and a scan that fails keeps the previous snapshot and reports its problem.

The scan costs two git calls per checkout: one for the reference facts and one for `--verify HEAD`, at most eight at a time, each with a 20 s timeout. A warm scan repeats neither the representative choice at a new path nor the enrichment calls. On the development machine the two per-checkout calls came to 442 processes before enrichment, 5.3 s idle and 13–33 s under load; the spread follows machine load rather than the algorithm, and raising the concurrency from 8 to 16 measured no gain, so the limit is not a tuning knob.

`GET /orchestrator/api/projects` reports the last snapshot: its generation time, how many projects it holds, what it skipped and why, any generation problem, whether a scan is running, and how it differs from the snapshot before it. A skip's `why` may quote git's stderr, whose text follows the machine's locale and is not stable text to match exactly. `POST /orchestrator/api/projects/refresh` starts a scan and answers at once with the previous snapshot and `generating: true`; callers poll `GET /orchestrator/api/projects` until it is false.

A request's project is resolved in one place, from a name or alias a model supplied or from the aliases the request text mentions. Code sets the basis: `named` when the original text holds the name or alias, `indexed` when the index matched without the text naming it, and `alias` when the text hit an alias without a supplied name. A name or alias the index does not hold, or more than one match, leaves the project empty; nothing is guessed. `<stateDir>/projects-aliases.json` holds human-maintained aliases and is read only. Aliases learned from human corrections are hints read from their store once that store is wired (TODO.md, P0 — 项目感知执行); until then the learned layer is absent and only the manual table applies. An alias the manual table and the learned layer map to different projects is ambiguous. The main Session reads the index through `orchestrator_projects`, which filters by keyword over name, path, remote and alias.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_PROJECT`, `DSH_SUPERAGENT_PROJECT_PATH` | Executor | The Project's name and the absolute path of its main work copy; both empty when the Ticket has no Project |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory, its Project and its originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends, and the Engine tells the conversation the Ticket started in, in the language of the request, with the first line of the Report's summary: a worker sends nothing itself when it reports, and whether the main Session speaks is a model's choice. A `dropped` Report that a close the Ticket deferred decides ends it as that close did, and the Source's own close notice tells it instead of this line. That line yields to the main Session's own result for the same Assignment, and a result queued after it replaces one still waiting. A person's later message on the Threads resumes the Ticket.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

A Ticket whose worker asked a question asks it again after a restart, where the message that raised it was written: the question is part of what the worker produced, so a restart sends it whether it replaces the Assignment or keeps its Session. A person's message that reached the Ticket after that Report answers the question, whether or not the worker read it yet, so a restart asks nothing then. The id belongs to the question, so a restart reaches the person once however often the plugin starts, and a later answer keeps its place in that conversation.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
