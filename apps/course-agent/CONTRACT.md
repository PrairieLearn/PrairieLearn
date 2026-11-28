# Conversation and sandbox contract

This document describes implementation invariants for maintainers. For configuration, local development, review controls, and deployment checks, see [README.md](README.md).

`Conversation` is the chat Durable Object, extending `AIChatAgent`. It decides when a user may send a message and when a sandbox must stop, back up, or recover. The chat SDK owns message history, response persistence, and browser reconnect replay.

`SandboxTurn` is an in-memory execution helper in the Conversation DO. It owns one turn's setup, cancellation, and output stream. The Conversation DO retains the Codex adapter across normal turns, so finishing a reply does not restart the native process. `CourseSandbox` is a separate DO that owns the container and private process channel. Keeping execution in one helper avoids making the conversation's lifecycle depend on individual native protocol commands.

## State ownership

The conversation's private `conversation` storage record is authoritative. It contains lifecycle, course source/model configuration, sandbox and native thread IDs, the latest committed checkpoint reference, the current deadline, and the review whose result the agent has not yet received. Updates synchronously save a replacement record before publishing status, `deadlineAt` (an ISO timestamp or `null`), and the review ID to browsers through SDK state. SDK public state is a projection, republished on wake; it is not a second source of lifecycle decisions. Chat history displays reviews but holds none of their state.

Each review fact has one owner. The DO owns what was asked (a file snapshot or a read of course data) and whether the agent has received the result. PrairieLearn's `course_agent_reviews` table owns the decision, the editor job, and the result. The Codex thread is a cache of the conversation that the DO can resume, not a record the DO reconciles against.

Active execution handles and SDK completion promises exist only in memory. An unfinished turn cannot be reconstructed from those handles after a restart. Stable wake states are `offline`, `waiting_for_user`, and `blocked`; interrupted operations become blocked without resubmitting the prompt.

The private `destroying` phase means that a replacement checkpoint has been committed and only container destruction remains. Browsers see `suspending`. A wake during this phase requires cleanup recovery, not another backup of potentially unavailable files.

## Operations

| Operation           | Success means                                                                                                                                                                                                             | Failure handling                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Prepare             | Container started with restricted outbound access; local snapshot unpacked, repository restored from its cached copy or cloned, or checkpoint restored; Codex configuration and permissions applied. No prompt submitted. | Discard incomplete startup on explicit Resume, preserving the committed checkpoint.                                  |
| Start/resume thread | Native thread ID returned; saved once Codex accepts the turn's input, because Codex persists a new thread only then.                                                                                                      | Treat as setup failure for a new sandbox, or runtime failure for an existing one.                                    |
| Execute             | New input submitted once; native output translated to SDK chunks; normal stream completion preserves the running session for follow-up input.                                                                             | Preserve output already recorded by the SDK and require explicit recovery. Never retry uncertain submission.         |
| Stop                | Pending submission prevented, or execution interrupted and processes verified stopped.                                                                                                                                    | An interrupt acknowledgment alone is insufficient; fall back to stopping processes. Failed cleanup blocks admission. |
| Backup              | Writers stopped; a new archive created and its reference returned.                                                                                                                                                        | Retain the live sandbox and previous committed reference for explicit recovery.                                      |
| Destroy             | Container removed.                                                                                                                                                                                                        | Retain the sandbox identity and committed replacement checkpoint for cleanup retry.                                  |
| Delete backup       | The specified obsolete archive removed.                                                                                                                                                                                   | Retry independently; this does not change the current checkpoint.                                                    |

## Admission and completion

Only `offline` and `waiting_for_user` without a review awaiting its result accept new input. Such a review blocks new messages even after shutdown. Capture the input before asynchronous setup. The first user message after the last one handled is submitted to the native thread as a prompt; a message the conversation refuses counts as handled too, since the chat SDK has already saved it and it must not be sent later in place of the user's next message. Earlier history is sent only as reference text for a thread that may be behind, described below.

SDK response completion and explicit Stop cleanup are separate events. Normal completion leaves the native process and background tools running until sandbox cleanup. Explicit Stop may complete the SDK response first. One completion path waits for both before releasing the active operation. Manual Stop retains an established sandbox for another message; Stop during initial setup discards the incomplete sandbox.

The turn deadline includes setup. Expiry stops the active operation, then backs up and shuts down without an intervening admission window. Idle expiry backs up and shuts down directly. Persisted deadlines identify the expected expiry and sandbox so superseded callbacks do nothing. Scheduling and record persistence are separate SDK operations: wake reconciliation restores idle scheduling or blocks an interrupted active operation.

## Backup and recovery

The replacement sequence is:

1. Stop file writers and create a new archive.
2. Commit the new reference and the private destruction phase in one record update.
3. Destroy the live container and become `offline`.
4. Schedule deletion of the previous archive independently.

An older checkpoint does not prove the latest edits are backed up. Never discard a running sandbox merely because an older archive exists. A stopped container is different: crashes, restarts, and host maintenance do not preserve it, so its edits since the last checkpoint are already gone and no backup can succeed. Shutdown, Resume, and the next message therefore check whether the container is running. A stopped sandbox is abandoned and the conversation becomes `offline` with `sandboxLost` set, which the UI shows until the next message; that turn restores the last checkpoint, or the course source if none exists. Blocking instead would leave Resume retrying a backup that can never succeed.

Restoring a checkpoint also restores the native thread as of that checkpoint, while chat history keeps every later turn; with no checkpoint, the thread is new. Every turn's input therefore carries a tag that Codex saves on its user message: `message:<chat message id>` for a prompt and `review:<id>` for a delivery. Until Codex accepts a turn on a sandbox that was just started, the conversation records that its thread may be behind, so a Stop before acceptance does not skip the catch-up. Such a turn reads the thread's latest tag, finds it in chat history (a user message, or a delivery turn's `data-turn` part), and sends the text of later turns, capped to the newest 32,000 characters, in the same input as the turn's own text. Because a continuation appends to the last assistant message, each delivery turn adds a `data-turn` part marking where it began, with a one-line summary of the result, once Codex accepts it. That text says it is reference only, that edits from those messages may be gone from the checkout, and not to redo them unless asked. A new thread receives all earlier history; a tag that cannot be found is treated as current. Only delivery tags are checked to avoid resubmission, so a regenerated prompt is submitted again.

Resume directly awaits recovery and rejects overlapping recovery or unfinished execution, except that it succeeds without action when a waiting result is already being delivered or will be when the current turn ends. It discards incomplete startup, backs up interrupted execution, or retries destruction of an already checkpointed container, depending on the recorded failure, then lets a waiting review result be delivered, even one that waited for Resume. Failure remains actionable through another explicit Resume; no interrupted prompt is replayed. A blocked conversation that still holds a sandbox also schedules this recovery one idle period later, so edits are saved before the container's inactivity timeout ends even if nobody resumes; a failed attempt schedules another. The PL recovery request waits for the result rather than using the short conversation-creation timeout.

## Native protocol boundary

The first execution in a sandbox starts Codex app-server under the dedicated agent user with an authenticated WebSocket listener. The Conversation DO connects through the private CourseSandbox binding. The sandbox forwards the upgrade to the container port, injecting a fresh per-runner capability token; the runner receives only its SHA-256 hash. The public Worker does not route requests to this endpoint. Tokens remain outside the checkpoint directory and are discarded with the runner.

JSON-RPC messages preserve Codex's wire format, with one object per WebSocket text message. A small transport adapter validates envelopes and adds/removes the version field expected by `vscode-jsonrpc`. The library owns request correlation and notification/server-request dispatch; there is no PL-owned RPC dispatcher. Outgoing requests are checked against types generated from the pinned runtime. Incoming replies and subscribed notifications use Zod schemas for the fields the adapter consumes; additional data is ignored. Initialization and interrupt acknowledgments require only a JSON object. The chat adapter subscribes only to the text, reasoning, and completion events it needs. The experimental protocol also registers a validated `item/tool/call` handler for the Worker's dynamic tools: `request_changes`, which answers as soon as the snapshot is saved, and `offer_page`, which answers once PrairieLearn resolves the page or with an error the model can act on, and the course data tools `list_course_datasets` and `get_course_data`, which answer with PrairieLearn's reply or an error the model can act on; a read the instructor must approve answers at once that it is waiting. No native request waits on a person: Codex keeps pending tool calls only in memory and cancels them when a turn or process ends.

A malformed message or invalid consumed field in a reply or subscribed notification fails the connection and rejects pending requests. Unsupported server requests receive an error; unknown notifications and late responses are ignored. Timeouts and disconnects do not retry a potentially accepted command. An interrupt response acknowledges the request; terminal confirmation and process cleanup are still required before admitting another execution after Stop. Normal turn completion retains the connection. A new connection after DO recovery replaces any orphaned runner before resuming its saved native thread.

## Streaming and reconnect

Codex output flows through the adapter into the SDK response stream, then into SDK buffering/persistence and browser delivery. A browser disconnect leaves server execution running. The SDK replays buffered output and resumes live delivery when the browser reconnects.

A Worker/DO restart loses the native connection. SDK-recorded output remains readable, but output that never reached the SDK cannot be recovered through browser reconnect. The UI warns that edits may have completed while the reply is incomplete. Explicit Resume recovers ordinary interrupted work without replaying its prompt; reconstructing missing native output remains deferred. Review results are delivered in their own turn, described below.

## Tool calls in chat history

Each Codex tool call (a command, a file change, or any other tool: MCP and dynamic tools, web searches, and Codex items this version does not know) is a `data-tool` part with ID `tool:<Codex item ID>` and data matching `ToolCallSchema` in `@prairielearn/course-agent-types`. The Worker writes it when Codex starts the item and replaces it when Codex completes it. A call still running when the stream closes is rewritten as `interrupted`. A stream can also end without that rewrite (a cancelled response or a lost Worker), so the browser treats a `running` call in any message that is no longer streaming as interrupted. The part stores Codex's fields, and the browser derives labels from them, so label changes apply to existing history.

History keeps a bounded copy: command text up to 2,000 characters, output up to 4,000 (its start and end), arguments up to 1,000, each diff up to 4,000, and 50 files per change. Paths in the course checkout are stored relative to the course root. Once a message's tool calls exceed 300,000 characters, later calls in it keep their labels but no output, diffs, or arguments, so the message stays well within a Durable Object row; Codex's own thread keeps the full record. A successful `request_changes` call has no part, because its review card shows it; a failed one does, so the instructor sees why. Catch-up omits tool calls except a one-line list of the files each completed change touched.

## Page location

Each user message may carry `metadata.location` (`PageLocationSchema`): the page the instructor was viewing, named by its path, navigation key, and course items, never its title, which can name students. The browser supplies it, so the turn passes it to Codex as `untrusted` `additionalContext` rather than in the message text. Catch-up replays text, so it labels each replayed staff line with its page.

## Input requests

The agent asks staff for decisions or missing information with Codex's `request_user_input_async` tool, which returns at once and completes an unstreamed agent message carrying the prompts. The Worker shows it as a `data-input-request` part matching `InputRequestPartSchema`. Nothing waits for an answer: staff's next message is the answer, whether sent from the input request card or typed, and it is submitted like any other message. The part is never rewritten, and catch-up includes the prompts so a restored thread knows what the next message answers.

## Opening pages for the instructor

PrairieLearn sends a page catalog (`PageCatalogSchema`) when it creates a conversation: the instructor navigation tabs a course owner always sees, each with its key (the same vocabulary as the page location), label, and params. PrairieLearn defines each param's name, description, and whether it is required, so a page that takes a new kind of name needs no Worker change. It travels in the JSON body for GitHub conversations and in the `X-PL-Pages` header for local ones, whose body is the course archive. `CreateConversationInput` is strict, so the Worker must deploy before a PrairieLearn that sends a catalog. A conversation created without one has no `offer_page` tool.

`offer_page` is a native dynamic tool, registered when a thread starts, with the catalog's keys as its `page` enum and the catalog's params as its `params` object. The DO resolves a target with `POST /pl/api/v1/course/:course_id/agent_navigation`, authenticated with `PL_SERVICE_TOKEN` and the conversation's ID, so PrairieLearn looks the names up as the conversation's user. A page or name PrairieLearn does not know fails the tool call with PrairieLearn's message. Otherwise the DO emits a `data-navigation` part (`NavigationPartSchema`) carrying the resolved URL, label, and subtitle, which the chat shows as a link. The page changes only when the instructor follows it.

`offer_reload` is registered the same way for every thread and takes no arguments. It emits a `data-reload` part with no data, which the chat shows as a button that reloads the page the instructor is viewing when they click it. The agent uses it once approved changes are saved and synced and the instructor is already on a page that shows them.

## Reviews

A review is a request from the agent that an instructor approves or denies in PrairieLearn, with the outcome delivered back to the agent in a later turn. Each review has a kind:

| Kind          | The agent calls   | What is asked                        | Who acts on an approval                            | Result                     |
| ------------- | ----------------- | ------------------------------------ | -------------------------------------------------- | -------------------------- |
| `changes`     | `request_changes` | A snapshot of the agent's file edits | PrairieLearn saves and syncs them in an editor job | How the save and sync went |
| `data_access` | `get_course_data` | One read of one course dataset       | The DO downloads the rows into the sandbox         | The decision only          |

Everything else is shared: the single slot, the decision row, sending and delivering the result, denial by message, and the approval mode. On the wire and in saved records, a review or result with no `kind` is a `changes` one, as before kinds existed.

Each fact has one owner:

| Fact                                               | Owner                                       | Held in                                                                                  |
| -------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Review ID and what was asked                       | Conversation DO                             | Private record; file contents in separate durable entries                                |
| Whether the agent has received the result          | Conversation DO                             | Private record (`review` is dropped once Codex accepts the delivery turn)                |
| Approval mode                                      | PrairieLearn                                | `course_agent_conversations.approval_mode`                                               |
| Decision, editor job, result, delivery bookkeeping | PrairieLearn                                | `course_agent_reviews`                                                                   |
| Diff shown to the instructor                       | PrairieLearn, computed on request           | Saved contents plus immutable Git objects in the course checkout; never the live sandbox |
| What a read would cover, as the instructor sees it | PrairieLearn, computed on request           | The dataset registry, applied to the request from the DO or, once decided, from the row  |
| Where each delivery turn began in chat history     | Conversation DO, written once Codex accepts | A `data-turn` part with a one-line summary, used only to catch up a restored thread      |

Chat history shows a review as a `data-review` part containing only its ID and kind; the card loads everything else from PrairieLearn, so history is never rewritten to record a decision or result.

### Data models

The DO's private record holds at most one review, in `review`:

| Field            | Meaning                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `id`             | Generated by the DO when the agent asks                                                           |
| `kind`           | `data_access`, or absent or `changes` for file changes                                            |
| `snapshot`       | `changes` only: the changed paths and base commit. Contents are in `review-file:<id>:<n>` entries |
| `request`        | `data_access` only: the dataset and query, exactly as the delivery turn will read it              |
| `result`         | PrairieLearn's result once it arrives; `null` until then                                          |
| `waitsForResume` | A delivery turn ended before the agent had the result, so only Resume retries it                  |

Beside it, `deniedByMessage` and `deniedKind` name a review the instructor denied by sending a message, until that message's turn is accepted.

PrairieLearn's `course_agent_reviews` has one row per decided review and none while a review is pending:

| Column                                                                     | Meaning                                                                                                                                                                     |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `course_agent_conversation_id`, `agent_review_id`                          | Unique together; the first insert is the decision                                                                                                                           |
| `kind`                                                                     | `changes` or `data_access`                                                                                                                                                  |
| `request`                                                                  | `data_access` only: the read that was asked for. The course data route checks an approved read against it, and the card is drawn from it once the DO has dropped the review |
| `decision`                                                                 | `approved` or `denied`                                                                                                                                                      |
| `job_sequence_id`                                                          | The editor job of an approved `changes` review                                                                                                                              |
| `result`                                                                   | What the agent is told; written once                                                                                                                                        |
| `result_delivered_at`, `delivery_expired_at`, `stuck_delivery_reported_at` | Delivery bookkeeping, described under Results                                                                                                                               |

### States

```mermaid
stateDiagram-v2
  [*] --> Pending: the agent asks, and the DO fills the slot
  Pending --> Decided: the instructor decides, or PrairieLearn auto-approves
  Decided --> ResultRecorded: the result is written once
  ResultRecorded --> ResultHeld: the DO acknowledges the outcome
  ResultHeld --> Settled: Codex accepts the delivery turn
  Pending --> DeniedByMessage: the instructor sends a message instead
  DeniedByMessage --> Settled: that message's turn is accepted
  ResultHeld --> WaitsForResume: the delivery turn stopped or failed
  WaitsForResume --> ResultHeld: Resume
  Settled --> [*]
```

A pending review exists only in the DO. A decided one has its row; for `changes` the result follows when the editor job ends, and for `data_access` it is written with the decision. Settling empties the slot; the row stays.

### Capturing file changes

`request_changes({})` is a native dynamic tool handled by the DO. `CourseSandbox.captureReview()` uses Git to find tracked changes against the base commit and untracked files, then reads them through the sandbox SDK; agent tools are not paused, so concurrent writes may produce a mixed snapshot, and approval saves the captured bytes regardless of later edits. The tool returns as soon as the snapshot is saved, telling the agent the decision arrives in a later message, and the turn continues. Only one review may await its result: another call, a call with no changes, or one whose turn stopped or failed during capture returns an error and records nothing. See [Reviewing course edits](README.md#review-limits) for supported file types and size limits.

### Approval mode

PrairieLearn owns the approval mode; the Worker does not know it exists. One mode covers every kind of review. Each conversation has its own mode in `course_agent_conversations.approval_mode`: `approval_required` (the default), where the instructor decides each review, or `always_approve`, where PrairieLearn approves it for them. A new conversation starts in the mode the browser shows, which is the last mode the user picked in that course (`course_agent_user_settings`). Changing the mode is a Postgres write and applies to the next review.

After recording a `changes` review, the DO requests auto-approval from PrairieLearn through the service-authenticated `POST /pl/api/course-agent/conversations/:id/reviews/:reviewId/request-auto-approval` endpoint, in both modes, and waits up to 30 seconds for `{ approved }`. Under `approval_required` PrairieLearn answers `false` at once. Under `always_approve` it checks that the conversation's owner can still use the course agent in the course, then records the approval as theirs through the same decision path, with the same checks, as the "Approve once" button, fetching the snapshot from the DO as that path does, and answers `true`. The DO then emits the review's `data-review` part, with `autoApproved: true` only when PrairieLearn answered `true`; the browser shows that review as one line instead of a review card. A failed, refused, or timed-out request counts as not approved, so the review waits for the instructor as usual; if PrairieLearn approved it but the DO stopped waiting first, the card loads it as already decided. The agent gets the same `request_changes` result in both modes and receives the outcome later, like any other.

### Course data reads

`get_course_data` asks PrairieLearn for the rows, and the course data route answers by the conversation's mode. Under `always_approve` it returns the rows, and no review exists. Otherwise it returns `403` with `approvalRequired: true`, after checking the request as it would for a read, so a request it would refuse never reaches the instructor. The DO then fills the slot with a `data_access` review holding the request, downloads nothing, and tells the agent to end its turn. A second request while one waits is refused. `list_course_datasets` holds no course data and never asks.

```mermaid
sequenceDiagram
  participant A as Agent
  participant DO as Conversation DO
  participant PL as PrairieLearn
  participant B as Browser
  A->>DO: get_course_data(request)
  DO->>PL: POST course_agent/data/:dataset
  PL-->>DO: 403 approvalRequired
  Note over DO: slot = { id, kind: data_access, request }
  DO-->>A: waiting for the instructor
  B->>PL: getReview
  PL->>DO: GET reviews/:id
  PL-->>B: what would be read
  B->>PL: postReviewDecision(approved)
  Note over PL: row with kind, request, decision, result
  PL->>DO: POST reviews/:id/outcome
  Note over DO: delivery turn
  DO->>PL: POST course_agent/data/:dataset, X-Course-Agent-Review: id
  Note over PL: the row is approved and its request equals this one
  PL-->>DO: rows
  DO->>A: approved, with the file's path
```

The card says which dataset and which rows, built by PrairieLearn from its dataset registry; it never shows the rows. A decision records the request on the row with a result of `{ kind: "data_access", decision }`, and no job.

The delivery turn of an approval makes the read from the request the DO stored, naming the review in `X-Course-Agent-Review`. The course data route serves it only if `course_agent_reviews` has that review for this conversation, approved, with an equal request, so an approval cannot cover a different or wider read. The agent is then told where the file is. If the read fails, the agent is told that nothing was read; asking again shows a new card. PrairieLearn does not count uses of an approval: the DO reads only while delivering that review and drops the review once the agent has the result, and a delivery that is retried reads again.

Deploy the Worker before a PrairieLearn that answers `approvalRequired`; an older Worker reports it to the agent as a failed read.

### Decision and saving

The authenticated, CSRF-protected decision endpoint checks course edit permission and conversation ownership, then that the DO still has the review and that the course source, repository, and branch match the snapshot. The unique review key makes the first decision win; a repeated decision must match it. An approval of file changes prepares its editor job before recording the decision with the job's ID, so a losing concurrent approval stops its job before it runs. A denial, and either decision on a read of course data, records its result directly. A decision does not wait for the agent's turn to end. Diff failures keep the review pending with Deny available and Approve disabled.

Approved files go through `MultiEditor` (upload and delete editors) and `Editor.executeWithServerJob()`, so saving uses the file editor's course lock, path validation, Git attributes and filters, and sync. With Git editing, a pre-write hook under the course lock checks every affected file against its reviewed original, including expected absence for new files, fetching and resetting to the remote branch first when the checkout lacks the reviewed base; push retries repeat the check after resetting to the fetched branch. A conflict rejects the whole proposal before any file is written. Unrelated upstream changes do not conflict.

### Results

Invariants:

- A result is recorded on the review row once, from the finished job (save and sync flags, conflict paths, and the last 16,000 characters of the log) or from the denial, before it is sent. A stopped job maps from the flags it recorded, like a failed one. A job that the abandoned-job sweeper ended never persisted its flags, so its result is `unknown`: the files may or may not have been saved, and the agent is told to check.
- PrairieLearn sends the result as the POST body of the review's `outcome` endpoint and marks it delivered when the DO acknowledges it. Sending is retried by a cron sweep every minute and by Resume; if PrairieLearn stopped before recording an approval's result, the sweep rebuilds it from the finished job. The sweep stops at the first unreachable response, reports a result that has stayed undelivered for an hour to Sentry once, and after a week retires the result from the sweep with a log entry; Resume still sends a retired result. The Worker never asks PrairieLearn for a result.
- The DO accepts a result keyed by review ID. A repeated identical result is acknowledged again, as is one for a review ID the DO does not hold: either the agent already received it or the ID was never valid, and PrairieLearn only sends IDs it read from the DO. A different result for the review the DO holds, or one of another kind, is refused with 409, which PrairieLearn treats as final.

### Delivery to the agent

Invariants:

- Delivery is a function of the saved record: whenever the record is saved idle (`offline` or `waiting_for_user`) with a result to deliver, and on wake, the DO schedules `deliverWaitingResult`. The callback runs after whatever released the sandbox has finished and, on wake, after the chat SDK's own restart recovery, so it cannot interleave with either. It claims the conversation synchronously by setting `waiting_for_agent`, so there is never more than one delivery in flight.
- The delivery turn continues the last assistant message with plain-language text stating the result, what to do next, and any save or sync output; the agent never sees the result's structure or the review ID. Before a local save is delivered, the Worker advances the local baseline described below.
- The turn carries `clientUserMessageId = review:<id>`. If an earlier attempt's acceptance was lost, the thread's latest user message already has that ID and the input is not submitted again. A thread started for the delivery turn cannot contain an earlier attempt and is not checked, because Codex cannot list a thread's history before its first message.
- Once Codex accepts the turn (or reports the earlier acceptance), the DO writes the `data-turn` marker and drops the snapshot, so new messages are admitted, including a fresh review in the same turn. A delivery that fails before acceptance leaves no marker.
- A delivery turn that ends before acceptance, because it failed or was stopped, marks the result as waiting for Resume; a wake, turn end, or automatic recovery does not repeat it. Explicit Resume clears that mark. A failure blocks the conversation, and its banner offers Resume; after Stop, the review card offers it.

### What stops things from happening twice

Each mechanism keys on the review ID or the slot, never on what was asked, so it holds for every kind.

| Risk                                                              | Mechanism                                                                                                                               |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Two reviews waiting at once                                       | The DO has one slot. A request is refused while it is filled, and the slot is checked again after any wait                              |
| Two decisions, from two tabs or from auto-approval racing a click | The unique `(course_agent_conversation_id, agent_review_id)` key: the first insert wins, and a later decision must match it or gets 409 |
| A losing approval saving files                                    | Its job is prepared before the insert and stopped when the insert loses                                                                 |
| Two results for one review                                        | `result` is written only while it is null, so the save and the sweep can both try                                                       |
| A result sent twice                                               | The DO acknowledges an equal result again and refuses a different one                                                                   |
| A result never sent                                               | The sweep and Resume resend until the DO acknowledges                                                                                   |
| Two delivery turns                                                | `deliverWaitingResult` claims the conversation before it waits on anything                                                              |
| A result told to the agent twice                                  | The delivery turn's input is tagged `review:<id>` and is not submitted if the thread already has that tag                               |
| A failing delivery repeating                                      | `waitsForResume`, cleared only by an explicit Resume                                                                                    |
| A denial by message told twice                                    | `deniedByMessage` is cleared when that message's turn is accepted                                                                       |
| An approved read covering another read                            | The course data route compares the read with the row's `request`                                                                        |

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

## Local course sources

In PrairieLearn development mode, the owner-scoped creation route archives the authorized course directory and uploads it to the service-authenticated `POST /conversations/local` endpoint. The Worker chooses the R2 key; neither the browser nor the agent supplies a host path. The source and model are pinned at creation. Local sandboxes have no repository outbound route and require no GitHub token.

For courses in Git, PrairieLearn uses `git fast-export` and `git fast-import` to copy history reachable from `HEAD`, filtered to the course directory. The original directory prefix is retained so no additional history rewrite is needed. Only the new repository’s metadata is included; host Git configuration and unrelated repository contents are excluded. Current course files are copied over the imported index, preserving uncommitted additions, modifications, and deletions. Courses without Git history use just their current files.

The initial archive survives startup failures and retries. Execution unpacks it into an isolated repository and commits a private baseline on top of the imported history. `/workspace/session/course` links to the course directory within that repository; checkpoints preserve the repository, link, and native thread normally. After the first checkpoint is committed, deletion of the initial archive is scheduled with retries. Later sandboxes restore the latest checkpoint. Host course files are not changed by sandbox initialization or execution.

Local conversations also expose `request_changes`, as a development convenience rather than a replica of saving through Git. Capture compares the sandbox checkout against `refs/prairielearn/saved`, which starts at the initial uploaded commit; ordinary agent commits do not advance it. Proposed bytes are persisted with the pending review, so review generation and approval do not need a live sandbox.

With `fileEditorUseGit: false` in development, PrairieLearn builds the diff against the files currently on disk and saves through the local upload/delete editor workflow, overwriting those files. There is no conflict check. The course must remain a Git checkout: the editor reads and updates local commit hashes but does not commit, fetch, or push.

The result uses `publication.status = saved_locally` for a local save and `published` for a Git commit/push. Sync success or failure is reported separately. Before continuing the agent after a local save, even if sync fails, the Worker commits the approved paths onto `refs/prairielearn/saved` using a temporary index, leaving the agent's working tree, index, and `HEAD` untouched. Denial or failed saving leaves the ref unchanged. Checkpoints preserve the ref, so removing the source archive does not lose the baseline.

Resume restores the checkpoint. To import newer local course files, start a new conversation; the old conversation retains its private edits.
