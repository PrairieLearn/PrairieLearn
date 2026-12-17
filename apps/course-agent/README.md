# Course agent

A Cloudflare Worker backend that coordinates PrairieLearn course agent conversations, running Codex sessions in Cloudflare Sandboxes to create and modify course content.

## Local usage

Start with a working [native PrairieLearn development setup](../../docs/dev-guide/installingNative.md) and Docker running. Run the following commands from the repository root.

Copy the secrets template:

```sh
cp apps/course-agent/.dev.vars.example apps/course-agent/.dev.vars
```

Set `OPENAI_API_KEY` and `PL_SERVICE_TOKEN` in `apps/course-agent/.dev.vars`. `PL_SERVICE_URL` defaults to `http://localhost:3000` in `wrangler.jsonc`; set it in `.dev.vars` if your local PrairieLearn origin differs. Generate a service token with:

```sh
openssl rand -hex 32
```

Add the following to `apps/prairielearn/config.json`, replacing `PL_SERVICE_TOKEN` with the same service token:

```json
{
  "isEnterprise": true,
  "courseAgentServiceUrl": "http://127.0.0.1:8790",
  "courseAgentServiceToken": "PL_SERVICE_TOKEN",
  "features": {
    "course-agent": true
  }
}
```

Start the Worker:

```sh
pnpm --filter @prairielearn/course-agent dev
```

In another terminal, start PrairieLearn:

```sh
make dev
```

### Testing the course agent

You can test the course agent in a course if:

- It is not an example course.
- It has the `course-agent` feature enabled.
- Both the effective and authenticated user have Owner permissions.

Navigate to the course, then click the Course Agent button in the bottom right corner.

With `fileEditorUseGit: false`, approved changes are saved locally without committing to Git. To commit and push approved changes, set `fileEditorUseGit: true` in `apps/prairielearn/config.json`, configure the course repository and branch, and configure PrairieLearn’s Git credentials with write access. Set `GITHUB_READ_TOKEN` in `apps/course-agent/.dev.vars` to a token with read access to that repository so the agent can clone and fetch it.

## Review limits

Each review supports at most 100 changed files, with a 1 MiB limit on each original or proposed file and a 20 MiB aggregate limit counting base64-encoded original and proposed contents. Binary files such as images are supported. Executable files, symlinks, and file-mode changes are unsupported and cause the review to fail.

## Sandbox image

The sandbox image (`container/Dockerfile`) is Debian slim with Codex's app server, a few CLI tools, and Python with pandas and numpy for analyzing course data. It has no Node.js, so the agent can't run `node`, `npm`, or `npx`. Each sandbox installs the Codex config from `container/codex-config.toml` into its workspace, and installs it again after restoring a checkpoint.

PrairieLearn sends the course's timezone with the course context. New threads get rules for stating times in it, and before starting each runner the sandbox sets its system timezone (`/etc/localtime` and `/etc/timezone`) to it, or to UTC when the zone is missing or unknown. Codex tells the model the date and zone from that clock, including in threads that started before the zone was known or before it changed, and commands such as `date` print course-local times. A changed zone reaches the clock when the next runner starts.

A new sandbox keeps its workspace (`/workspace/session`) on ext4 in a sparse image file, because checking out a large course to the container's btrfs disk takes about twice as long. If the image cannot be made, the workspace is on the disk directly and an error is reported.

`SANDBOX_INSTANCE_TYPE` selects the Cloudflare instance type for each environment: a named type, or a custom size as JSON. It is 4 vCPUs with `standard-2`'s memory and disk, because checking out large courses is CPU-bound and Cloudflare bills CPU only while it is in use.

To upgrade Codex, update the release version and the asset's SHA-256 digest (shown on the GitHub release) in the Dockerfile. Then update the feature flags in `container/codex-config.toml` to match the new release.

## Repository cache

Cloning a large course repository takes most of a new conversation's startup. After cloning, a sandbox archives the clone's `.git` directory to the checkpoint bucket before the agent runs, along with a small record of that archive named for the course, repository, and branch (`repository-snapshots/<course ID>/<owner>/<repository>@<branch>.json`). For a large course this adds a few seconds to that one startup.

A later GitHub-backed conversation in the same course, on the same repository and branch, finds the record, restores the archive, fetches the branch tip, and checks it out, so it downloads from GitHub only what changed since the archive was saved. If the record is missing, or the archive cannot be restored or fetched, the sandbox clones as it would without one.

A copy belongs to one course. Repository names can change hands, so a copy found by name alone could give one course another's files; two courses that use the same repository each keep their own copy.

A course's copy is replaced when it is more than 14 days old or a restore fails: the sandbox then clones, saves the new archive, and deletes the old one. Until then each conversation fetches everything the branch has gained since the copy was saved. The copy also keeps objects for files the branch has since deleted, and a restored sandbox has them in its object store, so the age limit also bounds how long those deleted files persist. When several sandboxes replace the same copy at once, the first new archive is kept and the others are deleted. Only a sandbox that has just cloned writes an archive, so it holds nothing but what GitHub served. Conversations started from local files are unaffected.

## Skills

Skills in `container/skills/` are copied to `/etc/codex/skills`, where Codex loads them as admin-scoped skills: read-only for the agent and outside the checkpointed workspace, so every sandbox uses the image's version. Codex lists each skill's name and description in every turn's context and has the agent read the skill's `SKILL.md` when a task matches its description, so put guidance for a specific kind of task in a skill rather than in the instructions in `src/conversation/instructions.ts`. Codex's own bundled skills are disabled in `container/codex-config.toml`. Codex also loads skills from a course's `.agents/skills` and `.codex/skills` directories.

- `prairielearn-questions` has rules for writing and editing questions.
- `diagnose-assessment-issues` finds problems in an assessment from past results and the question source, using the course data tools, and reports recommended edits.
- `copy-course-instance-to-new-term` copies a course instance for a new term: it maps every date onto the new term's academic calendar by week of instruction and removes per-student rules.
- `share-course-content` shares questions with other courses or publicly, shares assessments and course instances publicly and stops sharing.

Skills must work with what the sandbox has: the course checkout, the tools in the image, web search, and the course data tools. The agent can't open PrairieLearn pages or sync the course itself, so a skill has it submit edits for review and tell staff what to check afterwards.

## Web access

The agent can search the web and read pages through Codex's `web.run` tool, for example to check PrairieLearn documentation or an institution's academic calendar. Codex sends these commands to the model endpoint, and the Worker forwards them to OpenAI, which performs the searches and page reads. The container itself has no internet access. The Worker forwards only the commands it recognizes, sets the search settings itself, and refuses OpenAI-hosted tools in model requests, because the agent can send requests to the model endpoint directly. Searches and page addresses leave PrairieLearn, and page content is untrusted: a page could ask the agent to put course content in a URL it opens.

## Course data

The agent reads course data with two tools. `list_course_datasets` lists the datasets and their columns, and `get_course_data` downloads the selected columns of one dataset's rows, optionally filtered, sorted, and limited, as a JSONL file in `/workspace/session/course-data/`. The Worker streams rows into the file and stops at 25 MB, at a row boundary, telling the agent the file is incomplete. Some columns, such as submitted answers, can be large; uploaded files are left out. Datasets identify students and staff only by IDs, never by name, UID, or email. The agent analyzes the files with Python scripts saved in the same directory. Downloads and scripts are kept in checkpoints, so they survive the sandbox's idle shutdown; checkpoints therefore contain student data.

The Worker serves both tools from PrairieLearn's internal tool routes (`/pl/course/:course_id/course_agent/tools/list_course_datasets` and `…/tools/get_course_data/:dataset`), at the origin in `PL_SERVICE_URL`. It authenticates with `PL_SERVICE_TOKEN` and names the conversation, and PrairieLearn applies that conversation's user's permissions: only users who can use the course agent in the course (its owners, including institution administrators) can read its data, and only for the conversation's course. Administrator access never applies to the agent. Reads of student data, such as attempts and submissions, only return course instances where the user has student data access, and PrairieLearn sends notes about the result, such as the course instances it left out, in an `X-Course-Data-Notes` header that the Worker passes to the agent. Files the agent already downloaded stay in the conversation's checkpoint, so removing access stops new reads but not those files. The container itself never calls PrairieLearn.

`migrate_assessment_allow_access` converts an assessment's legacy `allowAccess` rules to `accessControl` with PrairieLearn's converter, the one behind the **Migrate to modern format** button. The Worker sends the rules the model gives it, with the model's fallback release date, to `/pl/course/:course_id/course_agent/tools/migrate_assessment_allow_access`, which is authenticated and authorized like the course data tools and changes no course files. The model gets the `accessControl` array with the converter's notes, or the converter's errors when the rules can't be converted, and edits `infoAssessment.json` itself.

For changes outside the course files, such as closing an issue, adding students to a student label, managing publishing extensions, or changing assessment instance time limits, the Worker fetches PrairieLearn's action catalog at thread start and registers one deferred dynamic tool per action under the `course_actions` namespace. Unless the conversation is set to always approve, the chat shows a card asking the instructor, and the action runs, as the conversation's owner, once they approve it. The Worker fetches the catalog and runs actions through PrairieLearn's internal tools route (`/pl/course/:course_id/course_agent/tools/actions`), authenticated the same way. See [Actions](CONTRACT.md#actions).

## Requests to PrairieLearn

The Worker calls PrairieLearn's API at the origin in `PL_SERVICE_URL` to resolve the pages the agent offers to open (`/pl/api/v1/course/:course_id/agent_navigation`). It authenticates with `PL_SERVICE_TOKEN` and names the conversation, and PrairieLearn applies that conversation's user's permissions, only for the conversation's course. The container itself never calls PrairieLearn.

## Usage limits

The Worker meters the agent's model requests and web searches and reports them to PrairieLearn at `POST /pl/api/course-agent/conversations/{id}/usage`, which answers whether the agent may continue. PrairieLearn prices token usage with `costPerMillionTokens` and each web search command at `courseAgentWebSearchCallCostDollars`, records each report once in `course_agent_usage_reports`, and limits each user's spending across courses and conversations using the limits in `courseAgentPlans`. The first entry is Free (default $2 per fixed five-hour UTC window and $10 per week, resetting Monday at 00:00 UTC). Each subsequent entry specifies a unique Stripe product and higher session and weekly limits in the same proportion.

A model or search request waits for PrairieLearn only when its last decision is more than 60 seconds old, which in practice means once per turn. Unsent usage is reported 30 seconds after it is recorded, which also keeps the decision fresh, and again when the turn ends; if PrairieLearn is unreachable, the report is retried with backoff. Each report carries an ID the Worker mints, so a retried report is not counted twice. If PrairieLearn is unreachable or rejects a report, a model request that needs a decision fails with a 503 that Codex retries, resending the same report, and a rejection is reported to Sentry. A provider request whose final usage never arrives, because its stream dropped or the turn was stopped, is charged an estimate from its size and how long it was generating, since OpenAI reports no usage for a cut-off stream. While ad-hoc testing on 2026-12-02 did not show charges on OpenAI's spend dashboard for cut-off Responses API streams, OpenAI does not guarantee that behavior (and streaming APIs generally bill input and generated tokens up to disconnect), so we still charge an estimate rather than relying on cut-off streams being unbilled—and charging them keeps Stop from yielding output outside the usage limits. A request running when the Durable Object restarts goes unrecorded. The model outbound refuses non-streaming and background requests, non-default service tiers and stored prompts, which would bill differently from the recorded usage, and at most four provider requests run at once.

The limit is soft: it applies once a report shows it was reached, so spending can exceed it by up to about 30 seconds of usage. Reaching it stops the turn, and a message sent while limited is refused before it starts a sandbox or generates a title; Resume asks PrairieLearn whether the limit still applies, and once it no longer does, clears it and sends any refused messages to the agent. If PrairieLearn cannot be reached, Resume fails and the limit stays.

Deploy PrairieLearn with the usage route before a Worker that reports to it. The model in `OPENAI_MODEL` needs a price in PrairieLearn's `costPerMillionTokens`, or its reports are rejected and turns fail. A conversation keeps the model it started with, so keep a model's price for as long as conversations started on it are in use.

Existing deployments can keep `courseAgentSessionLimitDollars` and `courseAgentWeeklyLimitDollars`. They override the corresponding Free limits before tier validation. Migrate those values into the Free entry in a follow-up deployment. Deploy the billing routes and webhook handler everywhere before enabling paid plans.

Turning off the feature flag stops issuing new Checkout and upgrade links. Already issued links can still complete. For a hard sales pause, disable the flag, expire all open Stripe Checkout sessions with `prairielearn_type=course_agent_subscription` for this deployment, and verify there are none left. Honor any payments that completed during the pause. Keep the plan configuration, grant reader, webhooks, and reconciliation job running. For a rollback, deploy a build that retains those components and the subscription table. A pre-billing build cannot enforce paid limits or honor meter resets. If a full rollback is unavoidable, suspend billing in Stripe and reconcile affected accounts before resuming sales.

### Scout access state machine

The states are the limits PrairieLearn enforces. Pro and Max illustrate a deployment with two paid products. The default configuration has only Free.

```mermaid
stateDiagram-v2
    [*] --> Free
    Free --> Pro: Checkout confirms Pro
    Free --> Max: Checkout confirms Max
    Pro --> Max: Portal confirms upgrade
    Max --> Pro: Scheduled change takes effect at renewal
    Pro --> Free: Access ends
    Max --> Free: Access ends
```

### What Stripe manages

Stripe owns prices, invoices, Checkout, proration, payment retries, cancellation and the renewal schedule. PL maps products to plan IDs. Monthly USD prices must increase with the configured tiers because Stripe uses the price difference to schedule downgrades.

| Choice                             | Effective date                            | Usage               |
| ---------------------------------- | ----------------------------------------- | ------------------- |
| Free to Pro or Max                 | When Stripe confirms payment              | Reset both windows  |
| Pro to Max                         | When Stripe confirms the prorated upgrade | Reset both windows  |
| Max to Pro                         | Next renewal                              | Carry usage forward |
| Any paid tier to Free              | End of the paid period                    | Carry usage forward |
| Replace or undo a scheduled change | Original renewal date                     | No reset            |

Settings and the plan picker read the next phase and date from Stripe. Selecting Free cancels renewal. Selecting **Keep** restores renewal on the current plan. To upgrade a plan scheduled to end, first explicitly keep it. Abandoning an upgrade must never silently restore renewal.

Stripe Checkout and the customer portal confirm purchases and initial paid plan changes. The portal restricts changes to scheduled subscriptions, so PL also offers a confirmation for cancellation, reversal and replacing a pending change. PL checks the selection against a fresh Stripe snapshot before editing the schedule. For example, a Max user can choose Pro, then Free, then Pro. Only the final confirmed choice takes effect. If attaching a schedule to a cancellation succeeds but changing the next phase fails, the schedule still ends in cancellation. Refresh settings after an interrupted request to see what Stripe accepted.

### What PrairieLearn manages

Scout needs the user's plan on every limit check. One local query selects the eligible grant and sums usage reports across courses for both fixed windows. We store neither window totals nor a future plan. An upgrade sets `usage_reset_at` once. Each sum starts at the later of the window boundary and the most recent reset, even after cancellation. A downgrade can leave someone over the lower limit.

PL stores the user, Stripe subscription ID, last granted plan, Stripe status, reset timestamp and scheduled access cutoff. Free requires no subscription row. The cutoff prevents a delayed cancellation webhook from extending paid access. A missed reversal can temporarily remove paid access, and a missed downgrade can temporarily leave higher limits in place.

### How changes reach PL

- **Signed webhooks** trigger normal synchronization. Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` and `invoice.paid`. The last event covers payments that settle after activation.
- **Billing returns and settings** refresh access without waiting for webhook delivery. Normal chat and usage checks never contact Stripe.
- **Daily reconciliation** refreshes known open subscriptions and discovers missed purchases, even during a sales pause. This repairs missed events for people who never revisit settings.

Each path reads current state from Stripe and verifies ownership. If another sync writes while the Stripe request is in flight, PL discards the stale result and retries. A changed grant and its audit event commit together. The audit context records the sync source and, for webhooks, the Stripe event ID and type. Replays with no state change write nothing.

### Payment recovery

Configure retries, recovery emails and cancellation after exhausted retries in Stripe. A policy that leaves subscriptions past due indefinitely also extends Scout access indefinitely. Verify the payment recovery link and retry policy before launch.

- An `active` subscription needs a paid invoice to increase access. A `trialing` subscription grants the configured trial tier. A higher grant resets both meters once. A renewal or repeated event leaves usage intact.
- `past_due` keeps the last grant (Free if the first payment failed, or the last paid invoice’s tier if the original webhook was missed). The user can manage payment in Stripe. Upgrades are blocked until payment recovers.
- `incomplete`, `incomplete_expired`, `paused`, `unpaid` and `canceled` grant no paid access. Unpaid users can still open the billing portal. Free limits apply to usage since the latest upgrade within each window, even after cancellation.
- Exhausting either window blocks Scout without changing the tier. Usage can resume once both windows have room or a confirmed upgrade resets them.

### Verify a deployment in Stripe test mode

1. Reach the Free limit and complete Pro Checkout. Confirm both meters reset. Use Scout again and confirm the prorated Max upgrade resets both meters a second time.
2. With some Max usage, schedule Pro, switch to Free, then switch back to Pro. Reload settings after each confirmation. Only the next plan should change. Advance a Stripe test clock past renewal and verify Pro limits apply.
3. On a separate subscription, fail a renewal. Follow the recovery email link and check that it opens the correct payment update page. Recover the payment and verify the same tier resumes without resetting usage. Repeat without paying and verify Free limits apply once Stripe cancels the subscription.
4. Resend a signed event from before the last change. Check that the current grant and reset timestamp stay unchanged.

## Attachment retention

Attachments and their thumbnails are stored in the checkpoint bucket under `uploads/`. A bucket lifecycle rule deletes them 30 days after upload, whether or not the conversation is still in use, and R2 removes an expired object within about a day. The conversation keeps the message, but a sandbox started after that no longer has the file.

The Worker does not create the rule. PrairieLearn's deployed environments define it in Terraform alongside the bucket, so a bucket created any other way keeps attachments until it is given one.

Only the uploaded files expire. A sandbox checkpoint holds the agent's workspace and thread history, so anything the agent copied or printed from an attachment lasts as long as the checkpoint.

## Deployment environments and monitoring

Use `pnpm --filter @prairielearn/course-agent deploy --env staging` or `--env production`. Set `CLOUDFLARE_ACCOUNT_ID` to the target Cloudflare account when deploying. The top-level configuration is for local development. Each named environment has its own Worker, Durable Object bindings/storage, checkpoint bucket, model/deadline vars, and secrets. Resource bindings and container configuration are repeated explicitly because Wrangler does not inherit them into named environments.

Create the matching checkpoint bucket and configure `PL_SERVICE_TOKEN`, `OPENAI_API_KEY`, and (for GitHub course sources) `GITHUB_READ_TOKEN` separately for each deployed environment. `PL_SERVICE_URL`, the PrairieLearn origin that receives usage reports and the Worker's other requests, is a plain variable set for each environment in `wrangler.jsonc`. Configure PL to use the matching Worker URL and service token. Do not point staging at production conversation storage or checkpoints. No deployment or resource provisioning is performed by local checks.

Every object in the checkpoint bucket lives under a prefix that names its kind, so R2 lifecycle rules can be scoped by prefix:

- `checkpoints/`: sandbox checkpoints (`<id>.tar.zst`). Conversation state references them and the archive cleanup deletes them, so they must never expire by age. A checkpoint record stores only its id, so changing this prefix makes existing checkpoints unreachable unless their objects are copied to the new prefix first.
- `repository-snapshots/`: repository archives and their records. Give this prefix a lifecycle rule that deletes objects after 30 days, which must stay longer than the 14 days after which a sandbox replaces a copy. The rule removes archives left behind by interrupted saves and copies for courses, repositories, or branches no longer in use. Losing a record or archive is harmless: the sandbox clones and saves a new one.
- `local-sources/`: local course archives.

Set that environment's `SENTRY_DSN` secret (`wrangler secret put SENTRY_DSN --env <environment>`) to enable error reporting; the DSN is kept out of this public repository. `SENTRY_ENVIRONMENT` and Worker version metadata identify the deployment. Reports cover Worker handlers, Durable Object/RPC operations, and handled background lifecycle failures. Reports include request URLs without query parameters and headers, including course context, with Sentry's default sensitive-header filtering. Request bodies, cookies, IP addresses, and breadcrumbs are not attached. Model and service credentials are redacted from exception messages. Local development does not report to Sentry.

The same DSN receives what the agent sends with its `report_feedback` tool, as Sentry user feedback. Unlike an error report, it carries text the agent wrote: the task in a phrase, what it tried, and what went wrong. It is tagged with the kind of problem, its impact, the conversation ID, and the course ID; the conversation ID is `agent_conversation_id` in `course_agent_conversations`. The chat itself is not attached. The tool tells the agent not to include student information, people's names, or secrets, but only model and service credentials are redacted. An `agent_feedback` log line records the kind, impact, and feedback ID, never the text. Without a DSN, as in local development, feedback is dropped after that line.

Workers Logs is enabled for every environment, including Durable Object-managed container logs. Only console output is kept: invocation logs are disabled because Cloudflare does not document whether they redact request headers, and PrairieLearn sends the service token in `Authorization`. Console output covers reported errors and one structured line per milestone, each with a readable `message` (event, key fields, and elapsed ms) plus the same fields as JSON, with service credentials redacted. Turn lines (`turn_*`, timed from when the message arrived) cover start, sandbox prepare, course files started/ready and runner connected (which overlap), the workspace being ready, first reply delta, and finish. The sandbox prepare line includes the instance type; the runner logs its start and readiness, and the model proxy logs the first model request of each turn and when its response starts. Transitions to blocked states such as `startup_failed` are logged too. A runner that exits or never listens fails startup with its exit code, elapsed time, and container state. Nothing logs chat messages, prompts, model responses, or course file contents; command failures can include file paths and repository names.

Deploys defer Durable Object code updates for up to seven hours, so turns that are running at deploy time normally continue on the old code. Deferral is best effort: Cloudflare runtime updates and other platform restarts can still interrupt a turn earlier. A conversation that keeps starting new turns on the old code is still reset at seven hours, which interrupts any turn in progress. For an urgent fix, deploy with `--durable-objects-code-update-mode immediate`, which interrupts active turns.

### Rotating the service token

PrairieLearn sends the first token listed in `courseAgentServiceToken` and accepts every listed token from the Worker's requests. The Worker sends `PL_SERVICE_TOKEN` and accepts `PL_SERVICE_TOKEN` and the optional `PL_SERVICE_TOKEN_PREVIOUS` secret. Rotate without downtime in this order, running the Worker commands from `apps/course-agent` for each deployed environment:

1. Set PrairieLearn's `courseAgentServiceToken` to `["OLD_TOKEN", "NEW_TOKEN"]` and deploy PrairieLearn.
2. Run `wrangler secret put PL_SERVICE_TOKEN_PREVIOUS --env <environment>` with the old token, then `wrangler secret put PL_SERVICE_TOKEN --env <environment>` with the new token. Each command deploys immediately, so keep this order to avoid rejecting PrairieLearn's old token.
3. Set PrairieLearn's `courseAgentServiceToken` to `["NEW_TOKEN"]` and deploy PrairieLearn.
4. Delete the old token with `wrangler secret delete PL_SERVICE_TOKEN_PREVIOUS --env <environment>`.
