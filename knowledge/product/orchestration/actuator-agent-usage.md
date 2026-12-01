---
title: Agent-facing actuator discovery and usage
tags: [actuator, agent, browser-use, computer-use, discovery, cli]
last_updated: 2026-12-01
role_affinity: [implementer, operator, worker]
phase_affinity: [alignment, execution]
---

# Agent-facing actuator usage

Choose an executor by target, discover its contract, then observe → act → verify.
Use the existing pipeline for repeatable work. During exploration, describe one
operation instead of loading the entire catalog into the model context.
`pnpm playground -- --help` prints the full flag summary.

## Where agents reach actuators

An agent never calls an actuator handler directly — every route goes through a
governed boundary. Pick the route by the shape of the request:

| Situation                                                   | Route                                                                                 |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Settled / repeatable work (an existing pipeline or new ADF) | Pipeline step — `pnpm pipeline --input <adf>.json`; ops dispatch per `domain:op`      |
| Exploring an unknown target or contract (discovery work)    | `pnpm playground --actuator <id> --op <op>` (`--check` → `--dry-run` → live)          |
| One-shot governed call from the CLI                         | `pnpm kyberion run` (shares the playground's wrap/validate machinery)                 |
| Cowork / external MCP client                                | `kyberion.capability.list` / `.search` → `kyberion.actuator.invoke` (allowlist-gated) |
| Reading files / images / audio / video, speaking, drawing   | Sense verbs — `pnpm kyberion read                                                     | see | listen | watch | speak | draw`, not the playground |
| Async browser work with a planner/executor split            | `pnpm kyberion browser delegate` (brief in) + `browser control` (hands)               |

Selection rule: repeatable work belongs in a pipeline step; interactive
discovery belongs in the playground (or `kyberion run`); MCP clients see the
same manifest + `actuator-op-discovery.json` surface merged since
MSN-ACTUATOR-FLOW-20261026, with execution still bounded by
`actuator_invoke_allowlist`. Perception and speech/drawing go through the
sense verbs — they are the production path, not the playground.

The `actuator_action` execution shape exists in the intent-layer enums but is
declarative only today: no route handler dispatches a single actuator op for a
user utterance, and the shape projects to `task_session`. Single ops reach the
runtime through the routes above, all of which wrap a discovery-only op into
the same one-step pipeline envelope production executes.

## Boundaries that ask for a human (agent sessions)

Verified by dogfooding on 2026-11-28 (report:
[playground-usability-dogfood-report](./playground-usability-dogfood-report.md)).
An agent session has `humanPresence: false` — anything needing a human decision
fails closed with `[HUMAN_REQUIRED]`. The working exits:

| Boundary needed                     | Working route                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decide an existing approval request | `pnpm kyberion approvals --approve <id> --new-window` — macOS/Windows opens a real terminal the agent cannot read; the human types the code it prints. Running `--approve` without `--new-window` inside an agent session is refused (`[APPROVAL_HUMAN_PROOF_REQUIRED]`). A signed-in Concierge/Chronos session decides it too                                                                                             |
| Agent-driven browsing               | `pnpm kyberion browser control …` — `open` waits on a human-decidable request; page ops need the per-origin grant once (Side Panel "connect this tab"), then navigate/click/snapshot run free. If steps stay `pending`, run `browser control doctor` (no bridge daemon — usual causes are host `KYBERION_ROOT` mismatch or a sleeping extension SW; `host-retarget --extension-id <id>` rebinds the host to this checkout) |
| Planner/executor browser handoff    | `pnpm kyberion browser delegate submit\|bind\|run\|status\|role\|handoff\|report` — brief in; `run` does observe-drive (snapshot→stop_conditions→report, pauses on host-permission/approval); ad-hoc steps stay on `browser control`; planner sees structured reports only (`browser-operator-brief.schema.json`)                                                                                                          |
| Run a scratch ADF                   | `pnpm pipeline` requires trust resolution; project-trust approvals bind to **terminal runs only** unless the request was opened with `--allow-unattended` (`pnpm playground -- --emit-adf <s> --request-trust --allow-unattended` opens one covering workers), or a charter delegating `pipeline_trust_grant` (`--delegated-trust`) skips the round-trip entirely                                                          |
| Read-only web fetch                 | `network-actuator fetch` with GET runs approval-free (writes and credentialed surfaces still ask); use it for static pages instead of a browser                                                                                                                                                                                                                                                                            |

The traps, all now handled:

- **Approval-gated steps record under `--record`** — a run stopped at the
  approval boundary (`[HUMAN_REQUIRED]` etc.) still appends the step marked
  `gated` (params as-authored, never executed), and `--emit-adf` flags them as
  `_gated_ops` in the draft. This closes the chicken-and-egg where an egress
  ADF could never be assembled inside an agent session. `--record` under
  `--check`/`--dry-run` records nothing (the op never runs) — the result
  carries a `record_skipped` note instead of silently dropping the flag, and
  a failed live run carries the same note (a proven-broken step is never
  recorded into a draft).
  `--sessions` lists a corrupt session file as `UNREADABLE` rather than
  hiding it, and `--show` on one reports the file as unreadable instead of
  misreading it as empty (`--record <name> --reset` repairs it).
- **Secrets never rest in a session file** — param values under secret-named
  keys (`pass|secret|token|otp|credential|api_key|private_key|cookie|
authorization`, case-insensitive) are stored as `{{key}}` placeholders at
  record time, and `--show`/`--drop-last` mask them at display — including
  sessions recorded before the masking existed. `--emit-adf` output is
  unchanged: the same placeholders land in `adf.parameters`.
- **No flag is silently inert or swallowed** — an inspection verb
  (`--sessions`, `--show`, `--emit-adf`, `--list`, `--describe`) combined with
  a session-write or execution flag (`--record`, `--reset`, `--drop-last`,
  `--actuator`, `--op`, `--params`) fails fast naming the inert flag, as does
  `--emit-adf` combined with `--check`/`--dry-run` (emit writes regardless —
  the do-not-execute signal cannot ride through). The emit-only flags
  (`--name`, `--out`, `--allow-unattended`; `--request-trust` already
  demanded `--emit-adf`) under an execution run fail the same way. An
  unrecognized flag is rejected outright with a did-you-mean hint (a typo'd
  `--check` once degraded a do-not-execute intent into a live run);
  `--delegated-trust` is recognized but belongs to `pnpm pipeline` and says
  so. Argument shape is checked too: stray positional args error
  (`flags take --key <value> form`), empty values name the flag, and a flag
  given twice with different values errors rather than last-winning
  silently; GNU `--flag=value` is accepted. Session writes are held to the
  same contract: `--reset`/`--drop-last` refuse to run under
  `--check`/`--dry-run` (a do-not-execute flag cannot ride through a write),
  and `--check` with `--dry-run` errors as contradictory preview modes. Bare
  `--search` errors naming `--list` as its companion.
- **Non-TTY stdin never hangs** — piped input where the interactive wizard
  would run (bare invocation, or `--actuator` without `--op`) errors instead
  of stalling on a menu no one can answer: pass `--actuator`/`--op`
  explicitly or use `--list`.
- **`terminal-actuator` PTY sessions are per-invocation** — `spawn` returns
  `persistent: false` / `session_scope: 'process'`: the session lives in the
  child process that ran the op and dies with it, so a separate `poll`/`write`
  call cannot reach it. Drive spawn/poll/write as steps inside one pipeline
  envelope, or use `pnpm terminal <action>` (the daemon-backed client keeps
  sessions across calls).
- **`--emit-adf --request-trust` opens an attended-bound request by default** —
  an agent following the printed card runs into the runner-binding denial after
  the human approves. Pass `--allow-unattended` so the request covers workers
  (`UNATTENDED RUNS ENABLED` on the request), or take the `--delegated-trust`
  route when a charter already delegates `pipeline_trust_grant`.
- **Every launch is observed under the sandbox model** — each invocation
  records an `in-process` `cooperative` substrate (`sandbox:substrate` in the
  audit chain): the enforcement is the active scope and tenant-partitioned
  scratch, not host isolation. Admission behavior is unchanged by the record.

## Discover without execution

```sh
pnpm playground -- --list --search browser --json
pnpm playground -- --actuator browser-actuator --op snapshot --describe --json
pnpm playground -- --actuator agent-actuator --op snapshot --describe --json
```

`--list` optionally filters by actuator, exact `--op`, or case-insensitive
`--search` over actuator/operation names **and descriptions** — intent words
that appear in an actuator's manifest description (e.g. `diagnostics` →
system-actuator) reach it. `--describe` requires actuator and op.

**`--search` also routes across surfaces.** When `--search` is present the
result carries `commands` (matching `pnpm kyberion` verbs, resolved from the
cli-commands registry with English descriptions) and `pipelines` (existing
`pipelines/` definitions — run via `pnpm pipeline --input pipelines/<file>` —
plus parameterized `pipeline-templates/` with a README hint) alongside
`actuators`. "I want to X" therefore gets one answer naming every surface
that can do X; keys are always present when `--search` is used and empty
arrays mean that surface had no match. Command descriptions are resolved in
English, so English terms match the command registry most reliably.

Both are read-only, noninteractive and never invoke a handler or build actuators.
The list shows operation names and kinds; description shows catalog schemas,
examples and forwarding/deprecation metadata when present.
Discovery is metadata, not a readiness or permission probe.
Use `pnpm capabilities --json` for platform, binary and environment prerequisites.

## Check the input before applying it

```sh
pnpm playground -- --actuator agent-actuator --op snapshot --params '{}' --check --json
```

This intentionally invalid example reports the missing `agentId` without invoking
the handler. Supply parameters from `--describe`, then check again. `--check`
never runs the handler. `parameter_validation: authored-schema` means the
authored parameter schema was checked; `not-available` means no authoritative
parameter schema was available. Inferred/legacy schemas and examples are hints,
not proof that every field is valid. The runtime remains the authority.

`--dry-run` executes capture operations and only validates apply/transform
operations; the op kind comes from the discovery registry
(`actuator-op-discovery.json`), so read-only ops listed as `capture` actually
run — including fine-grained ops wrapped into a one-step pipeline envelope.
Use `--check` for zero execution. `--params` may be omitted for
operations that take no arguments — an omitted flag is treated as `{}`, and
`--params @path/to/file.json` reads the object from a repository file instead
of inline JSON. The payload keeps both the `action` and `op` discriminator
keys while contract validation accepts whichever key the actuator's schema
declares.
For an authorized live call, omit `--check` and keep `--json`. Fine-grained
pipeline operations are wrapped into the existing one-step pipeline contract.
Malformed authored inputs are rejected before execution. Approval and tenant
scope continue to be enforced by the existing runtime.

## Choose the target and close the observation loop

| Target               | First choice                                   | Observation and recovery                                                                                                                   |
| -------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Web page             | `pnpm kyberion browser run` / browser-actuator | Observe a fresh snapshot; act on a unique ref; observe the changed page. Re-snapshot after navigation or stale refs.                       |
| Desktop app          | system-actuator `computer_interaction`         | Activate and verify the intended app/window, inspect a redacted screenshot, act, capture again. Coordinates belong to the current display. |
| Interactive terminal | terminal-actuator                              | Retain the session identifier, write once, poll output, verify exit/result before retrying.                                                |
| File/document/media  | Exact actuator op or perception CLI            | Verify the produced artifact using `read`, `see`, `listen` or `watch`.                                                                     |

For browser interactions retain one session through discovery and action;
separate one-shot playground calls do not imply a persistent browser session.
Follow [browser discovery](browser-discovery-playbook.md),
[browser operating checks](browser-automation-best-practices.md) and
[action executor selection](action-playbook.md).

Define success before acting. A process exit or receipt does not prove the user
outcome. If send/delete/purchase times out, reconcile the observed effect before
retrying; use the same approval boundary during recovery.

## Comparison informing this change

This is a comparison of published interfaces, not an execution benchmark.

| Interface              | Useful agent affordance                                                                   | Kyberion application                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic computer use | Small screenshot/mouse/keyboard tool surface with an observation loop                     | Keep the existing desktop bridge; document observe → act → verify and target/focus checks.                                       |
| Browser Use            | BrowserSession lifecycle, CDP attachment and structured ActionResult content/error fields | Retain browser session identity; expose just the relevant operation contract; distinguish validation from execution readiness.   |
| Kyberion actuators     | Deterministic ops across targets, scoped execution and governed pipelines                 | Add noninteractive list/describe and authored parameter preflight to the existing playground rather than another dispatch layer. |

Sources checked on 2026-10-10:
[computer use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool),
[Browser Use browser configuration](https://github.com/browser-use/browser-use/blob/main/skills/open-source/references/browser.md),
[Browser Use result format](https://docs.browser-use.com/open-source/customize/tools/response).

## Live operation checks and recovery

`click_ref` and `fill_ref` expose authored schemas: provide a nonempty `ref` from
the latest snapshot, and `text` for filling. Both the supplied text and its
resolved template value must be strings; explicit `""` clears the field, while
omitted, null and numeric values fail before filling. Browser pipelines accept both short
operation names and the `browser:` namespace. Ordinary clicks reject multiple
matches; use a unique ref or deliberately choose `click_first_match`. That
operation fails when no visible target matches.

Resident actuator responses report `ok: false` for failed or denied results.
One-shot commands preserve the failure result and exit nonzero. Playground JSON
also keeps child stdout/stderr on failure; inspect the result rather than treating
process completion as success. Live execution reports the actual handler kind.

Terminal sessions may use a pipe fallback when native PTY is unavailable. Resize
then fails explicitly. A missing session is a failure, with guidance to list or
create sessions; polling an exited session retains its exit code until cleanup.
An exit code such as 7 is evidence of command failure even when polling succeeds.

Re-run the safe synthetic browser and terminal scenarios after building core and
actuators:

```sh
node --import ./scripts/ts-loader.mjs scripts/browser/browser_actuator_usability_probe.ts --json
node --import ./scripts/ts-loader.mjs scripts/terminal/terminal_actuator_usability_probe.ts --json
```

The browser probe checks 15 patterns including Unicode, keyboard input, omitted fill values,
nullable templates, explicit clearing, ambiguous
targets, delayed elements, timeout recovery, re-observation and tab switching.
The terminal probe checks 12 patterns including Unicode, incremental output,
exit codes, missing sessions and resize capability. Both return `report_path`,
write evidence under `active/shared/tmp/`, and clean up their own sessions.
Native PTY resize and real desktop GUI interactions still need host-specific live
checks. Many other parameter schemas remain inferred hints rather than authored
contracts.
