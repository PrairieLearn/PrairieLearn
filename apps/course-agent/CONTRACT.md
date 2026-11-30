# Conversation and sandbox contract

This document describes implementation invariants for maintainers. For configuration, local development, review controls, and deployment checks, see [README.md](README.md).

`Conversation` is the chat Durable Object, extending `AIChatAgent`. It decides when a user may send a message and when a sandbox must stop, back up, or recover. The chat SDK owns message history, response persistence, and browser reconnect replay.

`SandboxTurn` is an in-memory execution helper in the Conversation DO. It owns one turn's setup, cancellation, and output stream. The Conversation DO retains the Codex adapter across normal turns, so finishing a reply does not restart the native process. `CourseSandbox` is a separate DO that owns the container and private process channel. Keeping execution in one helper avoids making the conversation's lifecycle depend on individual native protocol commands.

## State ownership

The conversation's private `conversation` storage record is authoritative. It contains lifecycle, course source/model configuration, sandbox and native thread IDs, the latest committed checkpoint reference, the current deadline, and the review whose result the agent has not yet received. Updates synchronously save a replacement record before publishing status, `deadlineAt` (an ISO timestamp or `null`), and the review ID to browsers through SDK state. SDK public state is a projection, republished on wake; it is not a second source of lifecycle decisions. Chat history displays reviews but holds none of their state.

Each review fact has one owner. The DO owns the snapshot and whether the agent has received the result. PrairieLearn's `course_agent_reviews` table owns the decision, the editor job, and the result. The Codex thread is a cache of the conversation that the DO can resume, not a record the DO reconciles against.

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

JSON-RPC messages preserve Codex's wire format, with one object per WebSocket text message. A small transport adapter validates envelopes and adds/removes the version field expected by `vscode-jsonrpc`. The library owns request correlation and notification/server-request dispatch; there is no PL-owned RPC dispatcher. Outgoing requests are checked against types generated from the pinned runtime. Incoming replies and subscribed notifications use Zod schemas for the fields the adapter consumes; additional data is ignored. Initialization and interrupt acknowledgments require only a JSON object. The chat adapter subscribes only to the text, reasoning, and completion events it needs. The experimental protocol also registers a validated `item/tool/call` handler for the Worker's dynamic tools: `request_changes`, which answers as soon as the snapshot is saved, and `offer_page`, which answers once PrairieLearn resolves the page or with an error the model can act on, the course data tools `list_course_datasets` and `get_course_data`, which answer with PrairieLearn's reply or an error the model can act on, `request_data_access`, described under [Data access](#data-access), and the action tools `list_course_actions` and `request_course_action`, described under [Actions](#actions). No native request waits on a person: Codex keeps pending tool calls only in memory and cancels them when a turn or process ends.

A malformed message or invalid consumed field in a reply or subscribed notification fails the connection and rejects pending requests. Unsupported server requests receive an error; unknown notifications and late responses are ignored. Timeouts and disconnects do not retry a potentially accepted command. An interrupt response acknowledges the request; terminal confirmation and process cleanup are still required before admitting another execution after Stop. Normal turn completion retains the connection. A new connection after DO recovery replaces any orphaned runner before resuming its saved native thread.

## Streaming and reconnect

Codex output flows through the adapter into the SDK response stream, then into SDK buffering/persistence and browser delivery. A browser disconnect leaves server execution running. The SDK replays buffered output and resumes live delivery when the browser reconnects.

A Worker/DO restart loses the native connection. SDK-recorded output remains readable, but output that never reached the SDK cannot be recovered through browser reconnect. The UI warns that edits may have completed while the reply is incomplete. Explicit Resume recovers ordinary interrupted work without replaying its prompt; reconstructing missing native output remains deferred. Review results are delivered in their own turn, described below.

## Tool calls in chat history

Each Codex tool call (a command, a file change, or any other tool: MCP and dynamic tools, web searches, and Codex items this version does not know) is a `data-tool` part with ID `tool:<Codex item ID>` and data matching `ToolCallSchema` in `@prairielearn/course-agent-types`. The Worker writes it when Codex starts the item and replaces it when Codex completes it. A call still running when the stream closes is rewritten as `interrupted`. A stream can also end without that rewrite (a cancelled response or a lost Worker), so the browser treats a `running` call in any message that is no longer streaming as interrupted. The part stores Codex's fields, and the browser derives labels from them, so label changes apply to existing history.

History keeps a bounded copy: command text up to 2,000 characters, output up to 4,000 (its start and end), arguments up to 1,000, each diff up to 4,000, and 50 files per change. Paths in the course checkout are stored relative to the course root. Once a message's tool calls exceed 300,000 characters, later calls in it keep their labels but no output, diffs, or arguments, so the message stays well within a Durable Object row; Codex's own thread keeps the full record. A successful `request_changes`, `request_data_access`, or `request_course_action` call has no part, because its review shows it; a failed one does, so the instructor sees why. Catch-up omits tool calls except a one-line list of the files each completed change touched.

## Page location

Each user message may carry `metadata.location` (`PageLocationSchema`): the page the instructor was viewing, named by its path, navigation key, and course items, never its title, which can name students. The browser supplies it, so the turn passes it to Codex as `untrusted` `additionalContext` rather than in the message text. Catch-up replays text, so it labels each replayed staff line with its page.

## Input requests

The agent asks staff for decisions or missing information with Codex's `request_user_input_async` tool, which returns at once and completes an unstreamed agent message carrying the prompts. The Worker shows it as a `data-input-request` part matching `InputRequestPartSchema`. Nothing waits for an answer: staff's next message is the answer, whether sent from the input request card or typed, and it is submitted like any other message. The part is never rewritten, and catch-up includes the prompts so a restored thread knows what the next message answers.

## Opening pages for the instructor

PrairieLearn sends a page catalog (`PageCatalogSchema`) when it creates a conversation: the instructor navigation tabs a course owner always sees, each with its key (the same vocabulary as the page location), label, and params. PrairieLearn defines each param's name, description, and whether it is required, so a page that takes a new kind of name needs no Worker change. It travels in the JSON body for GitHub conversations and in the `X-PL-Pages` header for local ones, whose body is the course archive. `CreateConversationInput` is strict, so the Worker must deploy before a PrairieLearn that sends a catalog. A conversation created without one has no `offer_page` tool.

`offer_page` is a native dynamic tool, registered when a thread starts, with the catalog's keys as its `page` enum and the catalog's params as its `params` object. The DO resolves a target with `POST /pl/api/v1/course/:course_id/agent_navigation`, authenticated with `PL_SERVICE_TOKEN` and the conversation's ID, so PrairieLearn looks the names up as the conversation's user. A page or name PrairieLearn does not know fails the tool call with PrairieLearn's message. Otherwise the DO emits a `data-navigation` part (`NavigationPartSchema`) carrying the resolved URL, label, and subtitle, which the chat shows as a link. The page changes only when the instructor follows it.

`offer_reload` is registered the same way for every thread and takes no arguments. It emits a `data-reload` part with no data, which the chat shows as a button that reloads the page the instructor is viewing when they click it. The agent uses it once approved changes are saved and synced and the instructor is already on a page that shows them.

## Reviews

A review is a request from the agent that an instructor approves or denies in PrairieLearn, with the outcome delivered back to the agent in a later turn. It is a snapshot of the agent's file edits (`changes`), a request for access to course datasets (`data_access`, described under [Data access](#data-access)), or a request to run an action (`action`, described under [Actions](#actions)). All kinds share the slot, the decision row, result delivery, denial by message, and the approval mode. Reviews, results, chat parts, and decision rows all name their `kind`; ones saved before kinds existed are not supported, and their cards say the review is no longer available. Each fact has one owner:

| Fact                                               | Owner                                       | Held in                                                                                  |
| -------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Review ID, snapshot (paths, base commit, contents) | Conversation DO                             | Private record; file contents in separate durable entries                                |
| Whether the agent has received the result          | Conversation DO                             | Private record (`review` is dropped once Codex accepts the delivery turn)                |
| Decision, editor job, result, delivery bookkeeping | PrairieLearn                                | `course_agent_reviews`                                                                   |
| Diff shown to the instructor                       | PrairieLearn, computed on request           | Saved contents plus immutable Git objects in the course checkout; never the live sandbox |
| Where each delivery turn began in chat history     | Conversation DO, written once Codex accepts | A `data-turn` part with a one-line summary, used only to catch up a restored thread      |

Chat history shows a review as a `data-review` part containing only its ID and kind; the card loads everything else from PrairieLearn, so history is never rewritten to record a decision or result.

### Capture

`request_changes({})` is a native dynamic tool handled by the DO. `CourseSandbox.captureReview()` uses Git to find tracked changes against the base commit and untracked files, then reads them through the sandbox SDK; agent tools are not paused, so concurrent writes may produce a mixed snapshot, and approval saves the captured bytes regardless of later edits. The tool returns as soon as the snapshot is saved, telling the agent the decision arrives in a later message, and the turn continues. Only one review may await its result: another call, a call with no changes, or one whose turn stopped or failed during capture returns an error and records nothing. See [Reviewing course edits](README.md#review-limits) for supported file types and size limits.

### Approval mode

PrairieLearn owns the approval mode; the Worker does not know it exists. One mode covers both kinds of review. Each conversation has its own mode in `course_agent_conversations.approval_mode`: `approval_required` (the default), where the instructor decides each review, or `always_approve`, where PrairieLearn approves it for them. A new conversation starts in the mode the browser shows, which is the last mode the user picked in that course (`course_agent_user_settings`). Changing the mode is a Postgres write and applies to the next review.

After recording a review, the DO requests auto-approval from PrairieLearn through the service-authenticated `POST /pl/api/course-agent/conversations/:id/reviews/:reviewId/request-auto-approval` endpoint with the review's `{ kind }`, in both modes, and waits up to 30 seconds for `{ approved }`. Under `approval_required` PrairieLearn answers `false` at once. Under `always_approve` it checks that the conversation's owner can still use the course agent in the course, then records the approval as theirs through the same decision path, with the same checks, as the "Approve once" button, fetching the snapshot from the DO as that path does, and answers `true`. The DO then emits the review's `data-review` part, with `autoApproved: true` only when PrairieLearn answered `true`; the browser shows that review as one line instead of a review card. A failed, refused, or timed-out request counts as not approved, so the review waits for the instructor as usual; if PrairieLearn approved it but the DO stopped waiting first, the card loads it as already decided. The agent gets the same `request_changes` result in both modes and receives the outcome later, like any other.

### Data access

The agent asks for access to datasets, not for approval of queries. `request_data_access({ datasets })` fills the slot with a `data_access` review naming them, then requests auto-approval as above. In either mode PrairieLearn first fetches the review and refuses one that names an unknown dataset with `400 { message }`; the DO clears the slot, shows no card, and returns the message as a failed tool call. A second request while one waits is refused, so parallel calls cannot replace the slot.

- **Ask first:** the DO emits the `data-review` part and tells the agent to end its turn, saying what it will do with the data. The instructor's decision is recorded with a result of `{ kind: "data_access", datasets, decision }` and no job, and delivered like any other.
- **Auto-approve:** PrairieLearn records the approval through the same decision path before it answers. The DO settles the review within the tool call, so no delivery turn follows, even if the outcome arrives first; it emits the part with `autoApproved`, and the tool reply says the datasets may be read for the rest of the turn.

An approval is a permission, not a read. The running turn holds its review ID and datasets in memory, from the inline auto-approval or from the start of an approved delivery turn, whose input is built from the result alone. `get_course_data` sends `X-Course-Agent-Review` with that ID when the turn holds an approval listing the dataset. The course data route serves rows only if the header names an approved `data_access` row of the conversation that lists the dataset; otherwise it answers `403` and tells the agent to request access first. The approval ends with the turn: PrairieLearn does not know when a turn ends, so the DO enforces that. `list_course_datasets` holds no course data and never needs access.

### Actions

An action is a change outside the course files, such as inviting students, that PrairieLearn runs only when a decision approves its request. PrairieLearn's registry (`ee/lib/course-agent/actions/`) defines each action's description, input schema, required roles, the sentence the card shows, and the run, which calls the function the matching PrairieLearn page calls. `list_course_actions` reads the catalog from `GET /pl/course/:course_id/course_agent/actions` and never needs approval. `request_course_action({ action, input })` fills the slot with `{ kind: "action", action, input }` and requests auto-approval as above.

- **Checked twice, as the user it runs as:** in `request-auto-approval`, in either mode, PrairieLearn checks the request as the conversation's owner: the action exists, the input parses, and the owner has the roles, with student data roles looked up per course instance. A failed check is `400 { message }`, returned to the agent with no card. On approval it checks again, because roles can change while a card waits, and runs as the instructor who approved, or under Auto-approve as the owner.
- **One transaction:** the run and the decision row commit together, so an action runs at most once. A run that throws changes nothing and is recorded as `outcome: { status: "failed", message }`. Work that must follow the commit, such as sending a score to the LMS, runs after it.
- **Result:** `{ kind: "action", action, input, decision, outcome? }`, delivered like any other. Under Auto-approve PrairieLearn sends it before answering, so the DO settles the review within the tool call and replies with the outcome; if the outcome has not arrived, the review waits and is delivered in a later turn.

### Decision and saving

The authenticated, CSRF-protected decision endpoint checks course edit permission and conversation ownership, then that the DO still has the review and that the course source, repository, and branch match the snapshot. The unique review key makes the first decision win; a repeated decision must match it. An approval of file changes prepares its editor job before recording the decision with the job's ID, so a losing concurrent approval stops its job before it runs. A denial, and either decision on a data access request, records its result directly; an approved action records its result with its run. A decision does not wait for the agent's turn to end. Diff failures keep the review pending with Deny available and Approve disabled.

Approved files go through `MultiEditor` (upload and delete editors) and `Editor.executeWithServerJob()`, so saving uses the file editor's course lock, path validation, Git attributes and filters, and sync. With Git editing, a pre-write hook under the course lock checks every affected file against its reviewed original, including expected absence for new files, fetching and resetting to the remote branch first when the checkout lacks the reviewed base; push retries repeat the check after resetting to the fetched branch. A conflict rejects the whole proposal before any file is written. Unrelated upstream changes do not conflict.

### Results

Invariants:

- A result is recorded on the review row once, from the finished job (save and sync flags, conflict paths, and the last 16,000 characters of the log) or from the denial, before it is sent. A stopped job maps from the flags it recorded, like a failed one. A job that the abandoned-job sweeper ended never persisted its flags, so its result is `unknown`: the files may or may not have been saved, and the agent is told to check.
- PrairieLearn sends the result as the POST body of the review's `outcome` endpoint and marks it delivered when the DO acknowledges it. Sending is retried by a cron sweep every minute and by Resume; if PrairieLearn stopped before recording an approval's result, the sweep rebuilds it from the finished job. The sweep stops at the first unreachable response, reports a result that has stayed undelivered for an hour to Sentry once, and after a week retires the result from the sweep with a log entry; Resume still sends a retired result. The Worker never asks PrairieLearn for a result.
- The DO accepts a result keyed by review ID. A repeated identical result is acknowledged again, as is one for a review ID the DO does not hold: either the agent already received it or the ID was never valid, and PrairieLearn only sends IDs it read from the DO. A different result for the review the DO holds, or one of the other kind, is refused with 409, which PrairieLearn treats as final.

### Delivery to the agent

Invariants:

- Delivery is a function of the saved record: whenever the record is saved idle (`offline` or `waiting_for_user`) with a result to deliver, and on wake, the DO schedules `deliverWaitingResult`. The callback runs after whatever released the sandbox has finished and, on wake, after the chat SDK's own restart recovery, so it cannot interleave with either. It claims the conversation synchronously by setting `waiting_for_agent`, so there is never more than one delivery in flight.
- The delivery turn continues the last assistant message with plain-language text stating the result, what to do next, and any save or sync output; the agent never sees the result's structure or the review ID. Before a local save is delivered, the Worker advances the local baseline described below.
- The turn carries `clientUserMessageId = review:<id>`. If an earlier attempt's acceptance was lost, the thread's latest user message already has that ID and the input is not submitted again. A thread started for the delivery turn cannot contain an earlier attempt and is not checked, because Codex cannot list a thread's history before its first message.
- Once Codex accepts the turn (or reports the earlier acceptance), the DO writes the `data-turn` marker and drops the snapshot, so new messages are admitted, including a fresh review in the same turn. A delivery that fails before acceptance leaves no marker.
- A delivery turn that ends before acceptance, because it failed or was stopped, marks the result as waiting for Resume; a wake, turn end, or automatic recovery does not repeat it. Explicit Resume clears that mark. A failure blocks the conversation, and its banner offers Resume; after Stop, the review card offers it.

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
