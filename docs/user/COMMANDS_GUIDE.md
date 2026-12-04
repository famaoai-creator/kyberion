# Commands Guide

Task-oriented notes for the everyday `pnpm kyberion <command>` commands. The full, generated list of every command and script is the [CLI Reference](../CLI_REFERENCE.md); first-time setup is in [QUICKSTART](../QUICKSTART.md). Any command accepts `--help` and prints its usage without side effects.

Most commands print readable text and accept `--json` for scripting. Paths you pass must live inside the repository; scratch files belong under `active/shared/tmp/<job>/`.

## Ask, decide and stay informed

### `ask`

Say what you want in plain words. Kyberion resolves the intent, then explains, clarifies, or runs it through the governed route (approval gates still apply).

```bash
pnpm kyberion ask "summarize this week's meeting minutes"
pnpm kyberion ask --explain "book a room for Friday"   # show how the request was interpreted first
```

### `inbox`

Deliverables Kyberion produced for you. With no flag it lists the latest 30 entries (`●` unread, `○` read, `✔` accepted).

```bash
pnpm kyberion inbox                      # list
pnpm kyberion inbox --read <entry-id>    # mark as read
pnpm kyberion inbox --accept <entry-id>  # accept (records that you take responsibility for its use)
pnpm kyberion inbox --read-all [--match <text>]
```

### `notify`

Show or set where Kyberion notifies you by default.

```bash
pnpm kyberion notify                      # print the current preferences (JSON)
pnpm kyberion notify --set slack:<target> # surface:target; surfaces: slack, imessage, telegram, discord, inbox
pnpm kyberion notify --set inbox          # local fallback, no bridge needed
```

### `memory`

Working memory for notes that outlive a session.

```bash
pnpm kyberion memory capture --content "Prefer morning meetings" [--section <name>]
pnpm kyberion memory list [--scope <scope>] [--status <status>]
pnpm kyberion memory read --path <active-path>
pnpm kyberion memory promote --path <active-path> --summary "<why this is durable>"
```

`capture` writes to the personal tier by default; `promote` only nominates a note for promotion, it does not publish it.

### Evaluate a reply and track Dot intake

In Concierge Ask, a saved answer offers a usefulness rating beside the
reply. Submit or change it without running the request again. Intake
acknowledgements and replies awaiting clarification or approval do not
offer a rating. Terminal HUD displays the review command when a work
evaluation produces a candidate.

An organization-scoped CLI Ask that a Dot accepts prints a `dot intake`
status command. Project requests prefer a matching project Dot, with the
organization Dot as a fallback. Repeating the same accepted request within
the intake replay window returns the original event ID for status tracking.
When the CLI verifies your tenant membership, the receipt also includes a
`--watch` command. It waits up to one minute for recorded work results
and distinguishes approval waits, rejected requests, and unavailable evidence. If the request is still
pending, rerun the same command without resubmitting the request. Use
`pnpm kyberion dot intake DOT_ID --mine` to recover your 20 most recent
requests for that Dot after closing the terminal. Recent completed or
blocked work is also reported in the verified requester’s personal Inbox
when the Dot supervisor is running. Open `pnpm kyberion inbox --json`
in your personal scope to read these notices. The Inbox entry links back to the
scoped result command and carries no work output.

Slack, Discord, Telegram, and iMessage can include rating commands below
an answer. Copy one command into the original thread from the same account.
Submitting a rating again for that reply updates it without rerunning the
request. The latest 100 reply evaluation links remain available per scope.
Submitted ratings have their own retention window. Approval and clarification
replies retain their existing actions.

## Run a reviewed TaskScenario

TaskScenario execution remains a preview by default. Add `--json` for a
structured preview. With a configured
owner identity and completed profile, use
`pnpm task:run email-filter-and-organize --execute` to produce the reviewed
email filter draft within the owner's personal artifact scope. The command
checks the exact reviewed template before running. A successful run started
under your verified local operator identity includes `feedback_actions`.
Use the helpful or missed command from that receipt. To reopen the actions,
run `pnpm task:run <scenario-id> --result <run-id>` in the same scope.
When the evaluation produces an improvement candidate, its `review_argv`
opens it with `pnpm kyberion improvements --review <candidate-id> --personal`.

For `daily-email-triage`, configure the signed-in Google Workspace account
and initialize the profile with
`pnpm task:init daily-email-triage --answers-json '{"mailbox":"inbox","reply_policy":"draft only"}'`.
Then run `pnpm task:run daily-email-triage --execute`. It reads the
authenticated Gmail inbox and returns two personal draft paths under the
same run ID. Custom mailbox selection, sender filters, and tone overrides
are unavailable in this draft binding.

Ask `pnpm kyberion ask 'sales-inbound-response の使い方を教えて'` to
see the preview and profile commands without running the task.
For `sales-inbound-response`, store the inquiry in your personal Artifact
scope and set `inquiry_path`, `lead_criteria`, `reply_tone`, and
`proposal_scope` with `pnpm task:init sales-inbound-response --answers-json '<json>'`.
Run `pnpm task:run sales-inbound-response --execute` for the lead assessment,
proposal draft, and reply draft. The command prints their three private paths.
Finalizing the proposal or sending the reply requires separate approval.

For `meeting-action-items`, set `transcript_path` in the task profile
to an existing regular file in your personal artifact scope. Run
`pnpm task:run meeting-action-items --execute` to extract decisions and
action items into a personal draft. The companion fairness file records
that speaker attribution is unavailable for this transcript. Sharing the
draft or sending follow-ups requires separate approval.

For `weekly-executive-digest`, set `digest_input_path` to a file in your
personal artifact scope and complete the project, metric, threshold, and
destination profile fields. Run `pnpm task:run weekly-executive-digest --execute`
to write the digest and risk metadata into a private run directory.
The destination is recorded for review. Sharing requires separate approval.

For `meeting-to-proposal-pptx`, select the tenant matching your verified
operator membership and set `tenant_slug`, `audience`, and
`meeting_notes_file` in the profile. The notes must be in your personal
artifact scope. Run `pnpm task:run meeting-to-proposal-pptx --execute` to
generate the draft deck, brief, and pending review record. Finalization
and sending require separate human approval.

For `aws-cost-estimate-from-vendor-docs`, point the two profile PDF
paths at existing files in your personal Artifact scope. Run
`pnpm task:run aws-cost-estimate-from-vendor-docs --execute` to prepare
an internal cost build-up and a self-contained HTML report that displays
the same breakdown. To check rates independently of the vendor documents,
put the regional AWS Price List Bulk API JSON in your personal Artifact
scope and set `aws_price_list_path`. The report prices exact flat and tiered
On-Demand USD matches and records the snapshot digest. Tiered rates must
cover the full usage range from zero without gaps or overlaps. Unmatched,
conditional, and ambiguous rates remain unpriced. Workloads with unknown
usage remain visible as unpriced. Contract discounts, support, and
currency conversions require separate verification before delivery.

For `meeting-participation-request`, complete the meeting URL, role, and
purpose in the task profile. Running
`pnpm task:run meeting-participation-request --execute` saves a private
review brief. After preflight, a brief with `meeting_role_boundary` set to
`listen_only` can be opened with
`pnpm meeting:participate --mission MISSION_ID --brief ARTIFACT_PATH`.
Use a personal meeting mission. The coordinator checks recording consent
before joining and uses captions with speaking and interactive commands
disabled for the brief. Set `capture_summary` to `true` in the profile
to save the captions privately and start `meeting-action-items` after the
session. If extraction fails after the transcript is saved, the CLI
reports its path so it can be used to retry without rejoining. If the
generated JSON lacks the required fields, the CLI reports
`artifact_validation_failed` and withholds the result paths.

## Inspect projects and tracks

To see which objectives an organization's solution projects advance, ask
`pnpm kyberion ask '組織のソリューション一覧を見るには？'`. Open the
organization status in the intended tenant, then use `pnpm project show
<project-id> --json` to inspect one project and its tracks.

## Submit and accept a Project deliverable

Submit the registered artifact IDs and map each acceptance criterion to its
evidence. Use the criterion text from the Project's Deliverable commitment.

```sh
pnpm project submit-deliverable PRJ-RELEASE --deliverable-id DEL-RELEASE \
  --artifacts ART-REPORT,ART-CHECKS \
  --evidence '{"Checks pass":["ART-CHECKS"]}' --json
```

Add `--phase-id` for a Phase commitment. Use `--mission-id` and, when applicable,
`--task-id` for a submission produced in that execution scope. The designated
accepting actor can open the submission in Concierge **Inbox**, compare the
criteria with the submitted evidence, and accept it or request changes.
Use `pnpm project show PRJ-RELEASE --json` to inspect any remaining dependency
waits before starting the next WorkItem.

## Open and evaluate completed work

Completed Mission and Track results offer feedback in the matching selected
scope. Use `pnpm mission status MISSION_ID --json` or
`pnpm project track result TRACK_ID --json`, then run the returned
`feedback_actions` command.

Use `pnpm work session-summary --item-id WORK_ITEM_ID` for completed
project work in the selected scope. Use
`pnpm kyberion artifact result ARTIFACT_ID --json` for a published scoped
artifact with a verified content revision. Each returns the applicable
feedback commands. Updating an artifact requires opening its new revision
before rating it. For the latest completed generation job, use
`pnpm generation:schedule --action result --schedule SCHEDULE_ID`. The
evaluation command carries the job ID so it cannot rate a replacement job.

## Calendar

`calendar` talks to Google Workspace (default) or Microsoft 365 (`--provider m365`). Check readiness first.

```bash
pnpm kyberion calendar status
pnpm kyberion calendar list-calendars
pnpm kyberion calendar agenda --calendar-id primary --days 7
pnpm kyberion calendar freebusy --calendar-ids primary,team@example.com \
  --time-min 2026-06-21T09:00:00+09:00 --time-max 2026-06-21T18:00:00+09:00
pnpm kyberion calendar create-event --summary "Planning" \
  --start 2026-06-22T13:00:00+09:00 --end 2026-06-22T14:00:00+09:00 [--with-meet] [--attendees a@x.com,b@x.com]
```

`freebusy` requires `--time-min` and `--time-max`; `create-event` requires `--summary`, `--start`, `--end` (add `--dry-run` to preview). Missing auth shows up in `calendar status` — fix it with `pnpm kyberion setup` and [OAUTH_SETUP](../OAUTH_SETUP.md).

## Schedule a pipeline

```bash
pnpm kyberion schedule list
pnpm kyberion schedule register <id> <pipeline-path> <actuator> "<cron>"
pnpm kyberion schedule remove <id>
```

`register` stores a cron-triggered entry for a pipeline file (for example `knowledge/product/pipeline-templates/daily-routine.json`); `remove` deletes it by id.

`schedule list` shows whether each schedule is enabled and reports its last run and result separately. Use Baseline's L10 findings for missed and failed runs that need attention.

Use `schedule list --json` for structured output. A recorded run ID opens
the journal with `pnpm pipeline --result RUN_ID --json` from the same scope.
For a run started within a mission, select that mission before opening the result.
For personal pipeline runs, open and evaluate the result as the verified
local operator whose identity is recorded in the journal.
The status distinguishes execution failure, delivery failure, and suspension.
When a terminal result offers feedback, use
`pnpm pipeline --result RUN_ID --outcome helpful` (or `missed`).
Repeated submissions count as one evaluation per result. An updated rating
replaces the previous rating. An open improvement proposal keeps the other
retained negative evaluations and closes if none remain. Schedule inventory shows the terminal journal outcome
when a previously suspended run finishes in the selected scope. Chronos
also settles the failure counter when a repository, tenant or owner-bound personal schedule without
direct delivery resumes and its matching journal records a terminal result.
A resumed failure is counted for schedules with direct delivery as well.
Chronos can queue a resumed result once using the original destination
binding. Tenant and owner-bound personal schedules can use the scoped local
Chronos inbox. Dynamic templates can reuse scalar values from
declared journaled output channels. Changed destinations, missing values,
and redacted output remain delivery unverified. Successful queue admission is recorded separately from the
surface's eventual provider delivery.
The result reports evaluation eligibility and, while pending, provides a
refresh command. Saved evaluations that yield a review candidate include
`review_argv` for opening it. Evaluation goes to the scoped review intake. Result lookup requires scope
evidence in the journal. Owner-bound personal result lookup is not offered
by this command.

For an organization request accepted by Dot, follow the command in the
receipt (`pnpm kyberion dot intake DOT_ID EVENT_ID`) to check the wake
record and any linked actions, WorkItems and pipeline run IDs. Completed
Dot work can also be evaluated directly from that receipt or `dot work`. Use
`pnpm kyberion dot outcomes DOT_ID` for measured outcomes.

### Delivery status and recovery

Tenant-wide scheduled results can be routed to a same-tenant team channel
by explicitly setting `scheduled_delivery: true` in its
`KYBERION_SURFACE_CHANNEL_MODES` entry. The channel must allow confidential
content. The binding is checked again before dispatch, and customer-bound
channels are excluded. Personal results can use the local Chronos inbox
or the verified owner's Slack direct destination. The Slack user ID in
`KYBERION_OPERATOR_SLACK_DM` must match the active owner member's registered
Slack identity. Chronos and the bridge both verify the binding. The
queue-admission receipt survives consumption, so resuming the same
scheduled run does not recreate its message. If a bridge loses the
provider response after sending, the message is held in dead letters.
A dead-letter replay keeps the original delivery identity and is
available when the provider explicitly rejected the attempt. Check the
provider before requesting a new send for an uncertain outcome. Run
`pnpm kyberion schedule list --json` in the matching scope to see
whether the last delivery is queued, acknowledged by the provider,
rejected, or awaiting confirmation. Concierge lists the same states for
repository schedules and for schedules in the selected tenant.

## See the world: capture and record

| Command                                                  | Result                                                                                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `capture [--screen\|--window\|--camera] [--out <image>]` | A still image (screen by default; screen captures are redacted). Read it back with `pnpm kyberion see <image>`.                    |
| `record screen [--duration <s>]`                         | Screen video (mp4/mov, frames redacted, max 300 s).                                                                                |
| `record audio [--duration <s>] [--device <name>]`        | Microphone audio (wav/mp3/m4a, max 300 s). For meetings use `pnpm minutes:record`. Transcribe with `pnpm kyberion listen <audio>`. |
| `record camera [--duration <s>]`                         | Camera video (low fps, max 60 s).                                                                                                  |

On Windows and macOS, use `capture --window --app <name> --list-windows`
to list candidate titles. Use `--title <exact-title>` in the capture command
to select a specific window.

Default duration is 5 seconds; outputs land in the governed store unless `--out` points inside the repository. `record desktop` (a different command) records a desktop procedure for later promotion — see `pnpm kyberion recording`.

## Documents: write and diff

```bash
pnpm kyberion write <brief.json> --out <file> [--to pptx|docx|xlsx|pdf] [--profile <id>]
pnpm kyberion diff <a> <b> [--json]
```

`write` turns a semantic brief (content and intent only) into a document; theme and layout come from the design layer, so the brief carries no styles. The target format follows `--to`, then the brief's `render_target`, then the `--out` extension. Brief shape: `knowledge/product/schemas/document-brief.schema.json`. `diff` compares two files of the same format (for example a source and its round-trip) and lists the design fields that differ. `pnpm kyberion read <file>` is the inverse of `write`.

## Find and inspect

| Command                                      | Use it to                                                                                    |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `search <keyword>`                           | Find actuators by keyword.                                                                   |
| `info <actuator>`                            | Show one actuator's description and ops (`pnpm kyberion list` shows all).                    |
| `mobile-profiles [id]` / `web-profiles [id]` | List the shared app profiles, or show one in detail.                                         |
| `artifact <path>`                            | Show metadata of a generated artifact (for example a deck under `active/shared/tmp/media/`). |
| `open-artifact <path>`                       | Open that artifact in the OS viewer.                                                         |

## Browser profiles

```bash
pnpm kyberion browser profiles [--provider chrome|playwright|all] [--json]
pnpm kyberion browser create <name> [--engine chromium|firefox|webkit] [--email <address>]
pnpm kyberion browser open <url> [--profile <name|id|email>] [--provider chrome|playwright]
```

`create` makes an isolated Playwright profile; `open` launches a visible browser with the chosen profile (the first available one if you give none).

## Mount outside data: vault

`vault` exposes a host file or directory to agents read-only, through a governed symlink under `vault/mounts/`.

```bash
pnpm kyberion vault mount <source-path> [name]
pnpm kyberion vault list
pnpm kyberion vault unmount <name>
pnpm kyberion vault cleanup      # remove broken mounts
```

## Workspaces

```bash
pnpm kyberion workspace list           # registered workspaces and unregistered directories
pnpm kyberion workspace gc             # dry run: report orphaned workspaces
pnpm kyberion workspace gc --apply     # delete orphaned, ledger-registered workspaces
pnpm kyberion workspace gc --apply --only <workspace-id>
```

`gc` only ever deletes workspaces the ledger registered, never arbitrary directories.
When `--only` is supplied, the result reports whether the ID was missing, ineligible, eligible, deleted, or failed.

### Agent worktrees (parallel provider agents)

```bash
pnpm kyberion worktree create codex-a --agent codex --bootstrap   # .worktrees/agent-codex-a on branch worktree/codex-a
pnpm kyberion worktree create rev --branch feat/x                 # check out an existing branch
pnpm kyberion worktree list                                       # branch, agent, dist freshness, change-request owner
pnpm kyberion worktree remove codex-a                             # refuses uncommitted work or a live claim unless --force
```

One worktree per agent keeps each agent's branch and `dist/` its own. Run these from an operator shell, not from inside a delegated worker.

## Find a command by what you want to do

You can also ask for directions, for example
`pnpm kyberion ask "How do I find the next gate for a project track?"`.
A recognized guidance question returns the matching lifecycle guide and
inspection commands. With `--json`, the response has
`kind: "lifecycle_guidance"` and `verification: "not_run"`.
For a definition, ask “What is a Track?” to get the glossary reference
alongside the guide. A direct request for the current status of a mission or
its approvals uses the regular ask flow. If you ask to talk through Kyberion, choose who you
want to reach. Use `conversation` for Kyberion itself, `channel` for a
team chat, and `coordination` for another provider agent or runtime.
You can also restate the chosen destination as a question. When calibrated
judgment is available for an ambiguous destination with a recognized hint,
`ask` can highlight a guide. All choices remain available. The classifier
receives a fixed destination hint rather than the user’s original text.
Add `--explain` to see the guidance decision and the first inspection command.
For an ambiguous recovery request, the same guide flow asks whether to resume
a mission, a track, or a surface. For “初期設定は何から始めればいいですか？”,
it offers local installation and identity, tenant access, and service setup.
The guide shows `pnpm kyberion setup report --persona first-time-user` first
so you can choose how to run the first request. Add `--via cli` for a local
task or `--via web` for Concierge startup and browser sign-in.
With `--json`, check `first_request_readiness` for readiness and
`report.nextActions` for the next step. Readiness is `unverified` while the
route is unspecified or browser sign-in still needs checking. The envelope’s `status` describes
whether the report was produced.
To reuse an explicit choice for a later ambiguous question, a registered
operator can run `pnpm kyberion ask "guide preference conversation: channel"`.
The matching choice is highlighted in that operator's current scope.
For recovery, use `guide preference recovery: track` and replace `track` with
the intended choice. Use `clear` in place of the destination to reset the
preference and start learning from newly issued guidance. Evaluations of
requests issued before the reset no longer count. Use
`guide preference conversation: off` to stop collecting and using feedback
for this topic in the current scope. Use `clear` to start learning again,
or set an explicit preference to re-enable learning with that preference.
The latest setting for each topic is retained as old evaluations roll out of the store.

After trying the suggested route, run
`pnpm kyberion ask "guide feedback conversation: channel helpful" --correlation-id <id>`
or use `missed` if the route did not help. Use `recovery` for recovery guidance and `installation` for onboarding guidance.
For an ambiguous request, a clear lead in the last eight evaluations of
guidance issued within 30 days can highlight one choice. Each `helpful` adds one point and each `missed` subtracts
one. The choice needs at least two points and must lead all alternatives.
When feedback drives the recommendation, `--explain` shows the number of
evaluated attempts in the window and the highlighted choice’s net score.
If those attempts included a recommendation, it also shows how often the
reported route differed and how often the recommendation itself helped.
These counts cover the current operator’s reported attempts.
Run `pnpm kyberion ask "guide status conversation"` to inspect the same
window even when the guide has no learned recommendation.
`feedback_coverage` counts the distinct retained guides issued and evaluated
within 30 days and since the last reset. The recommendation still uses at
most the eight most recently evaluated guides.
`recommendations_by_source` shows counts for learned feedback, explicit
preferences, and calibrated Judgment. Compare within the reported sample.
Older receipts without a source contribute to the overall totals.
Use `recovery` or `installation` to inspect those topics.
An explicit preference takes priority over past evaluations. A hint for a
different route in the current question takes precedence over both.
All choices remain available.
For an eligible operator, the guide includes a feedback command template.
`--explain` shows ready-to-run evaluation commands
and JSON output provides the same commands as argument arrays in `feedback_actions`.
For manual feedback, copy the correlation ID shown with `--explain`
(or `correlation_id` in JSON) and pass it as `--correlation-id <id>`
when reporting the outcome. The latest evaluation for that ID counts once.
The feedback receipt shows how many attempts are in the recommendation window
and whether a route now has enough support to be suggested on a later
ambiguous request.
Feedback without an ID is saved but excluded from recommendation scores.
An ID must match a retained receipt for the same operator, scope, and
guidance topic. Request new guidance when the receipt is older than 30 days
or has been evicted from the bounded store.
To talk with Kyberion in the terminal, the default public-scope guide includes
a follow-up command with the ID already filled in. Replace `MESSAGE` with
your first message. JSON clients can use `follow_up.argv`, substituting the
message at `follow_up.message_arg_index`. In the default public CLI
scope, `pnpm kyberion conversation report` counts guidance and follow-up
signals for conversation, installation and recovery. The overall count also
includes older entries without a recorded topic. These signals store the topic
or runtime outcome with the ID.
Your question, reply, and personal evaluation stay outside those signals.
After a terminal reply linked to a conversation guide, use the feedback
commands shown directly below the reply. With `--json`, use
`feedback_actions.helpful` or `feedback_actions.missed` as an argument array.
The prompt is omitted once you have evaluated that guide. These actions use
the route actually taken, even when the guide suggested
another route. The evaluation receipt includes `change_feedback` to correct
your previous evaluation. If you tried a team chat or another runtime, use the
corresponding evaluation command from the original guide, or retrieve it
with `pnpm kyberion ask 'guide actions conversation: channel' --correlation-id ID`
(substitute `coordination` for another runtime). For an interrupted mission
or paused track, use `guide actions recovery: mission` or
`guide actions recovery: track` with the original ID after checking the result. You can also use the linked
resume commands from the recovery guide. Track evaluation follows a paused
track returning to active. Mission evaluation follows a successful return to
focus while worker replay continues independently. Peer conversation accepts
`--guidance-id` and offers feedback after delivery in the selected tenant.
These lookups verify ownership and scope of the original guidance receipt.

For surface recovery, use the targeted repair command from the recovery guide,
replacing `SURFACE_ID` with the affected surface. The `--guidance-id` links
the result to the guide. Evaluation is offered only when the repair starts
the surface and a subsequent health check sees it healthy. The feedback
command checks the current operator, scope and learning settings when you run it.
If recovery is
unverified, check `pnpm surfaces status` before reporting the outcome.

For a verified Dot result, use `pnpm kyberion dot outcomes <dot-id>`. The
displayed feedback commands target the measured action and use the Dot
charter's scope. An operator's evaluation can feed a review candidate.
It does not change the measured verdict or approve the Dot's next action.

A returned reply measures runtime progress. The report counts requests still
awaiting input or approval separately. Use feedback to report whether
it helped.

Use `discussion` to develop a goal or compare viewpoints, and `meeting`
for preflight, consent and follow-up. Use `calendar` for work dates,
`audit` for activity and evidence, and `recovery` for interrupted work.

Use `task` for a task session or repeatable scenario,
`knowledge` for scoped knowledge, `approval` for pending requests,
`channel` for inbox and notifications, and `release` for repository release checks.

Start with `pnpm kyberion setup report --lifecycle --summary` to find an area
by your goal. Open its inspection, change and verification commands with
`pnpm kyberion setup report --lifecycle --domain <id>`. Follow related guides
when work crosses areas, such as from `track` to `artifact`. Add `--json` for
structured output. Each entry in `inspection_commands` is an independent command template.
Replace placeholders with the desired scope. The guide describes available
operations without inspecting live state. Use the listed verification command
for the state of a specific resource.

### Verify a lifecycle change

- Use `customer-decision overview --tenant <slug> --case <id> --detail` for read-only inspection. `customer-decision status` also reconciles interrupted responses and routing.
- `email deliver --dry-run` shows the requested reply mode and inputs without resolving the account or recipients. Live sending still requires approval.
- After an interrupted `pipeline accept`, add `--status` to inspect the binding and approval receipt. If it reports `receipt_pending`, retry with the same inputs and approval ID, omitting `--status`. The matching binding is reused and its approval receipt is recorded.
- To continue a suspended run after its approval is settled, use `pnpm pipeline --resume RUN_ID` from the original authorized scope. Keep that scope even when the approved payload has a lower tier. Standalone library runs with a source-bound approval step can resume from their protected journal when they recorded a continuation snapshot. Older runs without a snapshot and runs with caller-supplied context require explicit recovery.
- Use `dot status <id> --json` to copy `transition_expectations` into an activate, pause, or retire call. They require the reviewed status and scope to match at apply time. The same view shows the wake circuit (open, consecutive failures, reopen time) when a charter's wakes are paused by repeated failures.
- Use `grants revoke <id> --dry-run` to inspect the grant and its scope. Apply with `--reason <text>`.

- `pnpm onboarding nhi-session revoke` reports the released admission identifiers. It leaves process status unchecked.
- Use `pnpm kyberion customer-channel preview-unbind --tenant <slug> --surface <surface> --channel <id>` to inspect the current binding. Pass its `review_token` to `unbind --review-token <token>` to require the binding to match the preview.
- Use `pnpm project archive <id> --dry-run` or `pnpm project restore <id> --dry-run` to inspect the target and current state. Apply evaluates eligibility and reports the resulting status.
- `pnpm kyberion account status` reports credential registration generation. `account consent-revoke` reports local usage-grant withdrawal. Provider revocation requires a separate check.
- Surface stop output reports whether the managed process record was absent, retained, or removed. If the process is still present after the signal, `stop_requested` retains its record. A live process without a verifiable start marker also retains its record. Use `pnpm surfaces status` to check endpoint health.
- `pnpm surfaces doctor [--surface slack|imessage] [--json]` reports each messaging surface as `ok | warn | fail` across binding (credentials or local send adapter), connection (enabled, running, health) and allowlist (explicit, open, or invalid). It exits 1 only on `fail`; an unset allowlist or a disabled surface is a `warn`.

## Inspect managed tool runtimes

Run `pnpm tool:setup -- --inventory --json` to see the registry, recorded
installation state, and selected backend. `selected_command_available`
checks whether the shell can locate the selected command. To check whether
one tool is healthy, run `pnpm tool:setup -- --tool <id>`.
Use `pnpm tool:setup -- --retire-plan --tool <id>` to review the process
and ownership checks before retiring a tool.

## Secrets

The secret value is never passed on the command line. It comes from a hidden prompt, or from `--from-file` under `active/shared/tmp/`.

```bash
pnpm kyberion secret introduce <serviceId> <secretKey> [--from-file <path>] [--reason "<why>"]
pnpm kyberion secret status <serviceId> [secretKey]  # check one named secret or the whole service
pnpm kyberion secret apply <approvalId> [--from-file <path>]
```

`introduce` opens an approval request and, when approved locally, stores the value. If approval is still pending it prints the next steps: `pnpm kyberion approve <id>`, then `secret apply`.

`secret status` checks whether the registered keys can be resolved. A service
with no registered keys reports `no_registered_keys`. Binding usage and validity
at the provider require separate checks and appear as `not_checked` in the
status output.

### Check an installed reasoning CLI account

Run `pnpm onboarding llm account --provider all --json` to inspect the
accounts that Kyberion can read. A plan reading does not establish the
provider's training-use policy. Use `--provider grok` to inspect Grok alone.
If it reports `interactive_required`, open Grok in an already trusted
directory and run `/usage` in that session. If a probe reports
`terminal_unavailable` on macOS, see [the node-pty recovery procedure](../../knowledge/product/incidents/recovery-node-pty-permissions.md).

### OpenAI workload identity

For OpenAI workload federation, configure the installation with
`KYBERION_REASONING_BACKEND=openai-api`, `KYBERION_OPENAI_MODEL`,
`KYBERION_OPENAI_WIF_IDENTITY_PROVIDER_ID`, `KYBERION_OPENAI_WIF_SERVICE_ACCOUNT_ID`
and `KYBERION_OPENAI_WIF_TOKEN_FILE` pointing to an absolute path to a rotating
projected JWT mounted under the installation’s `vault/secrets/` directory. Check the settings with
`pnpm kyberion reasoning credentials status --provider openai --json`.
Status checks the configuration shape without reading the JWT or contacting OpenAI.
For a live check, run `pnpm kyberion reasoning credentials verify --provider openai
--model <model> --allow-paid --json`. The result applies to that exchange and
synthetic request. Status does not reuse the result across rotating identities.
An embedded installation host can supply an on-demand subject-token provider via
the reasoning bootstrap's `openAiWorkloadIdentity` option.

The adapter keeps the short-lived access token in memory and reads the projected
JWT when it needs to exchange a token. This path is scoped to installation
execution. For interactive API-key and tenant credentials, use
`pnpm kyberion reasoning credentials --help`.

### Claude subscription token

Run `claude setup-token`, then run
`pnpm kyberion reasoning credentials register --custody person --service claude-subscription --plan pro`
using your subscription plan in place of `pro` as appropriate. Enter the
token in the hidden prompt. See the [credential lending playbook](../../knowledge/product/orchestration/reasoning-credential-lending-playbook.ja.md)
for assignment, expiry and renewal.

### TypeSafe.ai judgment API key

Register the TypeSafe.ai judgment credential with
`pnpm kyberion secret introduce kyberion-typesafe API_KEY`. After applying
the approved introduction, `pnpm kyberion secret status kyberion-typesafe API_KEY`
checks presence. Runtime access still follows the judgment provider policy.

## Install a skill bundle

```bash
pnpm kyberion skill install            # list bundles and choose one interactively
pnpm kyberion skill install <bundle-id>
```

It checks the bundle's required capabilities and offers to install missing system dependencies (Homebrew or pip), asking before it installs anything. Plugin packages are separate: `pnpm plugin:install`.

## Choose a provider for a capability: seam select

Some capabilities (OCR, transcription, and so on) can be served by several providers. `seam select` shows how Kyberion picks one and lets you set your own preference.

```bash
pnpm kyberion seam select list
pnpm kyberion seam select explain --seam ocr-provider --purpose accuracy
pnpm kyberion seam select rules list
pnpm kyberion seam select rules set --seam <seam> --rule-id <id> --prefer providerA,providerB
pnpm kyberion seam select rules remove --rule-id <id>
pnpm kyberion seam select calibrate --seam <seam> --input input.json
pnpm kyberion seam select defaults list
pnpm kyberion seam select defaults set --seam <seam> --provider <provider> [--tenant <t>] [--organization <o>] [--project <p>]
pnpm kyberion seam select defaults unset --seam <seam> [--tenant <t>] [--organization <o>] [--project <p>]
```

Rules are stored in the operator overlay `active/shared/runtime/seam-selection/rules.json`, and every change is audited.

A saved default (`defaults set`) picks the provider whenever you name none and give no purpose. Without flags it applies to the whole installation; `--tenant`, `--organization` or `--project` scope it, and the most specific one wins. `KYBERION_SEAM_DEFAULTS="seam=provider"` overrides it for one process. A default that cannot run the task is skipped, and `seam select explain` shows which default was used and why.

## Working next to another agent: co-session

When several provider CLIs (`claude`, `codex`, `agy`, ...) work in the same checkout, `co-session` coordinates them without a mission: a shared goal, presence, path leases so two agents do not edit the same files, and handoffs.

```bash
pnpm kyberion co-session start --goal "<goal>" --as <provider>
pnpm kyberion co-session join --as <provider>
pnpm kyberion co-session lease --action acquire --as <provider> --path <path>
pnpm kyberion co-session status
pnpm kyberion co-session close --as <provider>
```

Also available: `heartbeat`, `leave`, `blackboard`, `handoff`, `promote-hint`. Design: [co-session-coordination](../../knowledge/product/architecture/co-session-coordination.md).

## Related

- [QUICKSTART](../QUICKSTART.md), [TROUBLESHOOTING](./TROUBLESHOOTING.md), [OPERATOR_UX_GUIDE](../OPERATOR_UX_GUIDE.md)
- Perception verbs `read`, `see`, `listen`, `watch`, `speak`, `draw`: [user README](./README.md#one-command-per-sense)

## Contrastive Sandbox probe

Run the [Sandbox pilot](../../knowledge/product/architecture/sandbox-model.md#evaluation-probe-pilot) to inspect enforcement, delivery, child exit code and audit correlation ID. The `report:` line points to detailed outcomes.
