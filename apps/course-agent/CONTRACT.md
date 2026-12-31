# Conversation and sandbox contract

This document describes implementation invariants for maintainers. For configuration, local development, review controls, and deployment checks, see [README.md](README.md).

`Conversation` is the chat Durable Object, extending `AIChatAgent`. It decides when a user may send a message and when a sandbox must stop, back up, or recover. The chat SDK owns message history, response persistence, and browser reconnect replay.

`SandboxTurn` is an in-memory execution helper in the Conversation DO. It owns one turn's setup, cancellation, and output stream. The Conversation DO retains the Codex adapter across normal turns, so finishing a reply does not restart the native process. `CourseSandbox` is a separate DO that owns the container and private process channel. Keeping execution in one helper avoids making the conversation's lifecycle depend on individual native protocol commands.

## Compatibility between releases

PrairieLearn and the Worker deploy separately, normally the Worker first, and a conversation that is active during a Worker deploy keeps the old Durable Object code for up to seven hours. Rolling back either side also pairs it with the other side's newer release. Each side must therefore work with the other side's previous and next releases:

- Data that crosses between them uses `z.object` schemas, which strip fields the reader does not know. A new field is optional, and a field one side can't trust from an older release uses `.optional().catch(undefined)`. Model tool arguments stay strict, because their JSON Schema tells the model which fields exist, so the Worker's requests that carry them (`courseDataQuerySchema`, `NavigationTargetSchema`, and the `migrate_assessment_allow_access` body) still need PrairieLearn to accept a new field first.
- Stripping is only safe for a field the reader may ignore. Removing or renaming a field, changing what one means, or adding one the reader must not ignore (such as a usage counter that is billed) needs the reader deployed first.
- A side does not call a route or send a new kind of value (a new union variant, a larger limit) until the other side's deployed release accepts it. Gate the new behavior on something the other side sends, as the page catalog gates `offer_page`, or ship the receiving side in an earlier release.
- A Worker route that calls a new Durable Object method must handle a Durable Object still running the previous release. A second Worker deploy within seven hours can leave an active Durable Object two releases behind, so don't ship the second half of a two-release change sooner than that.

A change that cannot meet these says so in its pull request, with the order in which to deploy each side.

## State ownership

The conversation's private `conversation` storage record is authoritative. It contains lifecycle, course source/model configuration, sandbox and native thread IDs, the latest committed checkpoint reference, the current deadline, and the review whose result the agent has not yet received. Updates synchronously save a replacement record before publishing status, `deadlineAt` (an ISO timestamp or `null`), `workingSince` (when the current turn started, an ISO timestamp, or `null` while no turn is under way), and the review ID to browsers through SDK state. SDK public state is a projection, republished on wake; it is not a second source of lifecycle decisions. Chat history displays reviews but holds none of their state.

Each review fact has one owner. The DO owns the request, its snapshot, the decision, the result, and whether the agent has received it. PrairieLearn owns the editor job that saves approved changes. The Codex thread is a cache of the conversation that the DO can resume, not a record the DO reconciles against.

Active execution handles and SDK completion promises exist only in memory. An unfinished turn cannot be reconstructed from those handles after a restart. Stable wake states are `offline`, `waiting_for_user`, and `blocked`; interrupted operations become blocked without resubmitting the prompt.

The private `destroying` phase means that a replacement checkpoint has been committed and only container destruction remains. Browsers see `suspending`. A wake during this phase requires cleanup recovery, not another backup of potentially unavailable files.

## Operations

| Operation           | Success means                                                                                                                                                                                                             | Failure handling                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Prepare             | Container started with restricted outbound access; local snapshot unpacked, repository restored from its cached copy or cloned, or checkpoint restored; Codex configuration and permissions applied. No prompt submitted. | Discard incomplete startup on explicit Resume, preserving the committed checkpoint.                                  |
| Start/resume thread | Native thread ID returned; saved once Codex accepts the turn's input, because Codex persists a new thread only then.                                                                                                      | Treat as setup failure for a new sandbox, or runtime failure for an existing one.                                    |
| Execute             | New input submitted once; native output translated to SDK chunks; normal stream completion preserves the running session for follow-up input.                                                                             | Preserve output already recorded by the SDK and require explicit recovery. Never retry uncertain submission.         |
| Steer               | A message added to the active native turn; chat shows it once the agent reads it, and the turn and its tools keep running.                                                                                                | A refusal records nothing and is reported to the caller. Never retry uncertain submission.                           |
| Stop                | Pending submission prevented, or execution interrupted and processes verified stopped.                                                                                                                                    | An interrupt acknowledgment alone is insufficient; fall back to stopping processes. Failed cleanup blocks admission. |
| Backup              | Writers stopped; a new archive created and its reference returned.                                                                                                                                                        | Retain the live sandbox and previous committed reference for explicit recovery.                                      |
| Destroy             | Container removed.                                                                                                                                                                                                        | Retain the sandbox identity and committed replacement checkpoint for cleanup retry.                                  |
| Delete backup       | The specified obsolete archive removed.                                                                                                                                                                                   | Retry independently; this does not change the current checkpoint.                                                    |

## Admission and completion

A conversation in `offline` or `waiting_for_user` accepts a new prompt unless a pending review blocks it. A running turn accepts messages as described in [Messages during a turn](#messages-during-a-turn). Capture the input before asynchronous setup. The first user message after the last one handled is submitted to the native thread as a prompt. Earlier history is sent only as reference text for a thread that may be behind, described below.

The SDK saves and broadcasts each prompt before the conversation checks usage. A refused prompt stays in chat and counts as handled, so the next turn starts with the user's next message and nothing sends the refused one later. Like any earlier message, a refused prompt can appear in the reference text for a thread that may be behind.

A new conversation waits for its connection and a usage allowance before the browser sends the first prompt. If a limit arrives during setup, the original prompt waits until PrairieLearn confirms sending is allowed. Any follow-up text stays in the composer.

If the Worker refuses a prompt, the browser shows a limit banner or, if the limit has already lifted, a notice that the message was not sent. The user must send a new message to try again. The active panel checks at each reset and every 30 seconds while limited.

SDK response completion and explicit Stop cleanup are separate events. Normal completion leaves the native process and background tools running until sandbox cleanup. Explicit Stop may complete the SDK response first. One completion path waits for both before releasing the active operation. Manual Stop retains an established sandbox for another message; Stop during initial setup discards the incomplete sandbox.

The turn deadline includes setup. Expiry stops the active operation, then backs up and shuts down without an intervening admission window. Idle expiry backs up and shuts down directly. Persisted deadlines identify the expected expiry and sandbox so superseded callbacks do nothing. Scheduling and record persistence are separate SDK operations: wake reconciliation restores idle scheduling or blocks an interrupted active operation.

## Messages during a turn

Staff can send a message while the agent is working, and the agent takes it into account in the turn that is running. Such a message does not go through the chat SDK, which would save it as a user message ahead of the reply being streamed and queue a turn of its own. The browser calls the DO's `steer` method over the chat socket (`SteerInputSchema`: a browser-chosen ID, the text of up to 20,000 characters, and the page location), and the DO adds it to the native turn with Codex's `turn/steer`.

Codex's `instant_interrupt` feature is pinned off. Codex 0.167.1 then lets the model reply or tool call in progress finish, and the agent reads the message at its next model request. No reply is cut off, so no model output is billed that the agent never reads. The cost is latency: the message waits for the agent's current response, including its reasoning, and Stop remains the way to halt the agent at once. Until the agent reads it, Codex holds the message only in memory and discards it if the turn ends.

- A message is admitted only while a turn is active in `waiting_for_agent` with its SDK response open and Codex has accepted the turn's input, and no review awaits its result. Otherwise the call returns false and records nothing, as it also does, logging `steer_refused`, if Codex refuses the message because the turn has ended. The browser keeps the text in the composer, and once the turn ends, Send sends it as usual.
- Codex reports reading the message as a completed `userMessage` item with the tag `steer:<id>`. Only then does chat history record it, as a `data-steer` part (`SteerPartSchema`) in the turn's assistant message, so it sits where the agent read it and reconnect replay comes from the SDK like the rest of the reply. Catch-up uses the tag like a prompt's.
- Until then the browser shows the message as waiting. If the turn ends, by finishing, Stop, or failure, before chat history records it, the agent never got it, and the browser returns its text to the composer. This also covers Codex 0.167.1 leaving a message unprocessed when it accepts it while the turn saves its final transcript (fixed in 0.168.0). A message the browser was waiting on when the page reloaded, including by navigating to another page, is not returned. If Stop closes the SDK response just as the agent reads a message, chat cannot record it although the thread has it, and the browser returns it too.
- Stop, the turn deadline, and the usage limit are unchanged. A message adds no provider request of its own and does not extend the deadline.
- A message during a turn carries no attachments, because a turn copies its files into the sandbox before it starts. The browser offers files only between turns.

## Backup and recovery

The replacement sequence is:

1. Stop file writers and create a new archive.
2. Commit the new reference and the private destruction phase in one record update.
3. Destroy the live container and become `offline`.
4. Schedule deletion of the previous archive independently.

An older checkpoint does not prove the latest edits are backed up. Never discard a running sandbox merely because an older archive exists. A stopped container is different: crashes, restarts, and host maintenance do not preserve it, so its edits since the last checkpoint are already gone and no backup can succeed. Shutdown, Resume, and the next message therefore check whether the container is running. A stopped sandbox is abandoned and the conversation becomes `offline` with `sandboxLost` set, which the UI shows until the next message; that turn restores the last checkpoint, or the course source if none exists. Blocking instead would leave Resume retrying a backup that can never succeed.

Restoring a checkpoint also restores the native thread as of that checkpoint, while chat history keeps every later turn; with no checkpoint, the thread is new. Every turn's input therefore carries a tag that Codex saves on its user message: `message:<chat message id>` for a prompt, `review:<id>` for a delivery, and `steer:<id>` for a message added during a turn. Until Codex accepts a turn on a sandbox that was just started, the conversation records that its thread may be behind, so a Stop before acceptance does not skip the catch-up. Such a turn reads the thread's latest tag, finds it in chat history (a user message, a delivery turn's `data-turn` part, or a `data-steer` part), and sends the text of later turns, capped to the newest 32,000 characters, in the same input as the turn's own text. Because a continuation appends to the last assistant message, each delivery turn adds a `data-turn` part marking where it began, with a one-line summary of the result, once Codex accepts it. That text says it is reference only, that edits from those messages may be gone from the checkout, and not to redo them unless asked. A new thread receives all earlier history; a tag that cannot be found is treated as current. Only delivery tags are checked to avoid resubmission, so a regenerated prompt is submitted again.

Resume directly awaits recovery and rejects overlapping recovery or unfinished execution, except that it succeeds without action when a waiting result is already being delivered or will be when the current turn ends. It discards incomplete startup, backs up interrupted execution, or retries destruction of an already checkpointed container, depending on the recorded failure, then lets a waiting review result be delivered, even one that waited for Resume. Failure remains actionable through another explicit Resume; no interrupted prompt is replayed. A blocked conversation that still holds a sandbox also schedules this recovery one idle period later, so edits are saved before the container's inactivity timeout ends even if nobody resumes; a failed attempt schedules another. The PL recovery request waits for the result rather than using the short conversation-creation timeout.

## Native protocol boundary

The first execution in a sandbox starts Codex app-server under the dedicated agent user with an authenticated WebSocket listener. The Conversation DO connects through the private CourseSandbox binding. The sandbox forwards the upgrade to the container port, injecting a fresh per-runner capability token; the runner receives only its SHA-256 hash. The public Worker does not route requests to this endpoint. Tokens remain outside the checkpoint directory and are discarded with the runner.

JSON-RPC messages preserve Codex's wire format, with one object per WebSocket text message. A small transport adapter validates envelopes and adds/removes the version field expected by `vscode-jsonrpc`. The library owns request correlation and notification/server-request dispatch; there is no PL-owned RPC dispatcher. Outgoing requests are checked against types generated from the pinned runtime. Incoming replies and subscribed notifications use Zod schemas for the fields the adapter consumes; additional data is ignored. Initialization and interrupt acknowledgments require only a JSON object. An error reply fails only the request it answers; `turn/steer` treats one as Codex refusing the message. The chat adapter subscribes only to the text, reasoning, and completion events it needs.

The experimental protocol also registers a validated `item/tool/call` handler for the Worker's dynamic tools:

- `request_changes` answers as soon as the snapshot is saved.
- `offer_page` answers once PrairieLearn resolves the page, or with an error the model can act on.
- `list_course_datasets` and `get_course_data` answer with PrairieLearn's reply, or with an error the model can act on.
- Tools in the `course_actions` namespace (one deferred dynamic tool per action from PrairieLearn's catalog) answer once the instructor is asked, or under Always approve once the action has run; see [Actions](#actions).
- `migrate_assessment_allow_access` answers with PrairieLearn's reply, or with an error the model can act on.
- `report_feedback` answers once the feedback is handed to Sentry.

No native request waits on a person: Codex keeps pending tool calls only in memory and cancels them when a turn or process ends.

A malformed message or invalid consumed field in a reply or subscribed notification fails the connection and rejects pending requests. Unsupported server requests receive an error; unknown notifications and late responses are ignored. Timeouts and disconnects do not retry a potentially accepted command. An interrupt response acknowledges the request; terminal confirmation and process cleanup are still required before admitting another execution after Stop. Normal turn completion retains the connection. A new connection after DO recovery replaces any orphaned runner before resuming its saved native thread.

## Streaming and reconnect

Codex output flows through the adapter into the SDK response stream, then into SDK buffering/persistence and browser delivery. A browser disconnect leaves server execution running. The SDK replays buffered output and resumes live delivery when the browser reconnects.

A Worker/DO restart loses the native connection. SDK-recorded output remains readable, but output that never reached the SDK cannot be recovered through browser reconnect. The UI warns that edits may have completed while the reply is incomplete. Explicit Resume recovers ordinary interrupted work without replaying its prompt; reconstructing missing native output remains deferred. Review results are delivered in their own turn, described below.

## Tool calls in chat history

Each Codex tool call (a command, a file change, or any other tool: MCP and dynamic tools, web searches, and Codex items this version does not know) is a `data-tool` part with ID `tool:<Codex item ID>` and data matching `ToolCallSchema` in `@prairielearn/course-agent-types`. The Worker writes it when Codex starts the item and replaces it when Codex completes it. A call still running when the stream closes is rewritten as `interrupted`. A stream can also end without that rewrite (a cancelled response or a lost Worker), so the browser treats a `running` call in any message that is no longer streaming as interrupted. The part stores Codex's fields, and the browser derives labels from them, so label changes apply to existing history.

Codex's `update_plan` tool, enabled in its config, reports the agent's plan in `turn/plan/updated` with the whole plan each time. The Worker shows it as a `data-plan` part matching `PlanPartSchema`, with ID `plan:<Codex turn ID>`, replaced on every update and capped at 30 steps of 200 characters. A status the Worker does not know shows as pending. When the turn ends, the Worker replaces the part with an empty plan, because a later turn can continue the same message. The chat pins a plan with steps above the message box while the agent works. History keeps the part but does not show it.

History keeps a bounded copy: command text up to 2,000 characters, output up to 4,000 (its start and end), arguments up to 1,000, each diff up to 4,000, and 50 files per change. Paths in the course checkout are stored relative to the course root. Once a message's tool calls exceed 300,000 characters, later calls in it keep their labels but no output, diffs, or arguments, so the message stays well within a Durable Object row; Codex's own thread keeps the full record. A successful `request_changes` or `course_actions` call has no part, because its review card shows it; a failed one does, so the instructor sees why. An action that runs under Always approve and fails has both: its card shows the outcome, and the failed call shows the reply. Catch-up omits tool calls except a one-line list of the files each completed change touched.

## Page location

Each user message may carry `metadata.location` (`PageLocationSchema`): the page the instructor was viewing, named by its path, navigation key, and course items, never its title, which can name students. The browser supplies it, so the turn passes it to Codex as `untrusted` `additionalContext` rather than in the message text. A message added during a turn carries its location the same way, in its `data-steer` part. Catch-up replays text, so it labels each replayed staff line with its page.

## Input requests

The agent asks staff for decisions or missing information with Codex's `request_user_input_async` tool, which returns at once and completes an unstreamed agent message carrying the prompts. The Worker shows it as a `data-input-request` part matching `InputRequestPartSchema`. Nothing waits for an answer: staff's next message is the answer, whether sent from the input request card or typed, and it is submitted like any other message. The part is never rewritten, and catch-up includes the prompts so a restored thread knows what the next message answers.

## Opening pages for the instructor

PrairieLearn sends a page catalog (`PageCatalogSchema`) when it creates a conversation: the instructor navigation tabs a course owner always sees, each with its key (the same vocabulary as the page location), label, and params. PrairieLearn defines each param's name, description, and whether it is required, so a page that takes a new kind of name needs no Worker change. It travels in the JSON body for GitHub conversations and in the `X-PL-Pages` header for local ones, whose body is the course archive. A conversation created without one has no `offer_page` tool, so a Worker can be deployed before or after the PrairieLearn that sends it.

`offer_page` is a native dynamic tool, registered when a thread starts, with the catalog's keys as its `page` enum and the catalog's params as its `params` object. The DO resolves a target with `POST /pl/api/v1/course/:course_id/agent_navigation`, authenticated with `PL_SERVICE_TOKEN` and the conversation's ID, so PrairieLearn looks the names up as the conversation's user. A page or name PrairieLearn does not know fails the tool call with PrairieLearn's message. Otherwise the DO emits a `data-navigation` part (`NavigationPartSchema`) carrying the resolved URL, label, and subtitle, which the chat shows as a link. The page changes only when the instructor follows it.

`offer_reload` is registered the same way for every thread and takes no arguments. It emits a `data-reload` part with no data, which the chat shows as a button that reloads the page the instructor is viewing when they click it. The agent uses it once approved changes are saved and synced and the instructor is already on a page that shows them.

## Feedback to the developers

`report_feedback` is a native dynamic tool, registered when a thread starts, that the agent calls when PrairieLearn or one of its own tools got in its way, or when staff ask it to pass feedback on. It takes the task, a kind (`missing`, `broken`, `confusing`, or `idea`), an impact (`blocked`, `worked_around`, or `friction`), and a description.

The DO sends the feedback to Sentry as user feedback right away and answers with its ID; nothing is sent to PrairieLearn. A conversation sends at most 3 reports per turn and 10 in all, so a looping or prompt-injected agent cannot flood the developers. Tool calls arrive outside the handlers Sentry instruments, so the reporter keeps the Sentry client that was in scope when the Durable Object started its first turn.

The call shows in chat like any other tool call, with its arguments, so staff can see what was sent. See [Deployment environments and monitoring](README.md#deployment-environments-and-monitoring) for what the feedback contains.

## Reviews

A review is either a snapshot of file edits (`request_changes`) or a PrairieLearn action (`course_actions.*`) that an instructor approves or denies in PrairieLearn. Each fact for file-change reviews has one owner (see [Actions](#actions) below for action requests):

| Fact                                               | Owner                                       | Held in                                                                                  |
| -------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Review ID, snapshot (paths, base commit, contents) | Conversation DO                             | Private record; file contents in separate durable entries                                |
| Whether the agent has received the result          | Conversation DO                             | Private record (`review` is dropped once Codex accepts the delivery turn)                |
| Decision, result                                   | Conversation DO                             | A `review:<id>` durable entry, kept after delivery so the card can show it               |
| Saving approved changes                            | PrairieLearn                                | The editor job, which the DO polls for the result                                        |
| Diff shown to the instructor                       | PrairieLearn, computed on request           | Saved contents plus immutable Git objects in the course checkout; never the live sandbox |
| Where each delivery turn began in chat history     | Conversation DO, written once Codex accepts | A `data-turn` part with a one-line summary, used only to catch up a restored thread      |

Chat history shows a review as a `data-review` part containing its ID (and for an action, its action name); the card loads everything else through PrairieLearn, which reads it from the DO, so history is never rewritten to record a decision or result.

### Capture

`request_changes({})` is a native dynamic tool handled by the DO. `CourseSandbox.captureReview()` uses Git to find tracked changes against the base commit and untracked files, then reads them through the sandbox SDK; agent tools are not paused, so concurrent writes may produce a mixed snapshot, and approval saves the captured bytes regardless of later edits. The tool returns as soon as the snapshot is saved, telling the agent the decision arrives in a later message, and the turn continues. Only one review may await its result: another call, a call with no changes, or one whose turn stopped or failed during capture returns an error and records nothing. See [Reviewing course edits](README.md#review-limits) for supported file types and size limits.

### Approval mode

The Conversation DO owns each conversation's approval mode (`approval_required`, the default, or `always_approve`) in its private record and shows it in its public state, which the chat reads. PrairieLearn sends the mode the instructor chose when it creates the conversation (`approvalMode` in the create body, or the `X-PL-Approval-Mode` header for a local conversation) and when the instructor changes it (`PUT /conversations/:id/approval-mode`, after checking that they own the conversation); a record saved before the DO held the mode is `approval_required`. PrairieLearn keeps only the mode a user's new conversations in a course start in. Under `always_approve`, file-change reviews are approved automatically through the same save path as manual approvals (leaving the review pending if PrairieLearn refuses), while actions run inline during the tool call (see [Actions](#actions)); under `approval_required`, both wait for the instructor. An automatic approval's result never continues a turn the instructor stopped; it goes to the agent with their next message.

### Decision and saving

The authenticated, CSRF-protected decision endpoint checks conversation ownership and relays the decision to `POST /conversations/:id/reviews/:reviewId/decision`. The DO records the first decision; a repeated decision must match it. A denial records its result directly. An approval marks the review running, then posts `{ reviewId }` to PrairieLearn's service-authenticated `POST /pl/api/course-agent/conversations/:id/changes`. `GET /conversations/:id/reviews/:reviewId` includes the snapshot only while the review is pending so the card can build the diff without transferring file bytes while polling; PrairieLearn passes `?snapshot=running` when saving, and the DO serves the snapshot there only for changes marked running. PrairieLearn checks that the owner can still use the course agent and edit the course and that the course source, repository, and branch match the snapshot, then starts the editor job as the owner and answers `{ status: "started", jobSequenceId }`. A refusal, `{ status: "refused", message }`, leaves the review pending; manual approvals surface the message, while automatic approval refusals leave the review waiting for the instructor. A decision does not wait for the agent's turn to end. Diff failures keep the review pending with Deny available and Approve disabled.

Approved files go through `MultiEditor` (upload and delete editors) and `Editor.executeWithServerJob()`, so saving uses the file editor's course lock, path validation, Git attributes and filters, and sync. With Git editing, a pre-write hook under the course lock checks every affected file against its reviewed original, including expected absence for new files, fetching and resetting to the remote branch first when the checkout lacks the reviewed base; push retries repeat the check after resetting to the fetched branch. A conflict rejects the whole proposal before any file is written. Unrelated upstream changes do not conflict.

### Results

Invariants:

- The DO polls `GET /pl/api/course-agent/conversations/:id/changes/:jobSequenceId?type=` every two seconds, or every 30 after PrairieLearn did not answer, until the job finishes or polling stops on a 404 or after 30 minutes wall-clock elapsed (settling as `unknown` without cancelling PrairieLearn's job). PrairieLearn maps the finished job to the result: save and sync flags, conflict paths, and the last 16,000 characters of the log. A stopped job maps from the flags it recorded, like a failed one. A job that the abandoned-job sweeper ended never persisted its flags, so its result is `unknown`: the files may or may not have been saved, and the agent is told to check.
- The schedule survives a restart, so polling continues. An approval PrairieLearn did not answer, or that the DO lost track of because it restarted before PrairieLearn named the job, is `unknown`, since PrairieLearn may have started the job.

### Delivery to the agent

Invariants:

- When the conversation becomes idle (`offline` or `waiting_for_user`) with a result ready for delivery, or wakes with one, the DO schedules `deliverWaitingResult`. The callback runs after whatever released the sandbox has finished and, on wake, after the chat SDK's own restart recovery, so it cannot interleave with either. After checking usage, it verifies that the same result still needs delivery and the conversation is still idle. It then claims the conversation synchronously by setting `waiting_for_agent`, so only one delivery can run.
- The delivery turn continues the last assistant message with plain-language text stating the result, what to do next, and any save or sync output; the agent never sees the result's structure or the review ID. Before a local save is delivered, the Worker advances the local baseline described below.
- The turn carries `clientUserMessageId = review:<id>`. If an earlier attempt's acceptance was lost, the thread's latest user message already has that ID and the input is not submitted again. A thread started for the delivery turn cannot contain an earlier attempt and is not checked, because Codex cannot list a thread's history before its first message.
- Once Codex accepts the turn (or reports the earlier acceptance), the DO writes the `data-turn` marker and drops the snapshot, so new messages are admitted, including a fresh review in the same turn. A delivery that fails before acceptance leaves no marker.
- A usage limit before delivery, Stop while a review waits, or a delivery that ends before acceptance leaves the result waiting for the instructor. A wake, turn end, automatic recovery, or limit reset does not retry it. The DO puts the result before the instructor's next accepted message, writes a `data-review-result` marker once Codex accepts the turn, and drops the snapshot. The review card shows no Resume. A sandbox failure also blocks the conversation, and its banner's Resume repairs the sandbox and then delivers the result in its own turn.
- **Deny and send** records the denial before the browser sends the explanation. If usage prevents that message from starting a turn, the denial still accompanies the next accepted message.

### Actions

An action is a change outside the course files, such as closing an issue or adding students to a student label. PrairieLearn defines the actions (`ee/lib/course-agent/actions/`): each has a description, an input schema, the roles it needs, a sentence built from the input that the instructor's card shows, and a run that calls the function the matching PrairieLearn page calls. As for file changes, the DO keeps the request and decision, decides whether to ask, and has PrairieLearn run it.

| Fact                                 | Owner           | Held in                                                                                                 |
| ------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------- |
| Catalog, input rules, roles, the run | PrairieLearn    | The action registry; `GET` and `POST /pl/course/:course_id/course_agent/tools/actions[/:action]`        |
| Request, decision, outcome           | Conversation DO | A `review:<id>` durable entry, kept after delivery so the card can show it                              |
| Whether the agent has received it    | Conversation DO | The `review` slot, `{ kind: "action", id, action, result }`, delivered and dropped like a file review's |

- **Discovery:** when starting a new Codex thread, the DO fetches the action catalog from PrairieLearn (`GET /pl/course/:course_id/course_agent/tools/actions`, authenticated with the service token and conversation header) in parallel with startup and registers each action as a deferred function tool (`deferLoading: true`) in the `course_actions` dynamic-tool namespace. The catalog is snapshotted at thread start, so newly added actions apply to new threads (PrairieLearn still validates every run). If PrairieLearn does not expose the route yet (`3xx`/`404`) or loading fails transiently (`5xx`/network/timeout, which reports the error), the thread starts without `course_actions`. The model proxy allows client-run `tool_search` (`execution: "client"`) alongside `namespace` while continuing to refuse hosted tools.
- **Requesting:** calling a `course_actions` tool is refused while the slot holds a review. The DO saves the request, fills the slot, and emits a `data-review` part with the review ID and the action's name. Under Ask first it tells the agent to end its turn. Under Always approve it runs the action, saved as running first, and replies with what happened; while the turn's stream is still alive, it also emits an inline `data-review-result` marker (so catch-up retains the outcome if the sandbox is later lost) and settles the slot, and otherwise the slot keeps the result for delivery as for an Ask first action. Either way the browser can show the card from the slot if history lost the part.
- **Deciding:** PrairieLearn's decision endpoint checks conversation ownership and relays the decision to the DO, as for file changes. A repeated decision must match the first. A denial records its result. A denial by message settles the slot and is delivered with the next accepted message, as for file changes. An approval marks the request running, then runs it.
- **Running:** the DO posts `{ input }` to PrairieLearn's run route as the conversation's owner, with no administrator access. PrairieLearn checks the input, that the owner can still use the course agent, and their roles, with student data roles looked up in the target's course instance, then runs the action in one transaction. `200 { summary }` is `succeeded`; any `3xx` or `4xx` changed nothing and is `failed`, with the message for the agent; anything else, including no answer or timeout (which does not cancel an in-flight PrairieLearn transaction), is `unknown`, and the agent is warned the request may still be running or may have finished and not to repeat it unless sure it did not run and is safe to retry. A DO that restarts while a run is marked running records it as `unknown`, since it may have happened.
- **Delivery:** an outcome retained in the review slot goes to the agent as a file review's does, in a turn of its own or with the instructor's next message.

### Subsequent edits

For Git-backed courses, the agent fetches and reconciles published changes before further edits; PrairieLearn does not reset its sandbox checkout. Denial and failed saves preserve private sandbox edits. A conflict asks the agent to fetch and reconcile current repository contents, then submit a fresh review; the previous approval does not authorize the revised proposal. Settled review cards show their result and diagnostics; their diffs are not available after the agent receives the result.

## Attachments

A message refers to each attachment with a `file` part whose URL is `upload:<id>`. Bytes never enter chat history: the browser uploads each file first, and the Worker stores it under `uploads/<conversation>/<id>` in the checkpoint bucket.

- A conversation holds at most 100 uploads totaling 200 MB, counting uploads that were never sent, because a starting sandbox copies in every earlier attachment. The conversation's Durable Object counts its uploads in R2 once, then reserves room for each upload before it is stored and returns the room if storing fails, so concurrent uploads can't overshoot the cap.
- The browser controls message parts, so persistence keeps only `file` parts with an upload URL, at most 10 per message. Keys are built from the conversation's own name, so a message can only refer to that conversation's uploads.
- Before admitting a message, the conversation checks that its uploads exist and reads their first bytes to find images. A missing upload refuses the message, which counts as handled like any other refusal.
- Each turn copies its message's attachments to `/uploads/<id>/<name>` as root-owned, read-only files; the image creates `/uploads` root-owned, so the agent can't swap it for a link that root writes through. A turn that starts a sandbox, including a checkpoint restore, also copies every earlier attachment, skipping uploads that have expired. The directory is outside `/workspace`, so checkpoints don't copy attachments, and outside the course checkout, so review capture never includes them.
- Codex has no input for arbitrary files, so the prompt lists every attachment's path in the format the Codex desktop app sends (`# Files mentioned by the user:` … `## My request:`). Images also go to Codex as `localImage` input. Catch-up text lists earlier attachments.
- Staff can download a sent attachment, and see a preview of an image, through PrairieLearn, which serves both from its own origin. PrairieLearn's proxy decides how they display, whatever the Worker sends: only a PNG, JPEG, GIF, or WebP displays, anything else downloads as `application/octet-stream`, and every response carries a sandboxing Content-Security-Policy, `nosniff`, and `Cache-Control: no-store`, so a browser never serves one without PrairieLearn's owner check. The Worker serves uploads as `application/octet-stream`.
- The browser makes each image's preview (at most 256 pixels on its longer side, shown in its tile) and stores it at `uploads/<conversation>/thumbnails/<id>` after the upload succeeds; Workers can't resize images without Cloudflare Images. Only an existing upload can get a preview. The Worker stores a preview of at most 512 KB only if its bytes are one of those image types, recording that type, and previews don't count toward the conversation's cap.

## Sent files

The agent gives the instructor a file with the `send_files` tool, which takes sandbox paths.

- The sandbox measures and reads each file with the agent's own permissions, relative to the course directory, so the tool reads nothing the agent's shell can't. Only a regular file of 1 byte to 20 MB can be sent.
- A call sends every file or none. Any file that can't be sent fails the call with the reason for each, and the agent can correct it in the same turn.
- Files are stored under `uploads/<conversation>/sent/<id>`, so the lifecycle rule that expires uploads expires them too. The level below the uploads keeps them out of the upload count; they have their own cap of 100 files and 200 MB, so neither the agent nor the instructor can use up the other's room. They are never copied into a sandbox.
- Each file is a `data-file` part in the reply, holding its ID, name, and size, at the point where the agent sent it. A successful call has no tool call entry; a failed one does. Catch-up names sent files.
- The sandbox recognizes a PNG, JPEG, GIF, or WebP by its first bytes as it stores the file. The Worker records that type on the stored object and in the part, and serves the file with it; anything else is served as `application/octet-stream`. There is no separate thumbnail: the tile of an image up to 4 MB shows the image itself, and any such image opens in the same viewer as uploaded images.
- Staff download or view a sent file through PrairieLearn under the rules for uploads: only those image types display, anything else downloads as `application/octet-stream`, and every response has the sandboxing Content-Security-Policy and `nosniff`.

## Local course sources

In PrairieLearn development mode, the owner-scoped creation route archives the authorized course directory and uploads it to the service-authenticated `POST /conversations/local` endpoint. The Worker chooses the R2 key; neither the browser nor the agent supplies a host path. The source and model are pinned at creation. Local sandboxes have no repository outbound route and require no GitHub token.

For courses in Git, PrairieLearn uses `git fast-export` and `git fast-import` to copy history reachable from `HEAD`, filtered to the course directory. The original directory prefix is retained so no additional history rewrite is needed. Only the new repository’s metadata is included; host Git configuration and unrelated repository contents are excluded. Current course files are copied over the imported index, preserving uncommitted additions, modifications, and deletions. Courses without Git history use just their current files.

The initial archive survives startup failures and retries. Execution unpacks it into an isolated repository and commits a private baseline on top of the imported history. When the course sits at the repository root (`directory` is `.`), it unpacks directly into `/workspace/session/course`; otherwise it unpacks into `/workspace/session/repository` and symlinks `/workspace/session/course` to the course subdirectory. Checkpoints preserve the checkout, any link, and the native thread normally. After the first checkpoint is committed, deletion of the initial archive is scheduled with retries. Later sandboxes restore the latest checkpoint. Host course files are not changed by sandbox initialization or execution.

Local conversations also expose `request_changes`, as a development convenience rather than a replica of saving through Git. Capture compares the sandbox checkout against `refs/prairielearn/saved`, which starts at the initial uploaded commit; ordinary agent commits do not advance it. Proposed bytes are persisted with the pending review, so review generation and approval do not need a live sandbox.

With `fileEditorUseGit: false` in development, PrairieLearn builds the diff against the files currently on disk and saves through the local upload/delete editor workflow, overwriting those files. There is no conflict check. The course must remain a Git checkout: the editor reads and updates local commit hashes but does not commit, fetch, or push.

The result uses `publication.status = saved_locally` for a local save and `published` for a Git commit/push. Sync success or failure is reported separately. Before continuing the agent after a local save, even if sync fails, the Worker commits the approved paths onto `refs/prairielearn/saved` using a temporary index, leaving the agent's working tree, index, and `HEAD` untouched. Denial or failed saving leaves the ref unchanged. Checkpoints preserve the ref, so removing the source archive does not lose the baseline.

Resume restores the checkpoint. To import newer local course files, start a new conversation; the old conversation retains its private edits.
