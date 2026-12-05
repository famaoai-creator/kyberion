---
title: 'Operations Hygiene Runbook: keeping fixed operational gaps fixed'
tags:
  [governance, operations, ci, retention, daemons, tests, recurrence-prevention, secure-io, symlink]
last_updated: 2026-12-05
---

# Operations Hygiene Runbook

## Personal and tenant connection boundaries

Connection visibility and execution authorization are different checks. Keep personal
connections restricted to their explicit member owner on both remote and loopback
surfaces. An ownerless legacy record is a migration decision, not evidence that the
next person to log in owns it. Use the existing owner migration's dry-run and explicit
assignment; never infer an owner from machine proximity or a tenant-wide viewer role.

Tenant service execution must carry a matching trusted execution identity and an
admitted tenant binding even when the service preset omits `tenant_binding_required`.
Recheck this at direct and cached engine entry points before reading credentials,
returning cached results, or calling a provider. Do not load personal connection
documents in tenant work. The selected binding's action policy still does not prove
which credential material was used; retain the task credential broker's independent
identity and freshness checks.

Regression coverage belongs in `service-binding-owner.test.ts`,
`service-binding-registry.owner.test.ts`, the Concierge `connection-view.test.ts`,
Presence Studio `service-bindings-route.test.ts`, `service-actuator-tenant-binding.test.ts`,
and `service-engine.test.ts`. Include unknown-owner migration/rollback, loopback,
tenant context without trusted runtime, direct/cache denial, personal compatibility,
and zero personal connection fallback. Run delegated execution and scoped capture
tests as well; their distinct authority paths must not be silently combined.

## Checkout relocation preserves resource tiers

Classify logical repository paths through the shared policy-relative authority
mapping before interpreting tier markers. An outer scratch, artifact or knowledge
partition describes the checkout's location, not every resource inside it.
Preserve primary authority-store mapping and normalized outside-root fallback;
do not repair ancestor shadowing by reordering tier substring checks.

Gate changes with `libs/core/tier-guard.path-model.test.ts` and the tier-guard,
preflight observation, tenant-store and tiered-mission suites. Build before
compiled-module integration tests. The [relocation model](../architecture/checkout-tier-path-model.md)
checks declared inner partitions across tiered ancestor layouts, including a
negative ancestor-first control; it does not replace tenant or symlink guards.

After promoting or revising product lessons, rerun
`tests/scratch-usage-baseline.test.ts` and the catalogs gate. Generated knowledge
participates in source and policy scans; passing tests before promotion does not
validate the final promoted records.

## Explicit viewer tier caps

At a data-bearing narrowing boundary, an already resolved empty cap means no
access. Never restore role defaults because its array is empty. Default/role
policy resolution belongs upstream; a client request can only select inside the
server viewer's supplied set. Missing or non-array resolved caps fail closed.

After changing tier narrowing, run `surface-viewer-tier.model.test.ts`,
`surface-mutation-guard.test.ts` and the real Concierge `ops-viewer.test.ts` from
the repository root with its canonical Vitest aliases. Gate all role/tier/subset
combinations, grant-removal monotonicity, empty/default distinction and a negative
fallback mutation. A zero-file test selection is not validation. The
[subset model](../architecture/viewer-tier-subset-model.md) covers this finite
boundary; it does not establish route-wide custody or credential guarantees.

Caller fixtures must supply a resolved `ViewerContext`. Prefer partial mocks
that preserve real scope predicates over whole-module mocks that silently omit
new exports. Preserve no-inspection/no-execution assertions on refusal, including
404 non-disclosure for an invisible cross-tenant mission.

## Review independence assurance

Keep admission policy separate from evidence strength. Artifact-review v1 actor
labels and its historical `independence_verified` boolean are legacy claims,
not authenticated execution provenance. Never upgrade them by joining mutable
runtime bindings or comparing accountable humans. Preserve legacy operation
explicitly during migration; an authenticated-execution requirement must fail
closed without trusted durable producer and reviewer attestations.

Use the common artifact-review evaluator rather than a direct boolean acceptance
gate. Run `libs/core/workforce/artifact-review.test.ts` and
`libs/core/vcs/development-review-integration.test.ts` after changing admission.
The [assurance migration contract](./review-independence-assurance.md) defines the
current opt-in policy, missing capture boundaries, and historical proof requirements.

Historical runtime-binding references are metadata only, never evidence of
authenticated authorship. Use the strict reference reader with the expected
tenant; do not rebuild a reference from today's identity projection or silently
skip corrupt journal records. An unavailable diagnostic reference leaves legacy
admission unchanged and must not be promoted into authenticated assurance. Run
`libs/core/agent/agent-identity.test.ts` and
`libs/core/organization/nhi-session-admission.test.ts` for history changes, including
no-op rebinds, release/reassignment, malformed journals and credential exclusion.

## Revocable synchronous storage capabilities

An assumed role and its AsyncLocalStorage scope can survive in separately queued
callbacks after a synchronous issuer returns. Check live capability membership
at each I/O policy boundary, as well as at role entry; a `finally` revocation or
rejection of returned Promises alone does not stop a queued callback whose outer
callback returns `undefined`. Use the existing private synchronous grant issuer
for credential material and DOT, retaining exact path, tenant, claim and content
checks. Do not apply synchronous lifetime semantics to ordinary asynchronous,
deny-only resource scopes.

Gate credential lifetime with
`libs/core/foundation/credential-material-capability.test.ts` in
the core suite (every PR): active exact-file admission, separately queued stale-role
denial, counterfeit/clone refusal and exception/async revocation. Run the real
credential-allocation unit, grant and dispatch integration suites for broker
changes. A stale permission result is distinct from proof of secret-byte access;
secure-io's sensitive-path mediation remains an independent boundary.

## Strict cross-tenant conflict reads

A uniqueness/conflict check must distinguish an absent binding file from a
failed read. Thread strict mode through the lowest governed file reader:
malformed JSON, schema errors, unsafe paths and denied I/O must propagate to the
conflict caller, which refuses the write. Logging and returning an empty list is
appropriate only for non-strict discovery; it must not turn unknown bindings
into permission to reuse a channel. Preserve the existing tenant-bound read role.

`customer-channel-binding.test.ts` (core suite) and `scripts/customer/customer_channel.test.ts`
(`registration-tests`) run on every PR. Their regressions cover strict/non-strict reads and real
bind attempts against malformed/schema-invalid other-tenant data, asserting
the target's existing bytes remain unchanged.

## Checkout and canonical implementation drift

Before changing a shared capability, record the checkout root, HEAD SHA/date,
reviewed `origin/main` SHA and relevant existing module paths in mission evidence.
Fetch remote references when available. If the checkout is substantially behind,
compare the current implementation before editing; do not infer absence from an
old tree. Preserve tracked and untracked mixed changes, then work in a dedicated
worktree from the reviewed current base. Never reset the original checkout or
copy its private runtime identity into the new worktree.

Reconcile by capability: reuse the current charter, credential, audit and VCS
boundaries and move only missing behavior. Test the actual default integration,
not just injected success ports. Recheck upstream changes before review and
regenerate derived catalogs after rebuilding the rebased source. Existing
`pnpm check -- --changed`, registration and catalog gates validate the resulting
diff; they do not prove that an arbitrary starting checkout was current. This
checkout comparison is a required operational preflight, not a new claim made
by those automated checks.

CI evaluates the merge preview, not just the pushed head: a gate that passes
on the branch but fails on the PR's merge commit usually means the branch
predates a stricter gate on main (new scan coverage, or a baseline the merge
regenerates). Merge or rebase `origin/main` first and reproduce the failure
locally before attributing it to your change. Likewise, `git worktree add
<path> <commit-ish>` lands on a detached HEAD — check out the intended branch
before committing there, or the commit sits on `(no branch)` while the branch
pointer stays behind.

**Incoming format-patch intake.** When a `~/cursor-*`-style `git format-patch`
file must land on a moved main, update main to `origin/main` first and apply
with `git am -3` — the patch's recorded blob index lines enable a real 3-way
merge, so most regenerated files reconcile on their own. Resolve remaining
conflicts by regeneration, not by editing generated bytes by hand:
`pnpm generate:env-registry` rewrites `env-registry.json`, `env.example`,
`CONFIGURATION.md` and `config.generated.ts` together and reports `changed: []`
when the tree already matches what it would emit. For the package export-surface
baseline, carry the patch's delta onto main's current count (patch `1953 → 1956`
on main's `1954` resolves to `1957`), then verify by counting actual `exports`
keys in each package.json rather than trusting the arithmetic.

## Lease backend exclusion across callback modes

A namespace mutex must span the complete protected callback, even when a writer
lease's TTL has elapsed. Memory providers must use shared admission for sync and
async callers: refuse synchronous entry while async ownership is pending or
active, retain sync re-entry refusal, and keep different namespaces independent.
A timeout does not establish that an earlier callback has stopped.

Keep the caller's returned Promise separate from the queue's private tail. The
tail must settle successfully on callback success or failure and remove its
reservation only if the map still contains that exact tail. Never compare a
`finally`-derived tail with the original callback Promise: that retains entries
and can create an unhandled rejection. Preserve callback error identity and FIFO
handoff; KV-stub acquisition delay must also apply after predecessor failure.

After changing a lease backend, run `lease-backend-exclusion.test.ts`,
`lease-backend.model.test.ts`, `lease-backend.test.ts` and `writer-lease.test.ts`
under strict live-state checking. Use deferred Promises and injected/fake clocks,
not real sleeps. The independent model must reject a conflicting-admission
mutation. These suites are the regression gate for this procedure. Affected-test
selection follows imports; run all four explicitly even when the selected subset
is smaller. Their finite model and KV
stub do not establish real multi-node exclusion or crash recovery.

## NHI lifecycle and session-admission fencing

Allocate identity-journal sequence numbers and check the expected identity revision
inside the same writer lease as append. Initial activation and instance binding are
one event; a delayed bind must never lift a suspension. Admission plans bind the
human's approval to the identity revision, so any intervening identity event,
including suspend/reactivate or accountability transfer/back, requires a fresh
request and human review. Legacy plans without a revision are not upgraded in place.

Upgrade all identity-journal writers together: stop admission, runtime managers and
other writers, upgrade/rebuild them, then restart only the new version. Mixed-version
rolling operation and rollback to an old writer are unsupported: old writers cache
sequence numbers and their strict schemas cannot read the atomic initial-binding
payload. Do not rewrite historical events. Replay deliberately ignores bindings
recorded while suspended; those bindings remain absent after reactivation and need
fresh admission. Accountability transfer also revokes existing admission bindings,
including when ownership later returns to the original human; ordinary runtime
bindings and historical ownership events are retained. These are tightenings of
historical unsafe behavior, not restoration of prior authority.

Approval claim, binding and apply receipt are a saga across separate stores, not a
crash-atomic transaction. A bind/read or receipt failure attempts to release only
the newly generated instance, retains the once-only claim, and never returns a
session token. Preserve both original and cleanup errors if cleanup also fails.
An uncertain write, process crash or cleanup failure requires reconciliation:
inspect the approval and `pnpm onboarding nhi-session list --tenant <tenant>`,
revoke an incomplete admission by its exact instance, then request fresh approval.
Never clear claims, reuse an old approval or overwrite its immutable result.
`applied` status requires both a success receipt and its currently live instance;
otherwise a claimed request is `reconciliation_required`, including receipts whose
bindings have since expired or been revoked. A receipt does not prove token delivery.

Gates: agent-identity lease-interleaving and alternating-writer tests, session-admission
ABA/legacy-plan tests, post-append and uncertain-result compensation tests, live-before-
expiry control and suspension/replay regressions. These synthetic gates do not establish
that a real organization has been onboarded or admitted.

Writer-lease numeric safety is a separate gate: run
`libs/core/lease/writer-lease.numeric-model.test.ts` with the writer/backend and NHI
lifecycle suites after changing token or expiry handling. Reject unsafe persisted
fences and non-finite/negative clocks; refuse allocation at MAX_SAFE_INTEGER and
validate finite, strictly-future expiry before writing. Never reset or clamp a
fence to recover from malformed or exhausted state. Preserve fresh post-write and
exit observations and the original-token-after-renew contract. A later clock
failure can follow a valid write; do not describe that as an unchanged record.
The [fencing model](../architecture/writer-fencing-safety-model.md) defines the
initial-input no-write guarantee and its limits.

## Private task source preparation and local test boundaries

Use the owner `mission prepare-source-workspace` facade for ordinary private tasks,
not managed-development publication and not a linked worktree. Require an active,
same-scope mission, an undispatched task, exact declared source paths and a reviewed
local commit. Keep the original grant in the canonical task contract, revalidate
before rewriting it, and reject reuse when baseline or remote configuration drifts.
An independent clone retains committed history; it does not declassify source.

Exact test argv and caller-supplied hashes are planning data, not confinement or
execution proof. Never launch repository tests on the host merely because a
cooperative egress policy says deny. Require a verified immutable input/runtime
snapshot and actual filesystem/network/process isolation; unsupported or denied
isolation stays not-run without an unisolated fallback. Do not register a no-op
diagnostic as a working test runner. Regression checks: offline clone tests,
ordinary task workspace facade tests and task-source-workspace-grant tests.
The bounded test executor remains unimplemented until its snapshot and isolation
backend can be verified; do not add unused planning APIs to imply delivery.

## Managed tool registration and readiness

Keep tool identities, dependency-group membership and safe healthchecks in the
schema-backed `tool-runtimes/` catalog. Do not execute a trial recipe to inspect
a tool when that recipe can fetch packages or produce artifacts. Python package
installation must target a tool-specific venv or uv-tool directory; a healthy
system Python does not prove that managed environment exists. Refuse disabled
and unsupported tools before invoking either probes or installers. Media
availability must check the launcher and any declared healthcheck, rather than
equating a registered launch plan with readiness.

Procedure: follow [tool runtime registration](./tool-runtimes/README.md), then
run `scripts/tool/tool_runtime_setup.test.ts`,
`libs/core/tool/tool-runtime-registry.test.ts` and
`libs/core/media/media-backend-registry.test.ts`. These gates cover scoped Python
installation, platform refusal, failed-install evidence and unavailable media
launchers/healthchecks.

**Purpose.** Each section below covers one class of operational defect that was fixed at least once
and then came back. For each class it gives the rule, the procedure to follow when you touch that
area, and the automated check that enforces the rule. A defect class that recurs means its procedure
was missing or unenforced. Fix the defect, then extend this runbook or its gate in the same PR.

**Audience.** Anyone (human or agent) who changes CI workflows, runtime stores, daemons, child
processes, library logging, tests, tenant-scoped facades, LLM/provider calls, generators that
write mission evidence, or project lifecycle commands.

**Origin.** MSN-OPS-GAPS-20261008 (organization `kyberion-ops`, project `PRJ-OPS-IMPROVEMENT`).
That mission closed 16 gaps from the 2026-10-08 operations survey. Several had been fixed before and
had regressed.

| Class                         | Gate / check                                                                          | Section |
| ----------------------------- | ------------------------------------------------------------------------------------- | ------- |
| CI workflow drift             | `ci-workflow-contract` (scope `pr`)                                                   | §1      |
| Red CI without a next step    | `Triage failure` job-summary step, `main-failure-triage.yml` (`ci-main-red`)          | §1      |
| Undeclared runtime stores     | `runtime-store-retention` (scope `pr`), janitor `uncovered*` lists                    | §2      |
| Daemons and child processes   | unit tests per daemon; this checklist in review                                       | §3      |
| stdout / logging in libraries | eslint `no-console` on `libs/`                                                        | §4      |
| Test pollution and host deps  | Vitest leak guard, strict in CI (`KYBERION_TEST_LEAK_STRICT=1`)                       | §5      |
| Tenant scope and facade env   | `tier-guard-tenant` tests, facade binding tests                                       | §6      |
| LLM / provider calls          | per-call-site egress tests (e.g. `mission-distill-egress.test.ts`)                    | §7      |
| Mission evidence overwrites   | generator and phase-pipeline tests in `mission-retrospective.test.ts`                 | §8      |
| Project lifecycle facades     | lifecycle regressions in `project-management.test.ts`                                 | §9      |
| secure-io link escapes        | `secure-io.symlink-canonical.test.ts`, `secure-io.symlink-root-alias`                 | §10     |
| Actuator failure receipts     | cli-utils / actuator tests, `pty-engine.resize.test.ts`, probes                       | §11     |
| CLI hook continuation loops   | `scripts/codex/codex_cli_hook.test.ts`, `libs/core/provider/claude-code-hook.test.ts` | §16     |

---

## §1 CI workflows

Generated Markdown that a commit hook formats must use the same repository Prettier configuration in its canonical generator. Verify formatter idempotence and rerun the generator in check mode after formatting; do not bypass hooks or weaken byte-comparison gates to ship generated inventory. The component inventory generator enforces this with `scripts/sync/sync_component_inventory.contract.test.ts`.

**Compiler readiness and recovery accounting.** `pnpm build`, `pnpm build:packages` and
`pnpm build:repo` enter the source-only `scripts/build_repository.ts` bootstrap. The compiler
writer and L2 baseline scanner share the `compiler-outputs` mutex; standalone clean uses the
same mutex. Never call a wrapped build recursively while holding it. Direct package-local
compiler invocations and ad-hoc cleanup bypass this coordination: use the root entrypoints
when other processes are observing this checkout. The bootstrap and its cleanup imports stay
out of the runtime emit graph (`ROOT_SOURCE_EXCLUSIONS`, `tsconfig.json`); bootstrap tests live
under `tests/` so importing them cannot pull source-only modules back into that graph.
Register source-only entrypoints explicitly in both the ESM integrity gate and
`tests/package-boundary-contract.test.ts`; register white-box bootstrap test imports by exact
specifier. Run that boundary suite whenever bootstrap imports change.
On Windows, spawn package-manager lifecycle stages through Node and the pnpm-provided
`npm_execpath` JavaScript entrypoint; `.cmd` shims cannot be executed with `shell: false`.

Health observations never consume L2 recovery attempts. Only executed compiler commands record
repair outcomes; lock contention is not an attempt. A successful partial command clears the
budget only if all compiler outputs pass import/freshness checks. UI failures do not consume
the compiler budget. Busy observations defer with `needs_attention`; persist bounded, redacted
diagnostics and retain full structured source/output provenance in the baseline report.
State mutations reload and merge under the PFC state lock; slow probes cannot undo a newer
recovery result. Gates: PFC, compiler-coordination, build-runner and baseline-readiness tests.
Normal SIGINT/SIGTERM cancellation forwards to the managed compiler process group and keeps
the mutex until the child closes, with bounded escalation. This is cooperative serialization,
not a crash-safe lease: after force-killing the wrapper (SIGKILL), stop any surviving compiler
children before starting another build. PID-based stale-lock recovery cannot identify those
orphans on its own.

**GitHub CLI diagnosis.** Run the existing `gh_status` operation before resetting authentication.
For ordered diagnostic markers in uncontrolled CLI output, use a fixed number of literal
searches per line rather than unanchored `marker.*marker` regexes. Cover repeated-marker
inputs and line boundaries in `github-diagnostics.test.ts` to prevent polynomial scanning.
DNS and network failures take precedence over generic auth wording. `gh auth status` saying
that a token is invalid does not establish API rejection: only explicit HTTP 401 / Bad credentials
does. Credential-store access failures need a comparison with the operator's normal host
terminal. Shell and connected-app authentication are independent; a CLI probe leaves connector
status `not_probed`. Never persist token values, change host DNS/hosts, or copy credentials as a
diagnostic workaround. Gates: `github-diagnostics.test.ts` and `gh-status.test.ts`.

**Rules** (enforced by `scripts/check/check_ci_workflow_contract.ts`):

- Every job declares `timeout-minutes`. The default of 360 minutes lets a hung worker hold a runner
  for six hours. Size the timeout at about 1.5–2× the job's observed duration.
- Every `pull_request` workflow declares top-level
  `concurrency: { group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}, cancel-in-progress: ${{ github.event_name == 'pull_request' }} }`.
  Pushes to `main` and scheduled runs are never cancelled.
- Actions are pinned at or above their first Node 24 major (`MIN_ACTION_MAJORS` in the gate). When
  GitHub deprecates a runtime, raise the table first, then the workflows.
- A job never runs `pnpm --filter @agent/core build` before `pnpm run build`.
- Never interpolate untrusted event fields (`github.event.pull_request.title`, branch names, comment
  bodies) into a `run:` script. Pass them through `env:` and quote the variable; otherwise a crafted
  title runs shell commands.
- SHA-pinned actions carry their major in a trailing `# vN` comment; the gate reads it and rejects a
  SHA without one.

**Procedure when you add or change a workflow step:**

1. **One owner per suite on pull requests.** `pr-validation.yml` owns the PR run of core (sharded),
   actuators, boundary tests, lint, typecheck and format. Other workflows skip their copy on
   `pull_request` and `merge_group` events at step level, so check names stay stable for branch
   protection. See `.github/workflows/README.md`.
2. **No skip cascade.** A test or smoke job never `needs` a lint/validate job — only the shared
   `build-artifacts` job — and independent check steps inside one job run with
   `if: ${{ !cancelled() && steps.workspace.outcome == 'success' }}`, so one push reports every
   failing signal. Path-based skipping lives in a `changes` job plus an always-running result
   job (`cross-os-result`), never in a workflow-level `paths:` filter (required checks would stay
   pending). Every workflow with required checks also triggers on `merge_group`.
3. **Do not depend on step order between workflows.** Example: a test that `mkdtemp`s under
   `active/shared/tmp/` must create that directory itself. Once cross-os stopped running the core
   shards first, such a test failed on CI.
4. **Grep `tests/` for pinned workflow text** (`grep -rn "actions/" tests`).
   `tests/workflow-operations-contract.test.ts` asserts parts of the workflows.
5. Run `pnpm check -- --only ci-workflow-contract` and the prettier format check over the workflow
   files.
6. **Keep a new test or check step triageable.** Pipe its output into the job's capture log
   (`shell: bash` and `2>&1 | tee -a "$RUNNER_TEMP/kyberion-ci-output.log"`; `shell: bash` turns
   on `pipefail`, so the step still fails). End the job with the `Triage failure` step
   (`if: failure()`, `uses: ./.github/actions/ci-failure-triage`).

**Core coverage on main and scheduled runs.** Keep the serial core suite split across six
isolated runners, using Vitest's blob reporter to retain coverage maps and test outcomes.
Shard commands may disable only the four percentage checks locally; the aggregate uses the
unchanged root coverage configuration and native `--merge-reports --coverage` to enforce the
global floor. Never average shard percentages. Require successful build and all shard jobs,
plus exactly the six expected nonempty blobs before merging, so a missing, failed, cancelled,
or timed-out shard cannot produce a green partial report. Keep PR/merge-group core tests owned
by `pr-validation.yml`. The workflow operations contract guards this wiring; when upgrading
Vitest, compare unsharded and merged summaries on complementary branches and an untested file,
and verify both threshold and test failures remain failures.

### CI failure triage — who acts on what

A red job writes a **CI failure triage** section to its job summary. The section lists each failure
with a root-cause class, a stable signature and the exact next command. The same classifier runs
locally: `pnpm kyberion ci triage <log-file ...> [--job <name>] [--json]`, or pipe a log into it
(`gh run view <id> --log-failed | pnpm kyberion ci triage`). Read the triage before you open the
raw log, and act on it in one round:

| Class                  | Meaning                                                                                                                    | Who acts / next step                                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generated-drift`      | A freshness gate (`op-registry`, `env-registry`, `vocabulary-types`, …) found a stale generated file (`"changed": [...]`). | PR author. Run the printed generator (derived from `ci-gates.json`, e.g. `pnpm generate:op-registry`), or `pnpm kyberion resolve generated`, then commit the result. Re-run the gate with `pnpm check -- --only <gate>`.                        |
| `ratchet/registration` | A ratchet grew (`increased from X to Y`) or a boundary / allowlist / registration test failed.                             | PR author. Follow the registration ceremony in [kyberion-development-practices §1](./kyberion-development-practices.md). Prefer fixing the code over growing a baseline.                                                                        |
| `gate-failure`         | Another `pnpm check` gate or the type checker failed.                                                                      | PR author. Run the printed `pnpm check -- --only <gate>` or `pnpm typecheck`.                                                                                                                                                                   |
| `test-failure`         | A Vitest test failed. The triage prints the assertion and a targeted rerun command.                                        | PR author. If the test is marked `suspected flake` (timers, TTLs, timeouts), reproduce it with the loop command. Fix it with fake timers or an explicit clock. Never just retry. See [WRITING_TESTS](../../../docs/developer/WRITING_TESTS.md). |
| `platform`             | The test failed only in a macOS / Windows job.                                                                             | PR author. Apply §2 of [kyberion-development-practices](./kyberion-development-practices.md) (cross-platform determinism). A test that fails only on slow hosted runners is also a flake candidate.                                             |
| `infra`                | Install, checkout, network, artifact or runner trouble before the tests ran.                                               | Anyone. Re-run the failed jobs (`gh run rerun <id> --failed`). If it repeats, treat it as a workflow defect and fix it under this section.                                                                                                      |
| `unknown`              | Nothing matched. The triage attaches the first error block.                                                                | PR author. Read the failed step log. If the shape will recur, add a pattern and a fixture to `scripts/lib/ci/ci-failure-triage.ts` / `scripts/ci_failure_triage.test.ts`.                                                                       |

**Red CI on your own PR.** Read the job-summary triage (or run `pnpm kyberion ci triage` on the
log), fix every listed failure in one push, and re-run the printed commands locally first. Pending
CI is not green.

**Cancelled, not failed.** A job with conclusion `cancelled` and _empty_ `runner_name` and `steps` in
`gh api repos/{owner}/{repo}/actions/jobs/<job-id>` was never assigned a runner — a hosted-runner
capacity flake (often ~15 min in queue, typically on `macos-latest`), not a code or workflow defect.
First rule out a concurrency cancellation: a newer `pull_request` run in the same concurrency group
supersedes the old one and is expected. Otherwise re-run just that job with
`gh run rerun --job <job-id>`; its dependents (e.g. `cross-os-result`) re-run automatically. A job
cancelled _after_ steps ran is different — read the last step's log before retrying. The triage
classifier already maps the `needs.<job>.result` echo (`build-and-smoke=abandoned`, `…=cancelled`)
in summarize-job logs to `infra` with these commands.

**Recurring environmental signatures.** Some red CI repeats across unrelated PRs without a code
cause. `scripts/dot/dot_executor_step.test.ts` — `stops a Pipeline wait/command … after a
separate process adds a dependency` (timeout, then a `status: 0` assertion) recurred on PRs
that touched neither `scripts/dot` nor Pipeline execution: the children are the subject
(cross-process store mutation), so the fix was aligning their subprocess budgets to suite
convention, not mocking them. If the signature recurs on main past that fix, the defect is
deeper — investigate rather than retry. A mass `Install CJK fonts` failure (`apt-get` timeouts
against `archive.ubuntu.com` / `security.ubuntu.com`) means the runner↔mirror path is down —
every job installing `fonts-noto-cjk` fails identically, so wait for connectivity and rerun
rather than diagnosing each job. A cancelled job with empty `runner_name` is hosted-runner
capacity — rerun the job, not the diagnosis.

**Red CI on `main`.** `.github/workflows/main-failure-triage.yml` runs after a failed `CI` or
`Cross-OS Smoke` run on `main`. It opens one issue per failing signature (label `ci-main-red`,
deduplicated by the hidden `ci-triage-signature` marker), or comments on the open issue that already
has that signature. When the same workflow completes green on `main`, the run closes every open
`ci-main-red` issue that workflow opened — signatures are failure-derived, so green means resolved.
A later red run with a closed signature _reopens_ that issue instead of filing a duplicate, keeping
one thread per signature. An agent that picks up an issue still
fixes on a branch from `main` and opens a fix PR whose body says `Fixes #<issue>` — the merge
closes it immediately rather than waiting for the next green run.

**Port main fixes to affected PRs.** A PR branched before the fix keeps failing with the same
signature. After the fix PR merges, update each open PR whose triage shows that signature: rebase
or merge `main`, or port the fix commit. Do not re-diagnose the failure on each PR.

**Generated catalogs in shared checkouts.** Regenerate knowledge indexes in the PR's isolated
worktree, using only the files that ship with that branch. A shared checkout can contain another
task's untracked knowledge file; its index entry then becomes a broken link in CI. Before pushing,
run `pnpm generate:knowledge-index` and the `documentation-links` PR gate in the isolated worktree.
Do not copy an index from a dirty checkout or add another task's document to satisfy the link.

**Build-artifact identity and diagnostics.** Freshness checks must compare directory
components after artifact-only path normalization: a buildinfo entry under `src-other/`
or named `src.ts` is never evidence that the compiler owns `src/`. Keep Windows
case/slash identity normalization local to build artifacts; never reuse it for tenant
or security paths. Source-specific failures name the actual scanned source and its
expected emit, each with that file's own timestamp; absent emits have a null timestamp
and orphan emits have no source provenance. Only mtime fallback uses target-wide newest
files. Cover older changed inputs beside newer unchanged inputs and missing/orphan
outputs in `scripts/check/check_stale_dist.test.ts`. Platform-specific fixtures must be
explicit skips elsewhere and included in the native platform's CI command;
`tests/workflow-operations-contract.test.ts` pins the Windows invocation.

**Typecheck depends on fresh dist and install state.** `pnpm typecheck` resolves
`@agent/*` workspace imports through each package's emitted `dist/*.d.ts`, so a
stale package build surfaces as dozens of phantom export errors (TS2305/TS2339)
rather than a staleness diagnostic, and a node_modules older than the lockfile
surfaces as phantom missing modules. `pnpm typecheck` therefore runs
`check:stale-dist` first — its content-hash scan names the actual stale target
and the remedy (`pnpm run build`), and `.npmrc` sets `verify-deps-before-run=warn`
so every script warns when the install state drifts from the lockfile. Fix the
reported staleness before debugging individual type errors.

**Gate budgets (`pnpm check`).** `scripts/run_checks.ts` defaults to at most 6 concurrent gates
with a 120s default per gate (`DEFAULT_GATE_TIMEOUT_MS`). On a resource-constrained host,
use `pnpm check -- --scope pr --jobs 1` (integer range 1–6). This changes scheduling only:
all selected gates, per-gate budgets, manifest-order reports and failure exit codes stay the same.
Pass `--check-jobs 1` to `pnpm kyberion pr create` so its real readiness rerun uses the same bound.
A failed or resource-terminated gate remains a failure; never substitute an isolated pass or
`--skip-readiness` for the complete run. Compare default and serial scheduling with
`scripts/run_checks.concurrency.test.ts`, and verify the complete selected set on the host.

The manifest marks `golden`, `module-boundaries`, `capability-seams-ast` and `catalogs` as
`exclusive`: preceding gates drain, the selected gate runs alone, and normal
concurrency resumes afterwards. The two repository-wide scans reached their
120s deadlines in a concurrent full run while the isolated golden gate passed.
The catalog scan also reached its 120s deadline after taking 114s in the
preceding concurrent run; its catalog, vocabulary and knowledge-index checks
remain intact. Isolation is a bounded resource mitigation, not proof of a unique root cause.
Keep the commands, checks, baselines, default six workers and per-gate deadlines
unchanged; validate isolated costs and the complete selected set after a change.

CI's integration and scripts shards pass `--skip-gate-tests`. It excludes
exact files that a PR-scope gate runs through Vitest. Keep those shards paired
with PR-scope validation on every event and leave local suite runs unfiltered.
The module-boundary scanner reuses regular-file checks within each scan across
its static and runtime graphs and dynamic-edge report. Start each scan with a
fresh cache so the next run sees repository changes.

A gate that times out on busy runs:

1. Time it alone and under the concurrent run, and profile it (`node --cpu-prof`). Make it faster
   first, and measure each optimisation separately, comparing CPU time across alternating runs in
   separate processes. Wall time on a shared host is too noisy. Example: `role-assumption-reachability`
   saved about 20% of its CPU (~41s to ~32s) by memoising workspace lookups, with a byte-identical
   report. A member-name prefilter looked faster in one wall-clock run but saved nothing in CPU, so it
   was dropped rather than kept as unproven soundness risk in a security gate.
2. If it still needs more time, give that gate a `timeout_ms` in `ci-gates.json` and state the
   measurement in its rationale (`Budget: …`). Do not raise the global default.
   `scripts/run_checks.test.ts` pins the default and the role-assumption budget.
3. Prove the gate still fails on a stale or broken input after the speed-up.
4. A pruning optimisation that a gate's verdict depends on needs a switch that turns it off, plus a
   differential test that compares the output with the switch on and off over fixtures for every
   case the pruning reasons about.

## §2 Runtime stores and retention

**Portable paths at scope and persistence boundaries.** Convert native absolute paths with `toRepoRelative` or `normalizeStoredPath` before using them as repository-relative resource bindings or stored references. Their in-checkout output uses `/` on every OS; physical filesystem paths continue to use native OS semantics. Do not weaken a capability issuer to accept backslashes when a Windows caller supplies an unnormalized path. Preserve foreign-path containment behavior. Gates: both path-resolver test files, `autonomy-learning-capability.test.ts`, and `autonomy-action-state.production-role.test.ts` cover canonical conversion, native physical paths, grant rejection and real scoped writes. File-symlink security cases additionally need Windows symlink creation privileges and must not be reported as passing when that prerequisite is missing.

### Native secret backends

Platform-specific credential access belongs in `secret-bridge.ts`. Callers that
need an out-of-repository secret use `readNativeSecretSync` when they require a
synchronous result, or `fetchSecret` for async access; they must not call the
macOS-only `fetchOsKeychainSecretSync` as a generic OS-store reader. The shared
reader selects macOS Keychain or Windows Credential Manager and returns the
backend identity with the value when callers need to report provenance.
Windows Credential Manager targets must encode both `service` and `account`
into a stable, collision-resistant target name: Credential Manager keys entries
by target, not by `(target, username)`. Keep the username check on every read
and delete. When migrating the legacy service-only target, read or remove it
only when its stored username exactly matches the requested account; never
expose or delete a different account's value.

When changing a native backend, verify that `fetchSecretSync` reaches it,
mutations invalidate the per-operation native-secret cache, and consumers such
as backup passphrase resolution do not fall through to an in-repository copy
when a native value exists. Keep values off process arguments and test Windows
Credential Manager through a mocked PowerShell boundary; a live probe may use
only a fresh, non-secret lookup identity. Regression gates:
`secret-bridge.os-keychain.test.ts`,
`foundation/secret-resolution-session.test.ts`, and
`scripts/lib/backup/backup-passphrase.test.ts`.

### VCS publication across Git worktrees

Publication provenance must inspect every new reachable commit, including each
parent diff of merge commits. Use the closed hardened history query with explicit
`--diff-merges=separate`; a current-tree scan or Git's default merge display can
miss a private artifact introduced only during merge resolution, even if a later
commit deletes it. Keep the verified destination baseline, bounded output,
replacement-object suppression and fail-closed classification. Enforce this with
real divergent-parent merge fixtures for personal, confidential and public paths
in `libs/core/vcs/git-publication-source.integration.test.ts`, plus the closed
probe grammar tests in `libs/core/shell/git-probe-hardening.test.ts`.

Development continuation must surface blocked or approval-waiting prerequisites
instead of reporting an idle turn as progress. Let the canonical dispatcher
reconcile approvals first, then inspect freshly read WorkItems in the same scope
and implementation dependency chain. Return the exact approval request or blocked
item evidence without consuming a repair attempt or publishing. Keep unrelated
missions and scopes out of this result. Regression tests in
`libs/core/mission/mission-development-continuation.test.ts` must cover pending,
blocked and dispatch-resolved waits so that the diagnostic fix does not prevent
approved work from resuming.

PR readiness and Knowledge checks use the source worktree. Standalone publication
uses the primary checkout's current approval store, installed identity, charters
and consumption ledger only after checking Git common-directory equality. Keep
these stores authoritative: copying trust records duplicates budgets and loses
revocations; sharing all runtime directories loses worktree isolation.

The host that runs the mutation installs the step authority. Pass it to
`runVcsMutationWithWorktreeGovernance` as `runtimeAuthority` (step id and approval
lifetime, bounded to one day — any other value resolves to one day), and do not
wrap the call in `withRuntimeExternalOperationAuthority`. An
authority installed in the worktree process makes the host keep the mutation local.
The worktree's gitignored personal tier holds no installed identity, so a matching
charter never applied and every `pr merge` / `pr create` waited for a human. The
enforcing integration is `scripts/pr/pr-merge-worktree-charter.integration.test.ts`.
Known limitation: a pipeline-driven `vcs:*` step (vcs-actuator under the pipeline's
runtime authority, `libs/actuators/vcs-actuator/src/vcs-helpers.ts`) already holds
an authority, so in a linked worktree it still stays local and asks for a human even
when a charter matches. Run such pipelines from the primary checkout until the
pipeline path forwards too.

The trusted publication child receives frozen PR text on stdin and preserves its
original information tier. It resolves only the source process scope; an absent
tenant/mission must never be filled from the destination's persisted scope. An
existing envelope, execution proof or resource ceiling stays in its owner process.
Limit host IO mediation to exact standing-stop reads, publication review artifacts
and one reservation; never run a caller callback with a broad store-writer role.

Headless request creation and human presence are separate facts. Explicit PR,
push and merge publication may queue an exact human decision, expose its protected full review,
and resume with the same invocation and effect. It cannot approve itself. Keep
assurance, separation of duties, revocation, charter stops and exclusive execution
reservations in force. Test missing onboarding, destination scope contamination,
protected-body provenance, exact approval resumption and ambiguous transport results.
Exercise the real child program across two actual Git worktrees with `VITEST`
unset in the child. The durable reservation floor must pass the same exact
host resource ceiling as the test scratch floor; a broad knowledge-tier grant
must never be added to make durable reservations writable. Replay must remain
blocked after the child exits. The enforcing integration is
`scripts/vcs-worktree-approval.integration.test.ts`.
Approval-store persistence defaults to the coordination writer, not mission lifecycle
authority. See `libs/core/vcs/governance-host.ts`, `libs/core/vcs/publication-host.ts`
and the PR readiness checklist for the operator flow.

When approval requirements change, update the real decision fixtures with the
recognized human authentication method; do not weaken production proof checks.
Approval-backed managed packs reject post-approval mutations at provenance
validation, before feature-specific lookup. Clear only the fixture's isolated
channel via `approvalStoreRoots()`. Retired pipeline contract tests follow the
archived canonical source, and surface-registry equality compares stable IDs
rather than filesystem enumeration order. Mission residue scans treat tier roots
as namespaces while still detecting orphan descendants and legacy mission roots.

Keep dependency installation explicit. pnpm 11 defaults to reinstalling before a
script when workspace state changes, including export-map edits. In headless
worktrees that can abort on a modules-purge prompt, or modify dependencies while
another test process is using them. `pnpm-workspace.yaml` keeps
`verifyDepsBeforeRun: warn`: script execution reports stale dependency state and
does not install. Recover actual dependency changes with
`pnpm install --frozen-lockfile`; release-age and build-approval policies still
apply to that explicit install. CI retains its separate frozen install step.

**Rule.** Every path directly under `active/shared/runtime/` must have an entry in
`knowledge/product/governance/storage-retention-catalog.json` in the same PR that adds its writer.
This covers directories and top-level `*.jsonl` / `*.json` files.

**Procedure:**

1. **Pick the policy by what the store is.**
   - Evidence, logs and caches: `ttl_days` + `action: delete`. Add `audit: true` for evidence.
   - Load-bearing state (registries, consumed-key ledgers, queues, keys): `action: review_required`.
   - A self-bounded file: no `ttl_days`, and the `note` names the mechanism that bounds it.
2. **Write the note.** Cite the writer module and say why the store is safe to delete or must never
   be deleted. The janitor's mtime TTL walks only directories. A top-level append-only ledger
   therefore needs a self-bounding writer or `review_required`.
3. **Never re-read a growing ledger in full on a hot path.** Use `readJsonLinesCached`
   (`libs/core/storage/jsonl-tail.ts`), which parses only bytes appended since the last call and replays on
   rotation or rewrite. Its rows are frozen and shared across calls: never mutate them. Do not prune a ledger whose rows mean "consumed forever" (for example the
   dot wake ledger); pruning it re-fires old wakes.
4. **Run `pnpm check -- --only runtime-store-retention`** (part of `--scope pr`). It fails with
   `file:line` for any literal runtime path that has no entry. Add a file-scoped exemption, with a
   reason, in `scripts/check/check_runtime_store_retention.ts` only for strings that are not real stores.
5. **Check the janitor report.** `uncoveredRuntimeDirs` / `uncoveredRuntimeFiles` must not list the
   new name. A name there means a store was created through a dynamic path the gate cannot see; add
   its catalog entry by hand.

### Tenant-partitioned runtime state

- A new runtime store that keeps per-tenant records under `active/shared/runtime/` registers its
  root in `PARTITIONED_RUNTIME_STATE_ROOTS` (`libs/core/foundation/runtime-state-roots.ts`) and
  lays files out as `<root>/<tier>/<tenant>/…` through `storagePartitionSegments` (untenanted
  records under `system/`). Mirror `<root>/personal/` and `<root>/confidential/` in
  `security-policy.json` `tenant_scope.protected_prefixes`, add the prefixes to the
  `storage-layout.test.ts` expectation, and decide its offboarding disposition in
  `TENANT_RUNTIME_PARTITION_TARGET_KINDS` (the `satisfies` clause fails to compile until you do).
- Build those paths with `partitionedScopedPath(root, scope, …)` (`libs/core/storage/physical-namespace.ts`),
  which keeps the scope's entity segments (`organizations/<id>/…`) below the partition. Do not use
  `physicalScopedPath` (`<base>/tenants/<slug>/…`) for new tenant state under
  `active/shared/runtime/`: that layout is invisible to tier-guard's tenant check, backup/restore
  and `TENANT_RUNTIME_PARTITION_ROOTS` (`tenantRuntimePartitionOf` cannot classify it), so it is
  only offboarded when its base is hand-listed in `scope-offboarding.ts`
  (`PHYSICAL_SCHEDULE_ROOT`, `PHYSICAL_PRESENCE_ROOT`, `PHYSICAL_TENANT_LEARNING_ROOTS`).
- Migrating a legacy `tenants/<slug>` store: register the root, write only the partitioned path,
  keep a read fallback to the legacy copy while it may still hold live data (remove the legacy copy
  on the next write — `generation-cost-settlement.ts`), or skip the fallback when the data is
  short-lived (`scripts/reasoning/reasoning_credentials.ts` proofs expire in 15 minutes). Add the old base to
  `PHYSICAL_LEGACY_TENANT_STATE_ROOTS` so offboarding still removes leftovers — also when the live
  migration stays operator-reviewed: `dot-state-paths.ts` keeps `pnpm kyberion dot migrate-state`
  for a live tenant, but an offboarded tenant's `dot/tenants/<slug>/` copy is exported and
  soft-deleted automatically (owner decision 2026-11-05; no gate exception).
- Tenant content in a shared observability store (`active/shared/observability/<store>`) has the
  same defect: tier-guard, backup and offboarding cannot see it. The delegation trace and records
  moved to the registered ledger root `active/shared/runtime/delegation-records/` (tenant partitions
  only as the tenant-bound `delegation_record_store` role); their shared legacy copies are
  read-only, attributed per row (stamp, else mission location), migrated on the next write and
  scrubbed by tenant offboarding (export, then audited prune / soft-delete). A store that only
  keeps tenant-free data says so in `tests/fixtures/tenant-observability-store-inventory.json`.
  The same holds for a shared runtime queue: the background-delegation notification queue moved
  from `active/shared/runtime/delegations/notifications.jsonl` into each delegation partition
  (`<partition>/notifications.jsonl`). A queue with ack/claim state keeps it across the move:
  claiming a legacy row appends the claimed copy to its partition, which shadows the legacy row
  (never a runtime rewrite of the shared file), and offboarding prunes the tenant's legacy rows
  under the queue's own lock (`SCOPE_OFFBOARD_DELEGATION_NOTIFICATION_PRUNE`).
- Gates: `tests/tenant-runtime-store-registration.test.ts` (every `physicalScopedPath` base under
  `active/shared/runtime/` must be an offboarding `PHYSICAL_*` base; dynamic bases and deliberate
  exceptions go in `tests/fixtures/tenant-runtime-store-allowlist.json` with a reason),
  `tests/tenant-observability-store-registration.test.ts` (every `active/shared/observability/<store>`
  a source file names is classified; the unclassified baseline only shrinks; the delegation store
  and its notification queue stay partitioned and offboarded; only `runtime-state-roots.ts` names
  the legacy `active/shared/runtime/delegations/` queue),
  `storage-layout.test.ts` (protected prefixes), `scope-offboarding.test.ts` (one disposition per
  registered root; the tenant-state purge test), and the store's own partition test (e.g.
  `delegation-idempotency.test.ts`, `generation-cost-settlement.test.ts`).

### Tenant data migration preflight

- Preserve value provenance separately from restored values. Filling a default
  during legacy migration does not establish that the original author supplied
  it. WorkItem migrations keep unknown context origins unknown; test a real
  old-format record without `context` / `context_origin`, not only a record
  created by the new writer (`work-coordination.test.ts`).
- Plan and validate every tenant before the first copy or deletion, including in
  dry-run. Reject symlinks and unsupported file types; a README exemption applies
  only to a regular file, never a directory or link that recursive cleanup would
  discard. Keep source writers quiesced during the operator-reviewed migration.
- Relink only the declared JSON/JSONL reference files. Copy every other attachment
  as bytes through secure-io and refuse destination overwrites. Keep real role and
  path checks in synthetic migration fixtures; `migration/0003-deal-home.test.ts`
  exercises dry-run, byte preservation, existing targets and preflight failures in
  `registration-tests`.
- Copy-and-delete is not a multi-tenant transaction. An I/O failure can leave a
  partial destination while the source remains. Inspect and reconcile it manually;
  do not delete originals or bypass the existing-target refusal to force a retry.

### Immutable scoped evidence attempts

- Use `writeScopedArtifactAttempt` / `readScopedArtifactAttempt` in `libs/core/workforce/artifact-store.ts` for immutable, repeatable evidence. Keep the full evaluation binding in the parent key and keep the effect identity stable across evaluation revisions. Use the existing owner scope, artifact class and index; never introduce a parallel ledger or put tenant evidence in the system partition.
- A create collision adopts only a fully validated existing winner. Validate its scope, parent/effect identity, original content hash and lifetime; a different valid verdict is not a reason to overwrite it. Historical validation must accept well-formed expired evidence so the facade can allocate the next bounded attempt. Domain adoption separately rechecks current policy, source versions and time.
- A payload written before its index row is an orphan. Retry the governed attempt writer to validate the immutable payload and repair only its registration. Read-only access must not repair it. Do not rewrite the bytes, extend expiry, remove a conflicting index row, or skip a corrupt occupied slot.
- An indexed latest attempt with missing payload is unknown history, not proof of expiry or non-execution. Stop allocation and recover the original evidence through the owning workflow. Clock regression, exhaustion of 128 attempts and conflicting registration also fail closed. Domain reuse must select the latest attempt; an old reference cannot become current after a clock rollback.
- Persist confidential trace data through the same scoped facade with class `log`, using only IDs, hashes and references. Do not invent a tenant log directory or rely on an audit ID whose append failure was swallowed. Keep external trace export disabled for offline fixtures.
- Validate all attempt-directory ancestors with the repository path boundary, then check metadata only on the owned directory leaf. Never stat tenantless structural tier parents to establish an owner's directory safety, or broaden tenant grants to make those reads pass. The boundary rejects ancestor symlinks and file ancestors; leaf/index/payload metadata checks retain their normal authorization. Test attempt creation and these path failures with the unchanged security policy, an isolated registered tenant and owner, as well as the hermetic corruption suite.
- Enforcing regressions: the whole `libs/core/workforce/artifact-store.test.ts` covers create collisions, expiry, registration-only recovery, missing payload, corruption, scope, symlinks and clock boundaries. Receipt and routing consumers must also test fresh-source validation and zero effects on unavailable evidence.

### Hearing writer consistency

- Every hearing writer uses `updateHearingRecord` with the same namespace/session inter-process lock. Never lock only the final save of an older snapshot. Async preparation runs outside the lock; reload and compare the relevant revision before writing.
- `record_revision` fences replacements; `requirements_revision` tracks semantic requirements, excluding canvas and source-turn metadata. Changed answers invalidate the human decision. Missing legacy revisions mean zero; malformed revisions fail closed. Canvas version allocation and HTML publication share the record lock, skip orphan versions, and never overwrite an existing version.
- Complete or partial handoff markers prevent requirement edits. Before an external effect, validate the decision again and persist a short-lock reservation; never start if that write fails. After effects start, failures retain the reservation. Never clear it based on elapsed time or claim that a failed response proves no effect occurred. Inspect existing mission/inventory outcomes instead of starting the same work again.
- Durable hearing storage and explicit copy-on-write migration now follow the receipt procedure below. Legacy tmp-only records retain the old 24-hour risk until migrated; a reservation is never proof of an external effect.
- All writer processes must use this protocol and share filesystem/PID namespaces. Stop old writer processes before starting upgraded writers; a mixed-version rolling deployment is not supported. A code rollback does not migrate data, but old code ignores the protections: quiesce writers and inspect outstanding reservations before rollback. Do not erase fields to make a retry possible.
- Regression gates: `hearing-write-consistency.test.ts` exercises deferred races, legacy inputs, scope isolation and write-failure injection; `hearing-process-consistency.test.ts` runs two real child writers. The hearing client suites verify bounded conflict messages without clearing pending/unknown guards.

### Durable hearing decision receipts

- Hearing records and canvases now use `active/shared/runtime/hearing/<tier>/<tenant|shared>/<namespace>/<session>/`. Tenant hearings are confidential; legacy local `all`/`unscoped` namespaces are personal/shared. Reject named tenants that collide with those legacy sentinels and ambiguous multiple-tenant scopes. Do not infer a tenant or downgrade invalid names to shared.
- The hearing-only state registry enforces secureIO knowledge-tier read/write permissions, tenant isolation, and fail-closed missing/corrupt or incomplete hearing protection declarations. A server-viewer-derived storage facade uses the existing authorized role only during synchronous hearing storage/lock operations. Its closed data-only operations clone inputs before elevation and never accept caller callbacks. It captures scope before background work, rejects token writes and token access to personal/shared, and never elevates model calls or downstream execution.
- Aggregate directory moves and recursive removal at the hearing root or its ancestors require protected-tier and tenant authorization, including canonical path aliases. Broad runtime write permission must never relocate private receipts into an unprotected tree. Keep structural mkdir separate from destructive aggregate operations.
- New explicit mutations atomically publish a staged session directory under the existing lock. Legacy reads remain read-only. On explicit POST, copy available legacy canvases and the updated record into the stage, then rename it into place. Failure before publication leaves legacy authoritative; after canonical publication, missing/corrupt records or missing canvases never fall back to tmp. Background canvas completion cannot migrate a legacy-only session.
- Persist versioned decision requests with `version: 1`, `operation_id`, `scenario_id`, and `requirements_revision`. Their receipt is embedded in the same atomic record write and binds namespace/session, authenticated principal/member/source, server-derived organization/project/tier scope, scenario and revision. Exact same-ID replay is read-only; different bindings return 409. New stale requests return 409. Legacy empty-body decisions keep their snapshot fence but create no receipt and cannot backfill old browser markers.
- `GET /api/hearing/:session/decision-receipts/:operation` requires the exact version/scenario/revision and authenticated decision-capable member. Missing evidence returns `unknown`, never proof of non-execution. Superseded receipts prove only historical acceptance: replay does not restore decided fields or return current record/handoff guidance. Ordinary hearing responses omit internal receipts and operation pointers. Receipt collections are bounded at 128; reaching capacity fails closed without deleting prior proof.
- The new root is `review_required`, with no TTL and no automatic metrics/tenant-offboarding enrollment. Operator deletion/export requires a separate reviewed recovery/retention decision. Never erase receipt evidence or unresolved downstream reservations to enable retry. Existing tmp-only hearings are still vulnerable to tmp expiry until explicitly migrated.
- Rollout requires all hearing writers to be quiesced and upgraded together. Old versions continue using tmp and must not run beside, or be rolled back over, migrated durable sessions. Do not delete canonical directories to make old data reappear: complete operator deletion destroys the migration authority marker too, so recovery from that destructive action is not guaranteed. Inspect/reconcile outstanding records before any operator-led rollback. The lock requires shared filesystem and PID namespaces; atomic writes support process restart recovery, not multi-host exactly-once or power-loss-proof persistence.
- Backend receipt support does not upgrade existing UI pending markers, unlock unknown actions, or resend downstream work. UI reconciliation remains a separate change that must preserve exact-operation and navigation/scope guards.
- Regression gates: `hearing-durable-storage.test.ts`, `hearing-decision-receipt.test.ts`, `hearing-decision-receipt-routes.test.ts`, `hearing-storage-access.test.ts`, `hearing-storage-boundary.test.ts`, and the existing hearing writer/process/client suites. Cover interrupted staging, canonical deletion/corruption, tmp cleanup, real process restart and concurrent replay, historical receipts, production surface identity, missing/corrupt policy, and real secureIO cross-tenant/tier denials.

### Customer decision writer consistency

- Every read → plan → write sequence on a customer decision case (`scripts/customer/customer_decision.ts` draft, generate's write, submit, send, respond, confirm, status) runs under `withCustomerDecisionCaseLock` (one inter-process lock per tenant + case, `libs/core/customer-decision/store.ts`). Take it under the caller's own identity, outside the narrow store roles, and re-read the agenda, ledger and receipts inside it. Async work (the generate model call) runs outside the lock; the write then re-reads and refuses a changed agenda.
- `respond` writes a write-ahead record (`<case>/respond-journal/<receipt_id>.json`: the receipt with its decision ids pre-assigned under the lock, and the effective decisions before) before the ledger append, then ledger → receipt → audit → switches → brief input, and removes the record. The next respond / confirm / submit / status of the case completes a run that stopped part way (`reconcileCase`); a run whose ledger write never happened is dropped and audited `not_applied`. Every completion step is idempotent. Never make a later step a precondition of an earlier one, and never delete a journal record that cannot be read — `status` reports it under `reconciled.stuck`.
- The deal note is best-effort (narrow `customer_decision_deal_note_writer`, never `mission_controller`): a failure is logged and audited, never fails the respond. Customer-written text in a note is quoted on one line, control/bidi characters removed, truncated, attributed (`quoteCustomerText`).
- An unexpected failure of the customer-facing verbs is audited with a reason code (`diagnosticCode`, never the token or the message); the customer room logs that code as a warning and never forwards it.
- The room spawns the facade with `facadeChildEnv` only (exec allowlist, ambient role / persona / sudo / mission keys blanked, `SYSTEM_ROLE` cleared, `KYBERION_TENANT`, `KYBERION_ROOT`); `--dir` is accepted only in test runs.
- Regression gates: `scripts/customer/customer_decision.test.ts` (fault injection after the ledger and after the receipt, then status / retry repair; deal-note role and failure; coded traces; `--dir` gating), `presence/displays/customer-room/src/server/facade.integration.test.ts` (concurrent built-facade respond children: no lost decision, unique ids, one receipt per double submit; child env), `libs/core/customer-decision/store.test.ts` (lock exclusivity, journal records).

### Hot paths: parse once, probe concurrently, fsync only what must survive

Baseline-check and mission start grew slow enough that CI `golden` / `registration-tests` timed out and load-sensitive tests flaked (profiled 2026-11-29, MSN-PERF-HOTPATH-20261129). Each cause was work repeated per call that only needs doing once per input:

- **Governed policy reads**: `tier-guard` parses `security-policy.json` once per distinct file text (still read each call, so edits apply immediately; an unparseable file is never cached and keeps failing closed; the cached object is deep-frozen). Do not add a policy reader that re-parses per decision.
- **Per-call construction**: build `Intl.DateTimeFormat` (and similar costly objects) once per key — `cron-utils` reuses one formatter per timezone, because missed-occurrence scans evaluate every minute of a week. Look-ups by name go through an index (`foundation/env.ts` `entryByName`), not a linear `find` per call.
- **Provider CLI probes**: callers that can await use `loadProviderCapabilityRegistryAsync`, which runs the independent version / auth / sandbox probes concurrently and feeds the unchanged synchronous verdict logic. Never retry a prefetched probe that failed.
- **Repeated hashing**: one inspection that hashes the same inputs several times memoizes by stat identity (inode, size, mtime, ctime — `check_stale_dist.ts` `hashFile`), never by mtime alone.
- **Durability**: `safeWriteFile` fsyncs the file and its directory by default. Pass `{ durable: false }` only for re-derivable, best-effort data such as counters and metrics (`writer-lease-metrics.json`); state, leases, journals and receipts stay durable. The write stays atomic either way.
- Regression gates: `libs/core/pipeline/cron-utils.catchup.test.ts` (one formatter per timezone), `libs/core/tier-guard/tier-guard-policy-corruption.test.ts` (no mixed policy versions, corrupt policy fails closed), `libs/core/provider/provider-capability-registry.test.ts` (concurrent probes match sync verdicts; failed probe not retried), `scripts/check/check_stale_dist.test.ts` (same-size edit with restored mtime is re-hashed), `libs/core/secure-io/secure-io.test.ts` (non-durable write skips fsync and stays atomic). Measure with `node --cpu-prof` before and after; never raise a gate timeout to absorb the cost.

### Prompt hooks: bounded latency, fail-open

A UserPromptSubmit hook runs before every prompt the person sends, so its latency is the person's wait and its failure must never be theirs.

- **Rule**: work a prompt hook adds beyond the governance text has a budget counted from the hook's `main()` entry (after node start and the static module load), checked between phases, and an outer host timeout. Load the extra work's modules lazily inside the prompt branch, so other events never pay for them; start an uninterruptible step only when enough budget remains; give every lock wait the remaining budget, never a default. The governance text is written whatever the extra work does: run it in its own failure domain. Past the budget it returns nothing and records nothing; any error returns nothing. It never blocks, retries or asks.
- **Procedure**: prompt-time memory recall (`libs/core/knowledge/host-session-recall.ts`) is the reference. Its budget is `host_session_recall.deadline_ms` (800 ms) in `knowledge-feedback-policy.json`, checked before the index build (which starts only with half the budget left), after ranking and before the receipt write; the usage-aggregate lock gets the remaining budget as its timeout. Measure the whole hook process, not the function: 20 runs of `node scripts/provider_hook_entry.mjs claude UserPromptSubmit` with a realistic payload and `KYBERION_KNOWLEDGE_DELIVERY_DIR` / `KYBERION_KNOWLEDGE_USAGE_PATH` / `KYBERION_KNOWLEDGE_FEEDBACK_DIR` under `active/shared/tmp/` (2026-12-05: p95 655 ms on, 332 ms off). The `UserPromptSubmit` registrations in `.claude/settings.json` and `plugins/kyberion-claude-code/hooks/hooks.json` carry `"timeout": 5` (seconds) as the outer bound. Per-prompt counts and elapsed time go to the prompt's audit row (`memory_recall`), never the prompt text. `KYBERION_MEMORY_RECALL=off` (or `0`, `false`, `no`) turns it off for one process. Raise the budget only with a measurement, never to absorb a regression.
- **Gate**: `libs/core/knowledge/host-session-recall.test.ts` (deadline before and after ranking: no text, no receipt, no ledger; under half the budget the index build never starts; the aggregate lock timeout is the remaining budget; retrieval error yields no text), `scripts/claude/claude_code_hook.recall.test.ts` (recall throws: the governance context is still written) and `scripts/codex/codex_cli_hook.test.ts` (no session id, nothing happens; recall and co-session output survive each other's failure).

### Tool hooks that fire on every call: return before loading the runtime

A hook registered for a frequent tool (the Read hook that records memory `opened`) runs on every call, so its cost is paid on every read and its failure must never be the read's.

- **Rule**: decide in the dependency-free bootstrap (`scripts/provider_hook_entry.mjs`) whether the call can matter, and return before importing `dist/` when it cannot; the target cost of an irrelevant call is node start-up only. Load the recording modules lazily. Every failure — unreadable payload, missing `dist/`, a lock that does not come, an unreadable ledger — is debug-logged and swallowed: the hook writes nothing to stdout, never blocks, retries or asks. Lock waits on this path are short (500 ms); a missed count is the cost.
- **Procedure**: the Read hook (`PostToolUse`, matcher `^(Read)$`, argument `PostToolUseRead`) returns early unless `tool_input.file_path` is a `.md` file whose path contains `knowledge/` (`knowledgeReadPayload`). Judge the path, never the payload text: the Read payload carries the file's content after `tool_input`, so the path is probed from the text without parsing it (a linear scan, no regex) and the full parse runs only for a kept read or an unusual key order. Measure the whole hook process with an in-process timer (30 spawns of `node scripts/provider_hook_entry.mjs claude PostToolUseRead` with a realistic Read payload, against `node -e ""` as the floor). 2026-12-06: non-knowledge Read p95 46.2 ms against 42.2 ms node start-up (43.9 ms when its content names `knowledge/`); a knowledge Read loads `dist/` (p95 143 ms for a session without a ledger). Receipts of a smoke go under `active/shared/tmp/` through `KYBERION_KNOWLEDGE_DELIVERY_DIR` / `KYBERION_KNOWLEDGE_USAGE_PATH` / `KYBERION_KNOWLEDGE_FEEDBACK_DIR` and are removed afterwards. The registrations carry `"timeout": 5` (seconds) as the outer bound.
- **Gate**: `scripts/provider_hook_entry.test.ts` (a non-knowledge Read never calls the loader; a failing load writes nothing) and `libs/core/knowledge/host-session-lessons.test.ts` (opened once per session, never as used, a retry keyed on the row; a tenant session writes only its own partition).

## §3 Daemons and child processes

**Daemon contract.** This applies to every long-running loop: scheduler, supervisor,
generation-schedule, bridges.

**Detached maintenance lifetime.** `detached: true` changes the OS process group;
it does not release Node's `ChildProcess` event-loop reference. For explicitly
background maintenance with ignored stdio and `shutdownPolicy: detached`, call
the returned child's `unref()` after managed registration. Preserve submission
markers, supervision, child logs and failure markers. Do not globally unref
manual/watch children or use `process.exit()` to hide a retained handle. Verify
the actual baseline call site and natural parent exit with a finite managed
Node child in `scripts/run_baseline_check.maintenance-submission.test.ts`, then
run the golden gate under its unchanged deadline. A successful output oracle
alone does not prove the process exited.

**Windows local IPC ACL.** Node's default named-pipe DACL grants read access to
Everyone and Anonymous. Every application-owned Windows pipe listener must await
`restrictWindowsNamedPipeAcl()` before it advertises readiness or processes a
client. The helper applies and reads back a DACL limited to the current user,
SYSTEM and Administrators. Treat a hardening failure as startup failure. Keep the
platform guard and fail-closed behavior covered by
`libs/core/virtual/windows-named-pipe-security.test.ts`; run it with the terminal,
supervisor and PTC IPC tests when changing a listener.

- **No overlapping ticks.** Use a self-rescheduling `setTimeout` loop with an in-flight flag, not an
  async `setInterval`.
- **Handle `SIGTERM` and `SIGINT`.** Stop the timer, wait for the in-flight tick (bounded), release
  any leader or lease lock, record a `stopped` heartbeat, and exit 0. The reference implementation
  is `scripts/agent/agent_runtime_supervisor_daemon.ts`.
- **A shutdown is not a failure.** A child that exits because the daemon forwarded `SIGTERM` during
  shutdown must not raise an ops alert or an `error` heartbeat; mark the shutdown and report the
  tick as cancelled.
- **Never hand a lease over while work still runs.** If the in-flight tick did not drain in time,
  release the leader lease only immediately before exiting, never while the abandoned tick can
  still act (a second leader would double-run schedules).
- **A tick's cost must not grow with history.** Work a daemon repeats every tick (scans of run
  journals, mission dirs, ledgers) must skip records that cannot have changed — memoise settled
  records by file size + mtime, as `sweepAwaitStateRuns` does — and yield to the event loop
  (`setImmediate`) during long synchronous passes so the heartbeat refresh timer still fires. A
  sweep that re-parsed every pipeline run journal each tick reached 180 s on a long-lived checkout
  and kept the chronos heartbeat stale. Regression gate: `pipeline-await-resume.test.ts`.
- **A scheduled script needs its own write grant.** Register a role for it
  (`authority-roles/<name>.json`, the role index and `security-policy.json`) with a write scope
  narrowed to the files it produces, and assume that role around the write with
  `withExecutionContext`. Do not rely on the role derived from the script's file name: run as a
  pipeline `system:shell` step, the child inherits the runner's role (`run_pipeline.bundle`).
  Prove it with a hermetic tier-guard test (copy of the governance policies under a temp
  `KYBERION_ROOT`; under the repo root Vitest does not load the policy) and by running the
  schedule's pipeline once. Reference: `scripts/check/check_chronos_perf_baseline.test.ts`.
- **Give every child a deadline.** Kill the child when it expires, raise an ops alert via
  `sendOpsAlert`, and forward signals to the child on shutdown.

**Child-process contract:**

- Prefer the `secure-io` exec helpers (`safeExec*`, default timeout 30 s).
- When raw `spawn`/`spawnSync` is unavoidable (stdin piping, streaming), always pass a `timeout` or
  arm a kill timer. Always attach an `'error'` listener: an `ENOENT` without one crashes the process.
- When the raw child is a wrapper that starts the real server (`pnpm ... local:start`, a shell
  script, or another supervisor), signalling only the wrapper can leave the server orphaned and keep
  the parent alive through the retained child handle. Start the wrapper in its own process group on
  POSIX (`detached: true`) and terminate that group; verify command exit and port/listener cleanup,
  not only the output artifact. Reference: `scripts/check/check_chronos_perf_baseline.ts`.
- Probes of external CLIs (`--version`, keychain, osascript) are bounded at about 10 s. Report a
  timeout as "unavailable (timed out)", never as a hang.
  For a disposable diagnostic child, `safeExecResultAsync` with `forceKillOnAbort` stops at the
  timeout or output cap and closes its pipes even if a descendant keeps them open. Regression gate:
  `libs/core/secure-io/secure-io.exec-options.test.ts`.
- **Streaming completion includes output drain.** A child's `exit` does not mean stdout has
  reached EOF. STT/TTS adapters finish on `close`, drain queued output on successful completion,
  and propagate nonzero exits, spawn failures and input-pump errors to the async consumer,
  including a consumer already waiting for its next chunk. Regression gates:
  `shell-streaming-stt-bridge.boundary.test.ts` and `shell-streaming-tts-bridge.test.ts` use real
  subprocesses and delay consumption until the worker exits.
- **A child given a loopback URL gets loopback in NO_PROXY via the shared helper.** A child that
  honors `HTTP(S)_PROXY` sends a request for `127.0.0.1` / `localhost` to the proxy, which cannot
  reach the parent's loopback (the credential relay, a local surface). Pass proxy vars only
  through `buildProxyPassthroughEnv` (it appends `127.0.0.1,localhost,::1` to `NO_PROXY` and
  `no_proxy` whenever a proxy is passed) and build an env that carries a loopback `*_URL` /
  `*_HOST` / `*_BASE_URL` with `withLoopbackNoProxy`, both from `libs/core/foundation/env.ts`
  (`PROXY_ENV_KEYS` is the single proxy allowlist; do not re-list the keys in a new child-env
  allowlist). Gates: `tests/loopback-child-env-no-proxy-boundary.test.ts` (registration-tests;
  allowlist with a reason for exceptions) and `libs/core/foundation/proxy-passthrough-env.test.ts`.
  A parent-side upstream hop that relies on Node's `http(s).Agent` `proxyEnv` warns once when the
  runtime ignores it (Node before 24.5) rather than silently connecting direct.
- **Selection requirements reach execution.** Streaming STT forwards the requested language per
  transcription through normal, replay, barge-in and calibration paths; shell adapters translate
  it into the worker environment without mutating process-wide defaults. Gate this with the
  realtime loop, calibration and shell STT regression tests.

**Surface result receipts.** A zero exit code or a human-readable success marker is not proof of
completion. Before projecting a child result into a user-facing success or duplicate status,
validate one complete, phase-appropriate structured receipt and correlate its destination and
source with the request. Reject conflicting verdicts, incomplete JSON and mismatched provenance.
For document ingest, exercise the parser and API together (`ingest-output-parser.test.ts`,
`ingest-result-route.test.ts`), including genuine duplicate and superseding receipts. Invalid
post-write receipts must stay uncertain (HTTP 502), never become a pre-execution rejection or
trigger an automatic retry; keep the interrupted/repeated-flow tests in `ingest-ui.test.ts`.

**Settings read-edit-save ownership.** Defaults are not saved preferences. A pane must wait for a
complete successful read before enabling editing or saving; loading failures need an explicit
read-only retry. Keep one request owner, cancel on unmount, and bind the loaded draft to the
current sign-in context. Freeze controls during saving and show success only when the complete
response matches the submitted snapshot. Clear success on a later edit. A definitive pre-write
validation rejection leaves the draft correctable; a lost or unverified write result requires
reading saved state before another write, never an automatic write retry. Preserve saved choices
that do not map to a simplified preset. For quiet hours, run `quiet-hours-view.test.ts` and
`quiet-hours-ui.test.ts` alongside the notification-preferences API tests, covering failed and
malformed reads, delayed replies, reload, repeated clicks, sign-in changes, unmount, explicit
validation rejection, malformed/mismatched saved receipts and overnight/timezone values.

**Surface preview ownership.** A response belongs to the current visible selection, not to the
last request that finishes. Select synchronously, clear old data immediately, and keep Close usable
while loading. Abort on replacement/dismissal and also guard every success, error and finalizer
with request generation; cancellation alone cannot stop an already-read body or an uncooperative
request. Bind the selection to its entry ID, artifact revision and current member context. Close
when actual rendered visibility changes (including derived tenant filters, deferral or a failed
queue read), when navigation hides the page, and on unmount. Verify a matching receipt and bound
the request lifetime. Exercise delayed fetch/body/error permutations, same-entry reopen, auth
revision changes, unchanged summary refreshes and timeout recovery in
`presence/displays/concierge/test/outcome-preview-ui.test.ts`; history must stay untouched.

**Server child roles.** Every child the Kyberion server (Concierge) spawns gets an explicit
`SYSTEM_ROLE` through `presence/displays/concierge/src/lib/server-child-env.ts`; never spawn one
unbounded. When a child needs authority the server itself must not hold (a writer, or a
tenant-bound ledger grant such as `decision_ledger_store`), do not add that role to the server's
`may_assume` (or issuance right for the grant) and do not clear `SYSTEM_ROLE`. Give the child its own one-purpose entry script that dispatches only the verbs the
server calls (e.g. `scripts/customer/customer_decision_overview.ts`, `scripts/dot/dot_lifecycle_worker.ts`), a
narrow system role granting just the roles that entry reaches, a reachability workspace entry in
`scripts/lib/role-assumption/role-assumption-workspace.ts`, and a regenerated
`role-assumption-unresolved-baseline.json` (`--print-unresolved-baseline`, never hand edits). Pin
it with a test that the server role is refused the role and the child role is allowed it
(`isRoleAssumptionAllowed`), and one that the entry cannot import the writer CLI. A child
bounded by the server role only shows up as a denied assumption at run time: check the route
against real data, not only mocked spawns.

**Resident-dot supervisor steps and deterministic failure storms.** A supervisor step that
iterates active charters must not retry an identical failure every sweep — a missing grant or
policy deny produced 1,881 repeated warns in ~16 h before `DotSupervisorStepCircuit`
(`libs/core/dot/dot-step-circuit.ts`) existed. Every new per-dot or per-loop step gate-runs
`admits(key)`, reports success, and on failure goes through `reportFailure`: identical
signatures (normalized — pids, epochs and uuids are masked) open the circuit at the threshold,
emit one deduped ops alert, hold with exponential backoff, and re-alert on each failed
half-open probe. Do not log unbounded warns per sweep inside a per-dot loop; classify through
the circuit. Steps that can produce volatile error text rely on signature normalization —
never streak on raw messages. For daemon locks, PID-liveness `EPERM` is not proof of death and
not proof of life: takeover requires the incumbent heartbeat to be fresh (`healthy`) AND to
vouch for exactly the lock pid with `status` `running|starting` — a stale or `stopping` record
means the lock is orphaned. Mark verifiably dead heartbeat pids (`ESRCH` only) `stopping`;
leave `EPERM` heartbeats alone. A dot watching an append-only store it writes to (e.g.
`ops-alerts.jsonl`) must declare `ignore_jsonl_kinds` for its own record kinds — the
`operator_notification_undelivered` rows the notify path appends would otherwise re-wake the
watcher every append (see `dot-append-watch.ts` `watchAppendOnlyIgnoredKinds` and the Watches entry
in [resident-dot-model](../architecture/resident-dot-model.md)). An undelivered operator
notification must also surface as a deduped companion alert through the shared dedupe state in
`ops-alert-log.ts` — appended directly, never via `sendOpsAlert`, which would re-enter the
delivery path it just failed.

**Watchdog paging (sleep-aware, per daemon).** The daemon watchdog
(`scripts/daemon/daemon_watchdog.ts`) watches the `DEFAULT_DAEMONS` that
`resident-services.json` marks `required`, plus `optional` ones that actually run here (an
owned OS unit or an enabled `owner_surface`); an optional daemon only ever warns. A stale or
missing heartbeat pages `critical` only when the previous watchdog run was unhealthy for the
same daemon AND ran less than `DAEMON_WATCHDOG_CONFIRM_WINDOW_MS` (2 × the unit interval)
ago (an optional daemon warns at that point). A first sighting — a grace run after a sleep
gap included — raises no alert and no recovery request: it is listed as `pending` in the
report and the run state, and the next run confirms or clears it. Recovery requests
(`daemon_restart`, which may reach the operator's approvals) are raised only for confirmed
outages, so a wake no longer queues a restart approval. The last run lives
in `active/shared/runtime/heartbeats/watchdog-runs/last-run.json`
(`scripts/daemon/daemon_watchdog_state.ts`). Alerts are keyed
`daemon-watchdog:<daemon>:<severity>` with a 60-minute re-page interval, and a daemon whose
episode alerted gets one `info` record when it recovers (`alerted` in the run state keeps the
episode open across a sleep gap); a first sighting that cleared on its own closes silently. `run_baseline_check`'s `scheduler:chronos-daemon-dead` page
uses the same state: it pages only when the watchdog's recent run also saw chronos unhealthy
(or no watchdog state exists), so a wake does not spend the day's alert. Never page on a single
heartbeat observation.

**Schedule failure tracking.** `completeScheduledPipelineRun` keeps `consecutiveFailures`,
`failingSince` and a bounded `lastError` (first failed step, ≤500 chars) per schedule and
resets them on success; the failed-schedule sweep alert carries them. Tracking never
auto-disables — that stays with the failure policy.

**RSS growth needs a rising heap floor.** `evaluateRuntimeHealthTrends` compares the upper
quartile of RSS in the first and last thirds of the window (≥ 50 MB and the configured
ratio), and reports it only when the post-GC heap floor (lower quartile of `heap_used_mb`)
rose by the same margin. A heavy in-process job spikes RSS (chronos reached 1 GB for one
sample) and a GC saw-tooth swings heap 90–365 MB without a leak; a leak raises the floor. The
RSS floor is not used — paged-out samples after macOS sleep fake a rising one — so off-heap
growth is out of this check's reach.

**Operational learning needs an explicit personal owner.** Machine signals
(`enqueueOperationalLearningSignal`) land in the personal organization only with the owner NHI
the process claims (`KYBERION_NHI_ID`); none is inferred. A daemon without one skips them and
raises a single daily `Operational learning paused` warning instead of one
dropped-candidate alert per signal. Setting the owner NHI in the daemon's service environment
is the installation owner's decision.

**Latency regressions need an absolute floor.** `evaluateDegradation` drops relative
regressions unless the last run is ≥ `LATENCY_REGRESSION_MIN_LAST_MS` (1000 ms) or slower by
≥ `LATENCY_REGRESSION_MIN_DELTA_MS` (500 ms); 69 → 294 ms is noise, not degradation.

**Review checklist** (when a PR adds a loop or a spawn): in-flight guard, signal handlers, stopped
heartbeat, child deadline, `'error'` listener, test with a mocked child.

## §4 stdout and logging in library code

**Rules:**

- Library code (`libs/**`, non-test) never writes to stdout. stdout belongs to the CLI and is often
  JSON that a pipeline parses.
- Library code returns data. The CLI renders human output. Diagnostics go through `logger` /
  `createLogger`, which writes to stderr and the per-process log file
  ([logging-policy](./logging-policy.md)).
- `console.*` in libraries bypasses the log file sink. The eslint `no-console` rule enforces this
  for `libs/`; a justified exception needs an inline disable with a reason.

**Procedure.** If a function used to print a table, make it return rows. Then let the CLI that calls
it (for example `mission_controller`) print them, and check every pipeline op that calls it still
gets clean JSON.

Storage janitor sweeps can touch thousands of paths in one run. Record routine per-path
deletions, archival, trash purges and status skips at debug. Use the janitor report for
counts and keep warnings visible for operator action. The baseline maintenance child
captures command output with a finite limit and caps inherited debug verbosity at info.
Use a foreground run when per-path diagnostics are needed. If the failure marker says
`command output exceeded`, check the child log for repeated messages. The storage
janitor test verifies that a deletion still updates the report and emits its path
only at debug.

## §5 Tests: pollution and host dependencies

When a test starts a child process that writes fixture files, await its exit after requesting termination and before resetting or removing the fixture directory. A signal alone does not establish that the child has stopped writing.

The shared live-state test sandbox includes both the Vitest pool and run ID.
Whole-ledger metrics fixtures also use the worker PID as their pool identifier.
This keeps rows written by other test files in the same run out of exact
ledger-count assertions while preserving the production tier and tenant guards.
Adjacent or consecutive invocations reuse pool numbers. Retain the run ID in
test subprocess environments so they use the same isolated run partition.
When a broad test disagrees with a clean single-suite run, inspect the recorded
fixture provenance before attributing the failure to product code.

Before entering an exact-path resource scope, initialize any test-owned sandbox ancestor directories in fixture setup. A narrow capability may create its admitted leaf directories, never missing ancestors outside its grant. Verify a fresh sandbox as well as a warmed one; `scripts/pipeline/pipeline_promote.resource-boundary.test.ts` covers journal setup without weakening the runtime guard.

Production source inventories must exclude runtime storage roots before traversing
them. The single-instance scan skips legacy root-level `work/` metrics, whose I/O is
redirected into a per-test fixture; it still scans nested code directories named
`work`. Do not suppress filesystem denials or missing-source errors to hide a scan
failure. Gate: `scripts/check/check_core_single_instance.test.ts`, including the real
production inventory and exact manifest-only import exception.

When a store module also exports pure admission/security checks, partially mock the module
with typed `importOriginal` and replace only the I/O reader. A full-module mock can hide
new validator exports and fail otherwise unrelated consumer suites. After adding an export,
search every `vi.mock` of that module and run its consumer suites as well as the new tests.
For the Dot action ledger, keep `assertDotActionJudgmentBinding` real in
`continuous-work-owner-state.test.ts` and `mission-admission.test.ts`; these suites are the
regression gate for owner and mission admission compatibility. Never stub the validator
to an unconditional success to repair a missing-export failure.

An async mock factory must not await a module that transitively imports the module currently waiting for that factory. A new top-level validator import can create this cycle before any test or test timeout starts. Import the validator inside the schema-only test after the existing secure-I/O/authority bootstrap has completed; retain the raw-schema oracle. Verify the changed test alone before its consumer suite. Regression: `libs/core/dot/dot-charter.test.ts` exercises the raw AJV schema without changing the existing tenant mock.

Root-bound modules and partial mock factories must load after the fixture sets `KYBERION_ROOT` and resets modules. A hoisted factory can cache the checkout root even across `vi.resetModules`; register it with `vi.doMock` during fixture setup, then import the route and catalog readers. Assert the resolver matches the owned fixture before seeding members or tenants. Remove those mocks before restoring the environment and loading the bootstrap reader used to delete only the owned scratch tree. Regression: Concierge `hearing/route.happy.test.ts` and its shared hearing harness run with `CI=true KYBERION_TEST_LEAK_STRICT=1`; keep production path guards intact.

Broad preflight failures must retain every failing case heading and its immediate error before the bounded output tail. Tail-only diagnostics can discard earlier failures after a long related-test run. Keep test selection, failure status and deadlines unchanged; reproduce the named cases and finish data-reader selections before publishing a repair batch. Gate: scripts/pr/pr_preflight.test.ts covers an early ANSI-colored failure displaced by a later stack.

Affected-test preflight must inherit the canonical core profile (TEST_SUITES.core), including no file parallelism: run core code and exact core readers first, then the remaining code and readers. Preserve the original CI selectors and exclude only the core-owned paths already covered; the real-inventory contract in tests/preflight-core-profile-boundary.test.ts proves the union and disjointness against Vitest include/exclude rules. Shared temporary ancestors can change while another file creates its fixture; do not relax snapshot identity/timestamp checks or silently retry integrity failures to accommodate a mixed parallel run. Keep strict mode and each invocation budget unchanged. Attempt every selected group even after failure and report all failures together. Native EPERM outside the governed guard remains a separate diagnostic question; a downstream policy-corrupt refusal is not evidence that the policy contents are invalid.

The readiness subprocess also writes its per-gate results to stdout. On failure, preserve captured string or Buffer stdout before rethrowing the original execution error; stderr-only exception messages can hide every failing gate. Never print the success marker after such a failure. Gate: scripts/publish/publish_pull_request.test.ts covers complete early-gate evidence, unchanged exception identity and empty-output failures.

Core code uses the same six deterministic shards as the PR and main CI matrices, executed sequentially with the serial core profile. The workflow parity assertion in the inventory gate rejects shard-count drift. Preserve the existing per-invocation budget; do not squeeze an unsharded core run into it by omitting tests or increasing the deadline.

**Repository security scans under coverage.** A green PR shard does not prove the
unsharded main core run passes with V8 coverage. When a repository-wide AST contract
times out, compare the exact failing command (`pnpm test -- --suite core --coverage`)
with PR and smoke commands before changing a timeout. Keep the source roots,
exclusions, reviewed allowlist, stale-entry check and decoded import forms intact.
Build the raw-import inventory once per fresh scan and derive both violations and
allowlist freshness from it; do not reread/reparse every file for each assertion or
cache verdicts across runs. Partition independent source roots into named tests so
each keeps the normal test deadline. Parse the actual filename for JSX/TSX, omit
unused parent pointers and stop walking once a match is found. A plain-text `fs`
prefilter misses escaped specifiers. Gate: `security-boundary.contract.test.ts`,
including escaped specifiers, import-equals and JSX text/expression fixtures. Record
coverage-on before/after timings; a single-file coverage run can pass its assertions
yet fail the unchanged global coverage thresholds, so report those outcomes
separately and verify the full core run before claiming main is repaired.
Run the snapshot-based live-state leak guard alone in its checkout: concurrent
operational gates can write real runtime state and contaminate its report. Use
`KYBERION_TEST_LEAK_STRICT=1`; `--coverage.reportOnFailure` preserves the coverage
diagnostic if another test fails without changing thresholds. Storage-boundary
assertions compare against the canonical scoped root, not an unanchored substring
of an absolute path: a worktree may itself live below `active/shared/tmp/`.

**Query performance: bound work before relaxing time budgets.** When a query smoke
test exceeds its cross-platform budget, retain the failing timing evidence and
count expensive operations on a deterministic tied-score fixture. Ranking
comparators must not reload scoped settings or recompute the same hint's metadata
on every comparison. Keep reuse local to one query, keyed by hint identity; load
weights lazily only when a lexical tie requires metadata. Pin call counts, zero-score
ties, per-query scope/settings refresh, and document aggregation in tests, alongside
the unchanged latency budget. `libs/core/knowledge/knowledge-index.test.ts` enforces
this contract; a faster Linux run alone is not evidence that macOS CI passed.

**Rules** (details in [WRITING_TESTS](../../../docs/developer/WRITING_TESTS.md)):

- Tests never write live `active/` state. CI runs the leak guard in strict mode
  (`KYBERION_TEST_LEAK_STRICT=1`, forwarded to the Vitest child by `pnpm test`). Any created or
  grown file outside the sandbox roots fails the job.
- Apply the existing Vitest live-path redirect to both the master audit stream and
  tenant mirrors. A mirror must retain its fixed `confidential/<tenant>` partition;
  a custom owned root must still work unchanged. `audit-chain-tenant.test.ts`
  checks redirected writes, absence at the canonical mirror, and verification.
  Root-isolated tests that temporarily disable Vitest redirection must also isolate
  the process-global audit singleton: save its property descriptor, remove it before
  importing the fixture stack, and restore it after work settles. Module resets
  alone do not reset `Symbol.for('@kyberion/audit-chain')`.
  Audit-only suites with mocked I/O must refresh both that singleton and the cached
  audit module when selecting a new fixture root. For guards caching a lazy import,
  restore the same hoisted mock sink after an import-failure case; replacing its
  identity makes later assertions observe a different sink. Preserve failure and
  reentrancy assertions, and run seeds 222, 7 and 20261008 under parallel load.
- Copy regenerable policy/schema fixture files with guarded `safeCopyFileSync`,
  rather than durable `safeWriteFile` for every copied file. Thousands of file and
  parent-directory fsyncs can exhaust setup budgets under parallel load. Retain
  secure path checks, real policy/schema contents and bounded hooks; do not change
  production durability or raise timeouts to hide fixture preparation costs.
- Tests of provider auto-selection must explicitly scope inherited backend/profile
  environment variables and restore them afterward. Partial boundary mocks must
  retain real grant issuers and compile real schemas; a new fallback validation
  requirement is not a reason to replace validation with an always-valid stub.
- Policy-overlay fixtures must assert the resolved policy switch before testing
  permission decisions. A facade rename requires updating both the mocked module
  and the method; an unused virtual mock can otherwise leave the default policy
  active. `custody-provider-attestation-governance.test.ts` checks SoD is enabled
  before its system self-approval and person-consent cases; the core suite runs it on
  every PR, and `registration-tests` runs the tenant observability store registration contract.
- When merging a new public export across a module move, retain the public name
  only with its types and runtime targets pointing at the canonical built module.
  A subpath-count baseline does not prove those files exist. Run the workspace
  build contract (`registration-tests`) and the full runtime import contract;
  never recreate a deleted implementation just to satisfy an old alias path.
  After moving or removing package sources, run the canonical clean `pnpm build`
  before checking built ownership: incremental package builds can leave the old
  `.js`, `.d.ts` and source maps behind. Keep the workspace contract's negative
  assertions for retired outputs as well as its checks of the new targets.
  Audit workflow inline probes too: use the published package subpath and current
  API rather than a retired direct dist path. The workspace build contract pins
  the Cross-OS stance probe so source moves cannot silently strand that lane.
  Keep moved tests in the CI dispatcher's selection too: core/unit suites include
  shared libraries. Verify the actual Vitest file filters after a package move;
  the root Vitest include list alone does not establish sharded CI coverage.
- Shared seam mechanisms must remain real in boundary tests. Use a partial mock
  with `createSeamCatalog()` to isolate registration state, rather than copying
  the seam API into a hand-written mock that omits new lifecycle helpers or
  bypasses duplicate/removal semantics. The actuators suite runs the
  voice/network external-governance consumers on every PR to enforce this compatibility.
- Tests that need a host binary (sqlite3 with FTS5, a CJK font, poppler, LibreOffice) skip when it is
  absent. Gate them with the owning module's probe (`probeHistorySearchBackend()`,
  `pickCjkFontSource()`, `detectRasterCapabilities()`), and make sure the CI workflows install the
  binary so coverage is kept.
- Browser / GUI launches on hosted runners are cold-start host work. Keep an explicit bounded
  startup, but size the bound for a contended runner rather than a fast local launch: a 20s
  `chromium.launch` bound timed out on `main` and on an unrelated PR within a day (triage
  signature `b680800d272d`, 2026-10). Keep the launch timeout inside the scenario's own abort
  window so the smoke's cancellation path still runs.
- Do not re-import the secure-io / tier-guard / authority stack in every test with
  `vi.resetModules()`. Set `KYBERION_ROOT` and the role env first, import once per file in
  `beforeAll`, and reset per-test state through the module's own hooks
  (`resetRoleAssumptionPolicyCache()`, rewriting the fixture file). Each re-import repeats all
  module-level initialisation of that stack, and the pattern has crashed macOS Vitest workers
  with SIGSEGV (`stimuli-journal-rotation-role.test.ts`, 2026-10). Keep `vi.resetModules()` for
  the tests that need a fresh instance, for example after `vi.doMock`. Import a heavy stack in
  `beforeAll` with an explicit hook timeout (e.g. `60_000`) so its one-time load is not charged
  to the first test's 10s budget ([WRITING_TESTS](../../../docs/developer/WRITING_TESTS.md#fixture-roots)
  lists the accepted exceptions).
- Tests of default protected-store paths must bind both the selected root and
  primary-checkout root to an owned scratch fixture before the first authority
  import or write. Seed real policy/schema inputs, set root environment first,
  then import once and assert both roots before calling the default API. Never
  clean up a tenant parent in the real primary checkout. The enforcing regression
  includes `governance/delegated-execution.production-path.integration.test.ts`,
  `pipeline/pipeline-run-journal.tenant-store.test.ts` and
  `governance/autonomy-action-state.production-role.test.ts` in the core suite (every PR);
  they retain actual store roles and default path selection. Restore only the
  per-test environment keys between cases; a blanket environment reset can drop
  the suite's fixture root before a later lazy import. Shuffle the affected suites
  with seeds 222, 7 and 20261008 when repairing root isolation.
  Seed only installation prerequisites: `runtime-readiness.ts` requires
  `active/shared/runtime`. Leave each store's domain/tier/tenant directories
  absent so its bounded facade must create them; precreating those directories
  would hide a first-use capability failure.
- Strict snapshot fixtures must bind each process's trusted root to their owned
  fixture, including resumed children, and assert selected/primary root agreement.
  Snapshot checks include ancestor namespace metadata up to that root: unrelated
  creation or removal under shared scratch can correctly reject an otherwise
  stable leaf. Keep the ancestor checks and real policy/schema inputs; isolate
  the trusted namespace rather than retrying a rejected snapshot or mocking the
  guard. `dot-event-continuation.test.ts` retains the 2001-event durable resume
  and duplicate-effect checks under this boundary.
- Content-leak oracles must scan every public output floor of their owned fixture,
  including its scratch and mission files, rather than another suite's checkout
  under shared scratch. Keep canonical directory errors visible; do not swallow
  them or prune owned outputs to make the oracle pass. The CD-09 worker fixture
  binds selected/primary/shared/mission paths to one real-policy root before its
  first import. Reproduce it alongside CLI P06/P07 scratch creation/removal, then
  run the standard three shuffle seeds; `registration-tests` enforces the oracle.
- A test must not depend on load or order. Run a suspect file with
  `--sequence.shuffle --sequence.seed=<n>` (at least 222, 7 and 20261008) and under parallel load
  before calling it fixed. Five defect classes caused the 2026-10 load and order failures:
  - **A real child process for code the test could call in process.** A spawned
    `node --import ts-loader.mjs scripts/x.ts` or `dist/...` CLI spends seconds on start-up
    (transpiling, loading the core stack, re-reading the 290KB `libs/core/package.json` for every
    module) and almost nothing on the behaviour under test. Call the script's exported
    `main(argv, print)` / render function after a `beforeAll` import instead. Keep a child only when
    the CLI process itself is the subject (an end-to-end suite). Then pass
    `KYBERION_REASONING_BACKEND=stub` so the child does not probe the host's provider CLIs, and pass
    an explicit `timeoutMs` sized from a measurement under load, with the measurement in a comment.
  - **Hidden real work behind a mocked edge.** `recordMissionContextTask` spawned
    `mission_controller record-task` per dispatch, and the first dispatch installed the real
    reasoning and STT backends, probing every `python3.x` and `claude auth status`. Both happened
    although the transport was mocked. Mock them at the module seam.
  - **Abandoned async work after a timeout.** Vitest does not cancel a timed-out test. Its dispatch
    keeps calling mocks and writing the fixture while the next test runs. A module-registry reset
    racing such an in-flight import evaluated a module twice against one seam port
    (`SeamError: Provider mission-worker-core is already registered`). Track the promises a test
    starts and `await Promise.allSettled(...)` them in `afterEach` (with an explicit hook timeout)
    before cleanup. A module-level seam registration must be safe to re-evaluate
    (part-core registers with an unexported `replaceKey`; a supersede logs a warning).
    The same race re-created catalog seams (`Seam task-intent-builder is already registered in
the catalog`, 2026-10). Every `createSeam({ catalog: coreSeamCatalog })` declares
    `owner: '<its own repo-relative path>'`. Under Vitest only, the catalog lets a second
    definition with the same owner and multiplicity replace the stale entry (with a warning) and
    still rejects any other duplicate. Outside Vitest every re-registration still throws
    `SEAM_DUPLICATE_PROVIDER`: there it means a real double load, and the owner is a plain string
    any module can copy. `libs/core/seam-reevaluation.test.ts` re-evaluates defining modules and
    fails on a catalog seam (in `libs/`, `presence/`, `satellites/` or `scripts/`) without its own
    path as owner.
  - **A per-pool store shared by consecutive files.** The test approval store
    (`active/shared/runtime/vitest-approvals/run-<id>/pool-<n>/`) outlives a test file.
    `operations-halt.enforcement.test.ts` left a `Merge PR 7` notice in
    `autonomy/actions.jsonl`, and `approval-decision-routing.test.ts` failed whenever it ran next
    in the same pool (2026-10). A writer clears its channels in `afterEach`; a reader asserts only
    on what it appended. The `tests/vitest-approval-store-guard.ts` setup file clears the pool
    store at its top level (evaluated per file before the file is imported, so records a file
    seeds at import time survive) and again after the file's own hooks (`sequence.hooks:
'stack'`), so the leftovers of one file never reach the next. It fails a file that left
    records behind under `KYBERION_TEST_LEAK_STRICT=1`, unless the file is on the shrink-only
    `tests/fixtures/approval-store-leftover-baseline.json` (34 files over the full root suite;
    a policy test caps the count and requires every entry to exist, and the guard notes a listed
    file that left nothing). `<id>` is a per-run nonce (`KYBERION_VITEST_RUN_ID`) that
    `vitest.config.mts` sets before the workers fork, so two Vitest runs in one checkout never
    wipe each other's pool; without a pool id the guard does nothing. Reproduce such a pair by
    running the writer and then the reader with `--maxWorkers=1` (both get pool 1). To see a
    reader's dependence, use a config without the guard in `setupFiles`.
  - **A per-test mock that reaches a cached catalog.** `safeExistsSync.mockReturnValue(false)`,
    meant for one artifact, also answered the media-backend registry's directory check. The test
    passed only when an earlier test had already cached the registry. Route governed catalog paths
    (`knowledge/product/`) to the real implementation inside the mock.
  - **A liveness threshold on a fixed wall-clock window.** `expect(ops).toBeGreaterThan(N)` where
    `ops` is counted inside a fixed `ms` window is load-sensitive: a shared CI shard can run the
    op ~10× slower and still be correct (`secure-io.symlink-canonical.test.ts` fell to 29/50,
    2026-10). Make the exercise helper repeat the window until the floor is met, capped by a
    bounded deadline (`minOps`/`ms * 4` in `hammer`), so a genuinely dead op still fails while a
    merely slow runner passes. Keep the semantic assertions (`refused`, `torn`, `otherErrors`)
    strict — only the liveness floor tolerates load.

**Procedure when the leak guard reports a file** (`active/shared/tmp/vitest-active-leaks.json`):

1. **Written through `pathResolver.shared()` / `rootResolve()`:** add the sub-path to
   `VITEST_LIVE_SUBTREES` (`libs/core/path-resolver.ts`) and assert the mapping in
   `path-resolver.test.ts`. A live store outside `active/` (e.g. the `work/metrics/`
   execution-metrics / resource-usage ledgers) goes in `VITEST_LIVE_REPO_SUBTREES` instead, and
   its root in the leak guard's `LIVE_STATE_ROOTS`.
2. **Hand-built path:** route it through `pathResolver` or `vitestLivePath`.
3. **Lock or one-off file:** fix it at the test. Release the lock, or use `sharedTmp`.
4. **"Created" on CI but not locally:** a fresh checkout shows files a dev tree hides, because a
   rewrite that does not grow a file is not reported. Reproduce by deleting the file and re-running
   the suspect suite.
5. **Reported only on CI, even from a fresh tree:** CI runs with a different identity. Reproduce
   with the CI environment, not your shell's:
   `KYBERION_BASE_ROLE=worker MISSION_ROLE=mission_controller KYBERION_TEST_LEAK_STRICT=1 pnpm test -- --suite core`.
   Persona-dependent code paths (stores that only persist for some roles, default-tenant bootstrap)
   diverge between the two. Platform-only code paths (for example the macOS Apple FM bridge compiling
   into `active/shared/runtime/apple-intelligence/`) leak only on that OS's runner; read the
   leak report of every matrix leg, not just Linux.
6. **A suite must write a live registry** (tenant index, trust ledger, design index): snapshot it in
   `beforeAll` and restore it in `afterAll` through one fixture helper, so a failing test cannot
   leave the registry changed for the next suite.
7. **A file grew during a run an agent session started:** the session's hooks write to live state
   while the run is in progress, for example after the agent starts a background run and ends its
   turn. You do not need to run from another cwd. The guard attributes three kinds of hook rows
   when every appended row in a file is one of them (`libs/core/provider/session-hook-provenance.ts`):
   - audit rows with `metadata.session_hook` and the hook's `agentId` and `action`;
   - the same rows in the tenant audit mirror;
   - the Stop hook's `claude-code-cli` usage row in `work/metrics/execution-metrics.jsonl`, with a
     top-level `session_hook` whose event is `Stop`.

   It also drops locks under `active/shared/runtime/locks/` that are gone when the report is written.
   Attributed files are listed under `session_hook_appends`.

   For a file the guard still reports, read `grown_unattributed`, which gives the first
   unattributed line's number and row kind. Known hook writes that stay reported are:
   - tier-guard denial rows from a PreToolUse evaluation (`agentId: tier-guard`);
   - hook rows without a session id;
   - co-session presence, events, leases and receipts;
   - prompt-time memory recall receipts (a `host_session` row in the knowledge delivery log, the
     usage aggregate rewrite and the session ledger under `feedback-loop/session-ledger/`, or under
     `feedback-loop/tenants/<tenant>/` for a tenant-bound session);
   - regions above 8 MiB;
   - files replaced during the run (inode changed).

   Any other row is a real leak, so fix it at the writer. A hook runtime built before the stamp
   existed also writes unstamped rows: rebuild the checkout the plugin's hooks run from. Created
   files are always reported. A created audit or audit-mirror file that holds only stamped rows is
   named in `created_session_hook_only`. That is likely a UTC rollover, or the first audit file of a
   fresh checkout, so rerun the tests. Never exempt a directory, and never add a switch that turns
   the guard off.

8. **A test clears the run markers and calls a hook/actuator function in-process:** clearing
   `ALL_TEST_RUN_MARKER_ENV_KEYS` (or deleting `VITEST`) to simulate a real child process also
   switches off the live-state redirect for every writer reachable inside the called function —
   not just the mocked ones. Such a test must mock every live-state writer at its module seam,
   and every writer added _after_ the test was written breaks the suite silently until the next
   strict run (the `session-length-nudge` recorders added to `recordPostToolUse` /
   `buildUserPromptSubmitContext` leaked `runtime/session-length/*.json` through
   `claude-code-hook.test.ts` and `claude-code-hook-provenance.test.ts`, 2026-11). When a test
   claims "every store is mocked", treat a newly reported live file as a new seam to mock, not
   as a path to redirect.

**Procedure when a test times out only under load or in a shuffled order:**

1. Reproduce: run the file alone, then with `--sequence.shuffle --sequence.seed=<n>`, then under
   synthetic load (busy-looping `node -e 'for(;;){}'` processes, 3x the core count, while the file
   runs).
2. Measure where the time goes before changing anything. Profile the Vitest worker with
   `--execArgv=--cpu-prof --execArgv=--cpu-prof-dir=<dir>`, and log every `spawnSync` /
   `execFileSync` with its caller (a `--require` preload in `NODE_OPTIONS` that wraps
   `node:child_process` and calls `syncBuiltinESMExports()`). Large `(idle)` time in the worker
   means it is waiting on a child or on transforms.
3. Fix the cause (the classes above). Raise a timeout only for work that is legitimately heavy,
   such as a cold stack import in `beforeAll` or a real CLI end-to-end suite, and record the
   measurement next to it.
4. Force a timeout (`--testTimeout=<small>`) and check that only the timed-out test fails.

Writers and readers of the same file must resolve the path the same way. A reader through
`pathResolver.shared()` and a writer through `path.join(rootDir, …)` diverge under the sandbox:
the test passes against the sandbox while the writer leaks into live state.

**Real-process tests: size the budget from the child count.** A test that spawns
`node --import ./scripts/ts-loader.mjs` children pays a start-up per child. Before 2026-10-09 that
was about 5s of CPU (10s on a loaded 4-vCPU host), mostly re-transpiling every imported
`libs/core` source; with the start-up caches below a warm child that loads the `libs/core` sources
costs about 1.3s of CPU, but the first child after a source change or on a fresh checkout still
pays the cold cost. Size budgets from the cold cost.
`front-desk-recovery.engine.integration.test.ts` runs up to 17 sequential child batches. Its 180s
local budget failed on a busy host while CI (`CI=true`, 600s) stayed green.

- Bound each child with its own timer, using the same value locally and on CI.
- Size each test's timeout from its sequential child batches at the loaded per-batch cost
  (`engineTestBudget(batches)`). Use the same value locally and on CI, not a flat local constant.
- In `afterAll`, stop the children and wait for `'exit'`, not `'close'`, because a grandchild can
  hold the pipes. Bound the wait with a grace period, then send SIGKILL to any survivor. Remove the
  fixture roots in a `finally` block, and give the hook an explicit timeout.

**Child start-up cost: where it goes and what keeps it down** (MSN-OPS-ROUND5-20261009). Each
mechanism has an off switch and a test that compares its output with the switch off.

| Cost (cold child)                                                                                                                                                                                                           | Mechanism                                                                                                                                                                                                                                                                                                                                                          | Off switch                              | Test                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ts.transpileModule` for every TypeScript module, in every process                                                                                                                                                          | Transpile cache in `node_modules/.cache/kyberion-ts-loader/` (`scripts/ts-loader-cache.mjs`), outside every agent-writable tree: key = SHA-256 of the cache module's own text (it holds the options), TypeScript version, absolute path and source; 0700 dirs, 0600 entries, owner/mode checked on read; temp file + rename; TypeScript is required only on a miss | `KYBERION_TS_LOADER_CACHE=0`            | `scripts/ts-loader-cache.test.ts` (invalidation, poisoning, concurrency), `libs/core/tier-guard-ts-loader-cache.test.ts` |
| Node's default resolver runs `getPackageScopeConfig` for each `.ts` URL (type stripping is on by default in Node 24), and that call re-parses the whole `exports` string of the nearest package.json: 290KB for `libs/core` | `scripts/ts-loader.mjs` answers workspace TypeScript resolutions itself (`resolveTsSourceDirectly`, realpath URL)                                                                                                                                                                                                                                                  | `KYBERION_TS_LOADER_FAST_RESOLVE=0`     | `scripts/ts-loader-resolve.test.ts` (differential)                                                                       |
| The same re-parse for each `libs/core/dist/*.js` module                                                                                                                                                                     | The core build writes `libs/core/dist/package.json` (`type` + `#imports` only) and one-line shims re-exporting the real `.mjs` modules (`scripts/write_core_dist_scope.mjs --run`; `--check` drift runs in the packaging-contract gate). External consumers still resolve `@agent/core/*` through the full exports map                                             | `KYBERION_CORE_DIST_SCOPE=0` (build)    | `scripts/write_core_dist_scope.test.ts` (differential)                                                                   |
| `local-stt-discovery` probed every `python3.x` once per bridge installer                                                                                                                                                    | Memo + private host cache `node_modules/.cache/kyberion-stt-discovery/candidates.json`, both for 10 minutes, keyed on platform, PATH, registry content and the managed runtimes' bin lstat and site-packages mtimes; managed installers reset it; a hit rebuilds candidates from the registry and accepts only binaries the probe could have found                 | `KYBERION_STT_DISCOVERY_CACHE_TTL_MS=0` | `libs/core/voice/local-stt-discovery.cache.test.ts`, `scripts/voice/voice_setup.discovery-cache.test.ts`                 |

Rules:

- **A `#imports` entry needs a `./<file>.mjs` target in `libs/core/package.json`.** The dist scope
  shims only that shape, and the build fails with `CORE_DIST_SCOPE_UNSUPPORTED_IMPORT` for any
  other. A nested `dist/package.json` without `imports` breaks `#imports` in dist modules
  (`ERR_PACKAGE_IMPORT_NOT_DEFINED`); that was the failure of the first attempt.
- **A cache whose content decides what runs never lives in an agent-writable tree** (reviews
  H1/H2, MSN-OPS-ROUND5). Two such caches exist: the ts-loader transpile cache (entries run as
  code) and the local STT discovery result (its binary paths are what the speech-to-text bridge
  executes). In `active/shared/cache/` (security-policy `default_allow`) a data-only persona such
  as `finance_controller` could plant an entry through secure-io that the next run executed. Both
  use `libs/core/private-host-cache.mjs`:
  - location `node_modules/.cache/<name>/`, which secure-io denies to every persona and authority
    role (`tier-guard-ts-loader-cache.test.ts`; the operator-equivalent SUDO authority is the only
    exception); an override is honoured only outside the checkout or under its `node_modules/`,
    decided on the realpath of its deepest existing ancestor (a pnpm workspace link such as
    `node_modules/@actuator/x -> libs/actuators/x` cannot escape);
  - the cache root must be owned by the running uid with no group/other write bit; directories
    0700, files 0600; files are opened without following symlinks, `fstat`ed, and deleted unless
    they have the reader's uid and no group/other write bit;
  - off on Windows unless `KYBERION_WINDOWS_PRIVATE_CACHE=1`: there is no uid or POSIX mode to
    check, so the checks would fail open;
  - no MAC: a process that can write the cache as this uid can also read any per-user key and
    edit the checkout's code directly.

  Defence in depth for the STT cache: it stores only (backend, source, binary, version); a hit
  rebuilds each candidate from the governed registry and accepts a binary only where the probe
  could have found it (the tool's own managed python, or a PATH directory outside `active/`,
  `knowledge/`, `customer/`, `vault/`). **Trust-model exception:** these are the only runtime
  stores outside `active/`, outside secure-io and outside the retention catalog; the transpile
  cache prunes entries written more than 30 days ago (at most daily), the STT cache is one file.
  **Symlink write-through is closed in secure-io (V4, #1019).** Before it, secure-io checked a
  path as written while the OS followed symlinks, so a persona could link `active/shared/tmp/x`
  to `node_modules/.cache/<cache>` and write through the link (same uid, 0644, so the owner/mode
  checks did not catch it). secure-io now refuses to create such a link and refuses writes
  through one; re-verified for both caches as `finance_controller` and `worker`.

- **The cache key covers the loader itself.** It hashes `scripts/ts-loader-cache.mjs`, where the
  compiler options live, so editing the options invalidates every entry with no version to bump.
- **Cached code never carries a code extension.** Transpile-cache entries end in `.transpiled`.
  Repository scanners (the foundation-io, process-boundary and runtime-child-process boundary
  tests, lint and governance gates) select files by extension and not all of them skip `active/`;
  `.js` entries made every cached `libs/core` module a second, unregistered importer.
- **Prune runtime floors before source traversal.** Source boundary tests enumerate code roots and exclude `active/`, `knowledge/`, `customer/`, `vault/`, generated output, dependencies and hidden directories before recursively walking. Filtering after a full checkout walk still reads tenant runtime trees and makes a small source check depend on retained data size. The process-boundary governance test enforces this source-only traversal.
- **Never cache data.** The transpile cache skips `active/`, `knowledge/`, `customer/` and `vault/`
  sources (compared case-insensitively on darwin and win32).
- **Keep caches fresh across installs.** Managed-tool installers (`voice setup --apply`,
  `tool-runtime setup --apply`, `env:bootstrap --apply`) call
  `resetLocalSttDiscoveryCache({ disk: true })` when they finish. A new installer that can add a
  local STT backend does the same.
- **Run build helpers by `import.meta.main`, not by comparing `process.argv[1]`** with the
  module's own path: under a symlinked checkout they differ and the dist-scope write was silently
  skipped (review M2). The build passes `--run` explicitly. `import.meta.main` needs Node 24.2
  while `engines` admits 24.0, so a direct run without it exits 1 with a diagnostic (review L2).
- **Tests point caches at a sandbox.** Unit tests pass `KYBERION_TS_LOADER_CACHE_DIR` (a private
  os tmp directory) and `projectRoot`. Child processes that tests spawn share the checkout's
  transpile cache in `node_modules/.cache/`, outside the leak guard's live-state roots. The STT
  disk cache is off under Vitest unless the TTL is set; its tests set
  `KYBERION_STT_DISCOVERY_CACHE_DIR` to a private os tmp directory.
- **Fast resolve stands aside when Node preserves symlinks** (`--preserve-symlinks[-main]` in argv
  or `NODE_OPTIONS`, or `NODE_PRESERVE_SYMLINKS=1`): it returns realpaths.

Procedure when a child is slow: profile it (`node --cpu-prof --import ./scripts/ts-loader.mjs …`)
and sum self time per function. Large `get` (`package_json_reader`) plus garbage-collector time
means a large package.json is being re-parsed: look for a new resolution path that bypasses the
mechanisms above. Measure each change separately in alternating runs and compare CPU (user + sys),
as in §1. Reference numbers (4 vCPU, load average 8–10, median CPU of 5–7 alternating runs, before → after):
`scripts/bindings.ts --help` (libs/core from sources) 13.8s → 1.3s; `scripts/org.ts --help` (dist)
2.4s → 0.4s.

## §6 Tenant scope and governed facades

**Learning source, destination, and storage are distinct.** Preserve the observed source
scope; a conservative confidential promotion destination never authorizes reading personal
source content. Exact-scope distill lookups use the full canonical envelope and have no global
fallback. Owner-only personal queues, distill records, and feedback use the protected
active/personal/owners/<owner-hash>/ namespace and require an explicit owner; shared
candidate lists never enumerate those owner queues. Do not invent a tenant or infer ownership
from an executing agent. Existing ownerless/legacy records are not silently migrated.

Before changing a scoped store, audit every list, ID lookup, mutation, notification, and
publication caller. Server-derived tenant/org/project/tier restrictions and source owner/audience
restrictions must all hold. Reject ambiguous IDs, scope removal, tier drift, copied hash/path
records, and symlinked ancestors before writes. Unsupported scoped non-SOP publication is
fail-closed; the exact-scope SOP approval proof is not a generic grant to publish other kinds.
Keep tests for real store round-trips, wrong-owner reads, unchanged shared files, and actual
publisher refusal, not only mocked route failures. Regression suites: distill-candidate-scope,
memory-promotion-owner-scope, promoted-memory-scope, knowledge-feedback-loop, and the
Chronos/Concierge memory visibility suites.

Legacy unscoped candidates retain their existing storage compatibility; this does not authorize a scoped personal source without an explicit owner. Owner learning state is declared review-required only, without a retention duration or automatic cleanup. Personal wrong/stale feedback keeps its owner-private receipt but does not enter the shared verification ledger, whose schema cannot preserve owner scope.

**Rules:**

- **Registry paths are not tenants — but are not shared either.** The tenant classifier
  (`checkTenantScope` in `libs/core/tier-guard.ts`) reads the first segment under a protected prefix
  as a tenant slug, so a registry or index file there (for example
  `knowledge/confidential/tenants/index.json`) is denied to tenant-bound contexts. Do **not** fix
  that by adding the file to `security-policy.json` `tenant_scope.shared_prefixes`: shared prefixes
  bypass tenant scope for reads **and writes**, which would let any tenant read every slug and
  rewrite other tenants' entries (deny-unless-brokered). Read such a file through a governed
  system-scope reader (the pattern of `check_tenant_registry_consistency`'s read grant), and write it
  only through a governed store-writer.
- **Document duplicate evidence belongs to the selected tenant.** The explicit ingest ceremony
  reads committed asset hashes from that tenant's information-asset ledger. Never use the
  standalone actuator's shared hash registry to decide whether a tenant import may land, and
  never add a second hash-registration write after the card/ledger commit. A legacy global
  registry is neither migration authority nor proof that the selected destination has the file;
  leave it untouched. Preserve historical-hash and source-version/reparse semantics. Verify with
  `scripts/ingest.dedup-ordering.test.ts`: identical bytes into two tenants, independent updates,
  read-only previews, foreign legacy rows, a failed ledger append, and a retry after a committed
  ledger entry with no registry record. This does not claim concurrent commit atomicity.
- **Facades carry their own binding.** A governed facade binds the tenant and organization it was
  given (`--tenant-slug`, `--organization-id`) via
  `withExecutionContext(role, fn, undefined, tenantSlug, organizationId)`. An operator must never
  need `KYBERION_TENANT` for one subcommand of a facade but not for another.
- **Validate under the caller's authority.** Registry reads that validate a caller's input
  (tenant registered, active) run under the caller's authority before entering a narrow
  internal-role fence such as `withExecutionContext('infrastructure_sentinel', …)`. Run inside the
  fence, they fail with `ROLE_VIOLATION` on `knowledge/personal/tenants/`. Validate on creation and
  whenever an update changes the tenant; a plain re-sync of an existing item does not re-validate,
  so suspending a tenant does not strand its imported items.
- **Tier data outside `knowledge/` keeps the knowledge tier's read rules.** A runtime ledger that
  holds tenant or personal/confidential rows is partitioned
  `active/shared/runtime/<ledger>/<tier>/<tenant|shared>/`, never appended to a repo-wide file.
  Register its root in `PARTITIONED_RUNTIME_LEDGER_ROOTS` (`libs/core/storage-layout.ts`) and its
  `<root>/{personal,confidential}/` prefixes in `tenant_scope.protected_prefixes`. Tier-guard then
  applies the tenant check **and** the persona decision of `knowledge/<tier>/` to every read
  (`personaTierReadDecision`) — never a second persona table. Aggregate readers skip a denied
  partition with a diagnostic `debug` line instead of failing. Reuse the metrics ledgers'
  `PartitionedMetricsLedger` and the offboarding `METRICS_LEDGERS` table
  (`libs/core/storage/scope-offboarding.ts`: export, approval-gated legacy-row prune, audit) instead of a
  new mechanism.
- **A read gate never weakens a cap.** A cap or limit enforcer reads gated ledgers only through
  `aggregateMetricsForEnforcement` (`libs/core/analysis/metrics.ts`; governed read-only role
  `metrics_cap_reader`, numbers only), never through a row reader, so a persona that may not read
  the rows still has its spend counted. A report or summary built from a gated read passes
  `onWithheld` and shows `metricsWithheldNotice` (one diagnostic warn + a "partial" line in its
  output). Gate: `libs/core/analysis/metrics-enforcement-aggregate.test.ts`.
- **Caps are evaluated where they are read.** A tenant-bound process evaluates spend caps per
  bound tenant — policy (`spend-policy.json` `tenant_overrides`) and ledgers from the same
  tenant — and ignores (debug-logs) a different requested tenant instead of mixing them; it never
  refuses one, because tenant authorization is the scope layer's job (brokered missions, warn
  posture). An unbound process evaluates the requested tenant, else globally. Compare slugs
  trimmed and lower-cased. Any enforcement cache is keyed by tenant/day/mission, bounded, and kept
  current by adding the process's own costed appends. An explicit unknown-cost append must also
  invalidate or mark the affected cached total incomplete; it cannot become a free call through
  a zero/default conversion. A confirmed zero-cost row need not invalidate a complete cache.
  An unattributable costed row invalidates. A budget evaluated over a scope wider
  than what the process could read is `cost_status: 'partial'` with `withheld_partitions`.
- **Token measurement is not invoice evidence.** CLI adapters parse only provider transport
  envelopes, keep cached input out of the uncached bucket, and count aggregate usage once.
  Record the source of usage and cost separately. API-equivalent reference amounts never add to
  incremental spend; a CLI binary name does not prove subscription entitlement. Unknown pricing
  remains unknown, and a report displays known subtotal plus missing coverage instead of a
  verified zero. Gates: `cli-usage-metering.test.ts`, `cost-report.test.ts`,
  `metrics-enforcement-aggregate.test.ts`, and `spend-guard.test.ts` under `libs/core/`.
- **Never rewrite a hot ledger from a stale plan.** A prune of an append-only ledger (tenant
  offboarding) recomputes, exports and rewrites under the same lock its appenders take
  (`metricsLedgerLockId` + `withLockSync`); a plan computed earlier only sizes the dry run.
- **Evidence stays in the tenant's scope.** A per-tenant command (activation probe, readiness
  report) that runs a repository-wide check keeps only the lines about its own tenant in the
  evidence it writes, and points at the repository-wide command for the rest.
- **A protected tier root is not enumerable — probe the bound partition.** When a path lands
  under `tenant_scope.protected_prefixes` (`active/missions/<tier>/`,
  `active/archive/missions/<tier>/`), a tenant-bound process can no longer `safeReaddir` the
  tier root: `existsSync` reads "missing", `lstat`/`readdir` throw `scope_invalid_prefix`, and
  any enumerator that lists the root silently sees nothing — or crashes the sweep that calls
  it. Every enumerator of a mission tier root must route through
  `missionTierScanDirs` (`libs/core/governance/owner-scope.ts`), which returns `<root>/<bound>` for a
  bound identity on protected tiers and the whole root otherwise — never a hand-rolled
  try-readdir/probe-bound fallback per site. Flat (untenanted-dir) entries are unreachable by
  enumeration under a bound identity by design; they stay resolvable by id and through
  recorded ids (`project.active_missions` → `loadState`). Verify by binding a tenant via
  `scope.env` or `KYBERION_TENANT` (both flow through `resolveProjectScope` — env alone is
  NOT the only binding) and running the sweep: the chronos daemon's await-state sweep was the
  incident that proved this (2026-10, `boundTenant`/`missionTierScanDirs` consolidate the fix).
  The defect recurred in enumerators that predated the rule — `system:list_missions`,
  `watch_tenant_drift`'s confidential walk, `virtual_office.listMissionDirs` — surfacing as a
  **golden-gate drift on live checkouts** (`baseline-check`/`vital-check` step failing with
  ROLE_VIOLATION only where `active/missions/{confidential,personal}` exists). A second,
  quieter symptom: post-partition layouts (`<tier>/<tenant>/<id>`) made flat enumerations
  report tenant directories as missions. Coverage:
  `libs/core/mission/mission-tier-scan.test.ts`,
  `scripts/watch/watch_tenant_drift.test.ts` (bound-partition probe),
  `libs/actuators/system-actuator/src/system-pipeline-path.test.ts` (bound `list_missions`).
- **Owner-partition IO resolves scope from the env only.** A persisted `pnpm scope use <tenant>`
  (`active/shared/runtime/scope.env`, read by `resolveProjectScope`) binds every process on the
  checkout, including the Concierge server. IO into an owner partition that is not tenant data
  (`tenant-approvals/personal/shared/owners/<hash>/`) must run under `withScopeEnvOnly`.
  Otherwise tier-guard reads `shared` as an invalid tenant segment, and the read fails with
  `tenant.scope_invalid_prefix`. That drops only the persisted file. An env or explicit tenant
  binding still applies, so a tenant-bound process stays fenced. Never clear the tenant with
  `withExecutionContext(…, '')` there, because that also unbinds env-bound processes.
  Incident: 設定 › 自律度 failed for the personal owner on a checkout with a persisted tenant
  (2026-11). Coverage: `libs/core/governance/approval-store-personal-partition.test.ts`.
  A route that shows core failures to a person allowlists what it echoes; any other failure
  can carry an absolute path (`onboarding-authority/route.ts`).
- **Viewer scope projections never drop scope fields; tenant admission goes through
  `admitsTenant`.** A function that copies a server-resolved viewer into another shape
  (`toSurfaceAuthorizationContext`, an event `scopeFilter`, a store query) carries every scope
  field — `tenantSlugs`, `includeUntenanted`, organization, project, tier — or the receiving reader
  silently loses records: the shell's system selection (`tenantSlugs: []` +
  `includeUntenanted`) undercounted company-less missions, agents, cost and deliverables on Home
  while needs-you showed them (2026-11, PR #1407). Row-level tenant admission is one predicate,
  `admitsTenant(context, tenantSlug)` in `libs/core/surface/surface-authorization.ts` (`'all'`
  admits; a company-less record only with `includeUntenanted`; otherwise membership) — never a
  hand-rolled `tenantSlugs.includes(...)` per reader. `includeUntenanted` is server-resolved only
  (never a request parameter) and never widens the named tenants. The personal view's per-company
  fan-out reads through `companyFanoutViews` + `readCompanyFanoutHome`
  (`presence/displays/concierge/src/lib/company-fanout-*.ts`); its short per-viewer cache is
  cleared by every needs-you mutation route via `withCompanyFanoutInvalidation`. Gates:
  `tests/viewer-untenanted-admission-contract.test.ts` (system and single-company admission
  across `readConciergeHome`, `collectHomeDashboard` and needs-you),
  `tests/company-fanout-invalidation-boundary.test.ts`.

**Procedure:**

1. When you see `tenant.scope_violation … tenant '<x>'` and `<x>` is a registry directory, route
   the read through a governed system-scope reader instead of widening the policy. Add a
   `tier-guard-tenant.test.ts` case proving a tenant-bound context still cannot write (or, unless
   brokered, read) the file.
2. When a store moves tenant rows out of a shared file, find every reader first
   (`grep` the loader, e.g. `loadHistory(` / `loadResourceUsageHistory(`) and give each an explicit
   read scope; a reader left on the default silently loses the tenant rows it used to see. Prove the
   gate with the real tier-guard (pattern: `libs/core/analysis/metrics-ledger-persona-gate.test.ts` — one
   persona allowed, one denied, aggregate read skips instead of throwing) and add a
   `scope-offboarding.test.ts` case for the purge.
3. Verify onboarding-flow commands with the real CLI in a throwaway worktree.
   - Create the throwaway company with `pnpm onboarding company … --slug probe-co --tenant-slug probe-co`.
   - Then run `tenant:activation plan|probe` and `work create-item` with `KYBERION_STANCE`,
     `KYBERION_TENANT_SCOPE_REQUIRED=true` and `KYBERION_BASE_ROLE=sovereign`.
   - Remove the throwaway state afterwards: `customer/`, `knowledge/personal/tenants/`,
     `knowledge/confidential/`, `active/organizations/`.

---

## §7 LLM and provider calls

**Windows local-assist configuration freshness.** Key availability caches by enabled state, normalized endpoint, model and platform. Recheck configuration after asynchronous discovery and at the prompt send boundary, including cache hits: `await` can yield even for an already-fulfilled cached promise. A change before send suppresses the pending prompt; already-sent requests are not cancelled. Accept server-root and `/v1` OpenAI base URLs without doubling the API prefix. For native Foundry discovery, resolve model aliases through bounded CLI model info and send its full ID; explicit endpoints retain the configured model. Do not download or load models during probing. For a stopped Foundry server, inspect `foundry server status --output json`, start it explicitly and retry after readiness. Gate: `libs/core/provider/windows-local-assist-bridge.test.ts`.

**Windows native provider discovery.** Use platform facts for executable suffixes and OS path semantics for splitting and joining. Windows PATH variable names and duplicate paths compare without case sensitivity; quoted directories containing spaces remain intact. Exclude project-local `node_modules/.bin` shims before probing. Only return directly spawnable native files; never enable `shell: true` to make a provider shim appear supported. Gate: Windows and POSIX fallback cases in `libs/core/shell/shell-claude-cli-backend.test.ts`.

Document/design review snapshots must reject unknown-tier runtime locations before content I/O or provider dispatch, and retain the more restrictive of canonical path and source classification. Case variants and archived mission paths must not fall back to public. Use the existing source classifiers; `document-review.test.ts` enforces this boundary without a caller public waiver.

**Non-public reasoning scopes declare `training_use`.** A `withReasoningPayloadScope` scope with tier `confidential` or `personal` names its `training_use` explicitly. An omitted posture falls back to `local_only` inside the egress gate, which denies every external backend (claude-cli included), and callers used to report that as a generic backend failure. Choose the posture from what the call sends: `no_training` for tenant working material that may reach a provider the tenant attested (as peer auto-reply drafting does), and an explicit `local_only` for personal material or anything that must stay on this host. Never weaken the gate to make a call pass. Report an egress denial as its own status (`egress_denied`) with the denial's `next:` step (`isReasoningEgressDenial`, `reasoningEgressDenialNext`), not as `backend_unavailable`. Public material may be used for provider training: a `public` scope that declares no posture is `training_eligible` (`effectiveReasoningTrainingUse`, decided 2026-11-05), and the same default applies to explicitly public OCR requests and knowledge contexts. An explicit `local_only` on public material is still honoured. Gates: `ReasoningPayloadScope` makes the field required at the type level, and `tests/reasoning-payload-scope-training-use.test.ts` (registration-tests) statically backstops untyped and dynamic call sites. Its allowlist stays empty.

**Explicit attachment facts.** Under an explicitly processor-scoped charter, the trusted send boundary supplies a non-negative integer `attachment_count`. Text-only leaf calls declare zero; image calls declare the number of outgoing images. Missing facts fail closed rather than implying zero. Generic task/pipeline envelopes must not invent a count before the concrete payload is known. When adding a processor scope, cover missing, negative and fractional counts and preserve task backend/egress restrictions. Gates: `reasoning-egress-scope.test.ts`, `media/image-description-bridge.test.ts` and `visual-review.test.ts`.

**Delegation execution-start reporting (R5).** A keyed `delegateTask` failure whose start
state is unknown counts as started: no retry, no failover, a terminal replay. A backend opts in to
precise reporting by wrapping its `delegateTask` body in `runStartReportingDelegation`
(`libs/core/workforce/delegation-execution-tracker.ts`) — only when EVERY dispatch path reports its start:
a pure completion call, a tool loop that calls `markDelegationExecutionStarted()` before its first
tool, or a CLI spawned through `spawnWithDelegationEnv` (which marks once a child pid exists).
An SDK or adapter that spawns or runs tools elsewhere (claude-agent, copilot-acp, agy native
subagents) stays unwrapped, so its failures keep the conservative at-most-once verdict. Report
measured usage / served model with `reportDelegationResultMetadata`; never zero-fill. Gates:
`reasoning-backend.delegation-guard.test.ts`, `provider-spawn-env.test.ts`,
`anthropic-reasoning-backend.test.ts`, `delegation-idempotency.test.ts`.

**Host bookkeeping inside advisory execution.** A dot wake may stop before the provider call with
`SANDBOX_WRITE_DENIED` on `observability/delegations.jsonl`: the planner's read-only sandbox also
covers the host's delegation trace. Keep the planner sandbox in place. Serialize and validate
records before entering a private synchronous host I/O leaf; permit only the exact trace or
snapshot file and missing parent directories through an intersecting resource ceiling. Preserve
the active role, tenant, network policy and any parent resource ceiling. Provider execution,
cancel callbacks, completion notifications and model-controlled serialization never run inside
the write exception. A tenantless read-only caller remains denied rather than receiving an
invented tenant. Gate: `delegated-task-host-io.test.ts` exercises the real reasoning handle,
started/completed/failed/cancelled records, denied provider/cancel/serialization writes and
parent-capability denial; run it with `delegated-task-observability.test.ts` after changes.
The same boundary applies when quota enforcement stops at
`tenant-rate-limit-state.json.lock`: only the fixed quota state and lock leaf operations may
write. Keep bucket computation, caller input getters and the `withTenantBudget` operation
outside that exception; a read-only caller cannot select another tenant. Gate:
`organization/tenant-rate-limiter.test.ts` checks debit, refusal, stale-lock cleanup, callback
isolation and parent-capability denial with an ordinary organization operator.

**Rules:**

- **Typed provider results are redacted fail-closed.** A `runStructured<T>` exit returns through
  `redactProviderStructuredResult` (directly or via `withRedactedProviderOutput`), which throws on
  an oversized value instead of substituting marker strings that break `T`.
  `redactProviderOutputValue` is for diagnostic sinks (`lastHarnessSubagentInfo`) only, and a raw
  `*Unredacted` inner is called only inside `withRedactedProviderOutput`. Gate:
  `tests/provider-structured-result-redaction-boundary.test.ts` (registration-tests).
- **Check provider egress for the data tier before every send.** Any path that hands mission or
  tenant content to an LLM provider (CLI or API) first calls `checkProviderEgress` (provider, data
  tier, tenant) from `libs/core/provider/provider-egress-gate.ts` for each candidate provider.
  - Identify the provider that actually receives the prompt: for a shell-run profile that is the
    command, not the adapter name. An unknown provider, or an adapter and command naming different
    providers, is denied above `public`.
  - An omitted data tier is treated as `confidential` (fail closed). Callers with public content
    say so explicitly.
  - Skip a denied provider and degrade (next provider, or a no-LLM path). Do not add
    `approved_providers` exceptions to make a call site work.
  - To enable LLM work on confidential/personal material for a tenant, the operator attests the
    provider's plan explicitly with `pnpm onboarding llm attest` (`--training-use none` plus
    `--plan`, `--basis`, `--attested-by`). Because `none` opens confidential egress it needs a
    human approval: `--request-approval` opens a hash-bound request, a human runs
    `pnpm kyberion approvals --approve <id>`, then the same command with `--apply`, `--accept`
    and `--approval-request-id <id>` records it once. `used`/`unknown` never open egress and need only
    `--apply --accept`. `pnpm tenant attest-provider` follows the same rules, store and audit
    action (`tenant.attest_provider`, with actor and approver). Never attest or approve on the
    operator's behalf. `pnpm onboarding llm show --tenant <slug>` and `tenant:activation plan`
    (`llm_availability`) show which providers each tier can use. See
    [onboarding-flow Step 5.1](./onboarding-flow.md).
  - The `--request-approval` output prints the apply command for POSIX shells (sh, bash, zsh)
    with every bound value (plan, basis, attested-by, valid-for-days) quoted, so it applies
    as-is when pasted. A printed follow-up command for a hash-bound approval must never elide
    a bound value (`...`): build it from `providerAttestationApplyArgs` + `shellQuoteArg` in
    `tenant-governance.ts`, and reject values with a backslash or control characters at parse
    time (`assertPrintableCommandValue`).
  - In `libs/core/mission/mission-llm.ts`, `runAdaptiveStructuredLlmProfile`,
    `runStructuredLlmProfile` and `invokeLlm` all take an `egress` option and apply this gate;
    `mission distill` passes the mission tier and tenant.
- **Separation of duties is opt-in and enforced in two places.** By default the requester may
  approve their own request. With `separation_of_duties.enabled: true` in `approval-policy.json`
  (or the customer overlay; global, not per tenant or organization):
  - `decideApprovalRequest` refuses an approval whose decider equals a recorded requester, a
    request without a requester, an empty or placeholder decider (`APPROVAL_PLACEHOLDER_DECIDERS`),
    and a decider the surface took from its caller (`deciderIdentitySource: 'caller_supplied'`).
    Refusals are audited (`separation_of_duties` / `denied`). A surface whose token proves only
    possession (the mission brief page) resolves the decider server-side, and with the setting on
    refuses every approval (rejections still pass): any local process can open the page, so the
    operator approves on Chronos, presence-studio or the terminal TTY challenge instead.
  - The terminal has one operator principal (`libs/core/governance/cli-operator-principal.ts`):
    the local owner member, recorded as `user:<member_id>` both as `requestedBy` when a CLI or
    script opens a request and as `decidedBy` for `pnpm kyberion approvals --approve`; the
    onboarding name goes to `requestedByDisplayName` / `decidedByDisplayName` and is never
    compared. A CLI run inside an agent session (`KYBERION_AGENT_ID`, `KYBERION_NHI_ID`,
    `KYBERION_RUN_ORIGIN=agent`, or a provider harness marker such as `CLAUDECODE`, declared per CLI as `cli.session_markers` in `reasoning-providers/`) opens requests
    as `agent:<…>`, so a human approving it is not a self-approval. The detected principal is always
    kept as `requestedByContext.actorId`; `--requested-by` only adds an identity. With the setting
    on, a terminal with no owner member (`pnpm organization member ensure-owner` provisions it) or an
    approval typed inside an agent session is refused with a diagnostic, never recorded under a
    placeholder, and a terminal approval needs an interactive TTY and a typed one-time code
    (`decidedVia: 'cli_tty_challenge'`; no flag skips it; no TTY points at Chronos or
    presence-studio). With it off, a decision typed in an agent session is recorded as
    `caller_supplied` with `decidedInAgentSession`, so it fails a later re-check.
  - **This is best effort, not a security boundary.** Agent-session markers are environment
    variables an agent can clear, and anything that gives an agent a pseudo-terminal can read and
    type the challenge code: terminal-actuator, but equally `script`, `expect`, `unbuffer` or a shell
    coproc. The challenge times out after 120s (`[POLICY_VIOLATION] challenge timed out`) and
    records nothing. The strong path for a separated approval is an authenticated
    surface (Chronos or presence-studio).
  - Every consumer that turns an approved record into an effect checks it first under a consumer
    id (`assertApprovalUsable` / `approvalUsabilityRefusal`); the registry is
    `libs/core/governance/approval-sod-consumers.contract.test.ts`. A decision recorded while
    the setting was off cannot take effect after it is on, and re-request helpers never hand back
    such a record.
  - A missing `approval-policy.json` (no customer overlay and no product file) means the shipped
    default (off), logged once at debug. A file that is present but unreadable or schema-invalid
    blocks approving decisions and approval use even with the setting off (fail closed,
    diagnostic message); plugin activation degrades to `pending_approval` with a warning, and a
    pending DOT autonomy promotion stays pending until the next sweep.
  - `pnpm kyberion approvals --revoke <id> [--reason …]` revokes an approved record: further uses
    are refused (an effect that already happened is not undone). Allowed for its requester, one of
    its approvers, or the local owner — resolved server-side by `revokeApprovalAsLocalOwner`, never
    asserted by the caller. Audited as `approval_decision` / `revoke` and a `revoked` event. Whatever
    the setting, `evaluateApprovalUsability` refuses a revoked record for every consumer, and
    separation-of-duties refusals name the revoke command. One-shot consumers that take no apply
    claim record consumption with `markApprovalConsumed` (`service_recording_promotion`,
    `organization_decision`), so the approval is used once and a later revoke reports it consumed.
  - `service_recording review` decides through the store (`service-recording-review` channel,
    requested at `capture` or `request-review`); promotion re-checks the approval
    (`service_recording_promotion`).
  - Known limits (string identities, a human typing into an agent session's shell, policy/service
    deciders) are listed in [approval-gate-design](./approval-gate-design.md).
- **Prompts and secrets go on stdin, never argv.** argv is visible in the process table and is capped
  at about 128 KB per argument. Shell-invoked LLM profiles use `prompt_via: "stdin"` (the `claude`
  profile in `distill-policy.json` does), and the system prompt travels on stdin with the prompt.
  The same applies to passwords and tokens for any CLI.
- **Provider CLIs run tool-less from a scratch cwd.** A model that passed the gate for one payload
  must not be able to read other files. Run provider CLIs for one-shot answers with tools disabled
  and a single turn (for `claude`, the flags of the `claude` profile in `distill-policy.json`:
  `--max-turns 1`, `--tools ""`, `--strict-mcp-config`, `--setting-sources=`,
  `--disable-slash-commands`, `--no-session-persistence`), and start them in an
  empty directory on the scratch floor (`active/shared/tmp/system/<domain>/`), not the repository
  root.
  - The dedicated `codex-cli` and `gemini-cli` structured runners in `mission-llm.ts` do the same.
    They request the KD-05 `explorer` projection from the provider descriptors
    (`reasoning-providers/*.json` `permission_profiles`): codex `--sandbox read-only` and gemini
    `--sandbox --approval-mode plan`. They start in `llmShellScratchCwd()`, and the prompt goes on
    stdin (codex `exec … -`; gemini gets a fixed `-p` instruction that the CLI appends to stdin).
    Other callers of `runCodexCliQuery` / `runGeminiCliQuery` keep their own mode.
  - The runners forward only `bin`, `model` and `timeout_ms` from a policy profile. Once a
    permission profile is set, `runCodexCliQuery` / `runGeminiCliQuery` also drop caller
    `extraArgs` that would widen it (sandbox, approval, yolo, `--dangerously-*`, `--add-dir`,
    `-c sandbox*|approval_policy*`). Do not forward a whole profile object as CLI options.
  - **Explicit Codex call permissions must survive the backend boundary.**
    `CodexCliReasoningBackend.prompt` / `delegateTask` project `profile` or
    `capability_profile` through the same provider permission resolver as the query runner.
    `permission_mode: readonly` narrows an implementer to explorer; an explicit explorer
    stays read-only even if edit was requested. Conflicting profile aliases, unknown tiers,
    unsupported full mode and the unsupported planner projection fail before query execution.
    `route_profile` selects reasoning, not authority. Keep calls without explicit constraints
    backward-compatible and keep ambient sandbox restrictions authoritative. Cover this handoff
    with mocked backend tests and query argv tests; read-only is not a tool-less guarantee.
  - **Residual risk:** neither CLI can switch its tools off the way `claude --tools ""` does.
    - Codex `read-only` still lets the model run read-only shell commands. Its sandbox does not
      limit reads to the cwd, and the scratch cwd is inside the checkout, so codex can still find
      the repository's `AGENTS.md`. This is why the descriptor refuses codex for the `planner` tier.
    - Gemini plan mode keeps read-only tools. `--sandbox` confines them to a container or Seatbelt
      profile, so on a host without one the runner fails, and `mission-llm` falls back to the next
      profile.
    - Gemini stdin covers only the process Kyberion spawns. With `--sandbox`, the gemini launcher
      may re-spawn itself inside the sandbox and re-inject the stdin it read into that child's `-p`
      argv. This is not verified here; treat the prompt as possibly visible in the sandbox's
      process table.
    - A gemini build that ignores piped stdin sees only the fixed instruction. The strict schema
      then fails, so the call fails closed and `mission-llm` moves on to the next profile.
    - For tenant-tier payloads, rely on the egress gate and prefer the `claude` profile.

**Procedure:**

1. When you add a call site that sends content to a provider, derive the tier from the content's
   source (mission `state.tier`, `highestTierForPaths` for knowledge paths) and gate it as above.
2. Add a test that fails without the gate: a confidential payload with only a non-attested provider
   must not invoke it, and a public payload still does. Mock `../ops-alert.js` so denials do not
   write to the shared ops-alert sink.
3. For a new provider CLI invocation, assert in a test that argv carries the tool-disabling flags
   and no prompt text, and that the child's cwd is not the repository root.
4. When a CLI prints a follow-up command for a hash-bound approval, test that the printed text,
   split as a POSIX shell would, applies successfully once the request is approved (gate:
   `scripts/onboarding/onboarding_llm.test.ts` and `scripts/tenant.entrypoint.test.ts`).
5. When you add an approval request creator, record the real requester identity in
   `requestedBy` (and `requestedByContext.actorId`), never an empty string: with separation of
   duties on, a request without a requester cannot be approved (gate:
   `libs/core/governance/approval-separation-of-duties.test.ts`). A creator that runs in a CLI or
   script resolves its requester at the CLI entry point (`scripts/lib/cli/cli-approval-requester.ts`,
   `resolveCliApprovalRequester({ explicit, legacy })`) and passes it to the library as a lazily
   resolved `ApprovalRequesterInput` — never from the persona, a component name or
   `resolveOperatorDisplayName()`, and never read from the environment inside `libs/`. Record
   `approvalRequesterActorId(requester)` as `requestedByContext.actorId`, never a copy of
   `requestedBy`. A terminal decision goes through `decideApprovalFromCli` (gates:
   `scripts/approvals_cli_identity.test.ts`, `approval-sod-consumers.contract.test.ts`).
6. When you add code that turns an approved record into an effect, call
   `assertApprovalUsable(record, { consumer })` before the effect. When you add a decision surface
   that takes the decider from its caller instead of a resolved session, pass
   `deciderIdentitySource: 'caller_supplied'`; when it falls back to a placeholder decider id,
   add that id to `APPROVAL_PLACEHOLDER_DECIDERS` (gates: approval-separation-of-duties.test.ts,
   `approval-actuator-sod.test.ts`). A consumer that only runs the check while separation of
   duties is on must still run it on a record it can load, so a revoked approval is refused
   (gate: `approval-revocation.test.ts`, contract test).
7. A consumer must not skip its usability check while separation of duties is off: a revoked
   approval is refused whatever the setting. The contract test fails on any
   `!isSeparationOfDutiesEnabled()` guard in a consumer file outside its listed, justified
   exceptions. A one-shot consumer without an apply claim calls `markApprovalConsumed`.
8. Never add an approve/reject flow that writes its decision outside the approval store (as
   `service_recording review` did): open a hash-bound request in its own channel, decide it with
   `decideApprovalRequest`, and register the consumer that turns it into an effect.

**Profile timeouts are hard limits.** Since #1006 the codex/gemini structured runners honour a
profile's `timeout_ms`; before that they used their 5-minute adapter default. A timeout is not a
quota error, so `runAdaptiveStructuredLlmProfile` does not fall through to the next profile: the
call fails.

- Size `timeout_ms` for a full provider CLI turn, not for the model's answer alone. A `codex exec`
  turn includes process start, sandbox setup and the user's default model and effort. The only
  in-repo latency figure (4.3s, `realtime-media-session-architecture.md`) is for a one-sentence
  reply on a fast model at `low` effort, which the wisdom profiles do not request.
- `distill-policy.json` profiles stay between the 120s built-in fallback and 300s. The codex `light`
  profile (summarize, classify) was 30s and is now 120s, the same as `standard` (gemini) and
  `BUILTIN_FALLBACK`. `heavy` (codex) and `claude` stay at 180s for distillation.
  `mission-llm.test.ts` enforces this range for provider-CLI adapters (`codex-cli`, `gemini-cli`,
  `claude-cli`). A profile without `timeout_ms` counts as its runtime default (300s for the
  codex/gemini runners, 120s for the shell runner). Going above the 300s ceiling needs a recorded
  justification in that test.
- These limits suit batch callers. Today the only production caller is `mission distill`
  (`runAdaptiveStructuredLlmProfile('distill', ...)`, run by `mission_controller`). No interactive
  or surface path calls a wisdom profile synchronously. Such a caller must set its own shorter
  timeout rather than rely on the profile value.

**Measure the provider, not the request wrapper.** `bindReasoningRequestTimeout` (applied to every
task backend and every installed role backend) races each `prompt` / `delegateTask` against the
caller's signal and the route's `limits.timeoutMs` (default 60s), and rejects with the caller's
own abort reason the moment the signal fires, without waiting for the provider. The failover layer
does the same for an already-aborted signal (`throwIfReasoningAborted`). A probe that judges abort
or latency through either layer measures the wrapper: an abort "passes" for a provider that never
stopped, and a long turn hits the route ceiling instead of the probe's own limit.

- A measurement caller builds its backend with `requestTimeout: 'caller'` (task construction
  only), passes its own `timeoutMs` and bounds every call itself, so the wrapper is off and the
  provider adapters get the probe's ceiling. Never measure on the installed chain
  (`getReasoningBackend()`). `check:backend-live-scenarios` and the role-fitness runner
  (`runModelRoleFitnessProbes`, `ROLE_FITNESS_PROBE_TIMEOUT_MS`) do this.
- Abort with a distinctive non-Error reason (no abort/cancel wording). Governed adapters turn a
  non-Error reason into their own `[DELEGATION_CANCELLED]` error, so a rejection that is (or
  quotes) the reason came from a forwarding layer and is `unreported`, never a pass. The rule
  lives once in `libs/core/reasoning/reasoning-abort-measurement.ts`, shared by the live
  scenarios and `runReasoningBackendConformance`.
- A pre-aborted probe (conformance) is always answered by a failover chain's pre-flight guard,
  so it takes the provider adapter itself; a failover chain reads `unavailable`.
- A CLI adapter's abort rejection is not proof that work stopped. `withWallClockBudget` waits,
  bounded (SIGTERM, grace, SIGKILL, grace), for the child to exit and reports it in
  `DelegationAbortedError` (`child_exit=exited|not_exited|unobservable|no_child`); the abort
  scenario passes only on `exited` (`requireChildExit`, off only for API backends with no child).
- Judge a capability only from the step that measures it: a follow_up that failed on its M2
  instruction turn says nothing about session continuity (`continuity: 'unreported'`).
- Gates: `tests/measurement-backend-construction.test.ts` (registration-tests: every measurement
  entry point is registered and builds caller-bounded, never on the installed chain),
  `backend-live-scenarios.test.ts` (abort through the wrapper is `unreported`; no observed child
  exit is not a pass), `reasoning-backend-conformance.test.ts` (wrapper and failover chain cannot
  verify abort), `delegation-concurrency.test.ts` (abort waits for child exit),
  `reasoning-task-backend.test.ts` (caller-bounded construction is unraced),
  `check_backend_live_scenarios.test.ts` and `model-role-fitness-runner.test.ts` (the entry points
  opt out of the wrapper).

---

## §8 Mission evidence: generated files and recorded deliverables

**Task model attribution.** Carry provider-reported model identity from the
individual call through retry, IPC, the WorkItem receipt and the mission
retrospective. Keep the requested and configured IDs separately for diagnosis.
Check `pnpm kyberion reasoning stats --mission-id <id> --json` for measured
coverage before interpreting role quality. Exercise a missing identity, a
different served model, out-of-order attempts, a repeated retrospective and a
second tenant when changing these paths. Verify a subsequent automatic dispatch
actually selects the eligible winner, and that a fixed choice still wins.

Model-performance storage protects its registered tier directories as well as
the records inside them. When changing this guard, run
`delegated-task-storage-boundary.test.ts` alongside `hearing-storage-boundary.test.ts`.
The first checks host discovery of delegated records and notifications and refuses
cross-tenant reads. The second checks the model-performance store's own permissions.

When a mission report is empty despite a recorded task issue, check its
`coordination/events/task-events.jsonl`. This stream holds the full issue;
the shared copy omits the routing payload. Read supervisor rotations through
the governed streaming reader so an old large partition cannot interrupt the
report. Verify that identical correlation IDs in different sessions remain
separate and that exporting a report preserves its input journals.

**Execution-ledger receipts.** Append the ledger bytes and their provisioned/verified
whole-file receipt under the same fenced writer lease. An initial empty-file receipt
does not authenticate later rows. Ordinary append and resume must reject a changed
receipted prefix; never clear receipts or replace the ledger to make replay pass.
For the legacy writer that recorded only the initial empty ledger, use
`pnpm mission repair <ID> --note "repair legacy empty-ledger receipt"`, then
`pnpm mission resume <ID>`. Repair accepts only the sole matching initial empty
receipt pair and complete JSONL rows with valid mission/scope identity. It retains
every ledger byte, appends a current receipt, and records the migration in mission
history; it cannot retroactively authenticate historical appends. Other hash
mismatches and pending writes remain blocked for investigation.
The canonical `writeMissionNextTasks` writer must also refresh its receipt on every
task transition. If an older task file has a stale receipt, re-record the actual
evidence or independent review through `record-evidence` / `review-task` after
fixing the writer; never hand-edit task status or rebaseline arbitrary artifacts.
Replay reads journal, receipts and target hashes under the same mutex as writers,
without changing the lease fence or metrics, so an active append is not reported
as corruption.
Gates: `mission-orchestration-journal.test.ts`, `mission-team-binding.test.ts` and
`mission-lifecycle.test.ts` cover append integrity, refusal after tampering, explicit
legacy migration and lifecycle recovery.

Video gates that derive approval scope through strict `findMissionPath` must register
the caller as `scope-derivation` in `tests/mission-lookup-boundary.test.ts`. Run that
boundary test with the production regression suite before publishing.

**Video production preflight.** A phase exit gate alone does not defer the next
task under the default warning rollout. For generated video, wire validated
spec/scene planning, current prototype acceptance, selected-take lineage and
remaining spend to phase entry gates before generation, assembly, repair and
promotion. Reuse command_succeeds with the typed video evidence checker; keep
semantic quality decisions with the existing independent review.

Approval request helpers write their own request artifacts, never
prototype-acceptance.json or video-playback-approval.json: these are task-owned
decisions. Bind image decisions to source bytes/revision/scene intent and playback
decisions to the final render plus evaluation; reject pending, expired, revoked,
cross-scope or stale decisions. A changed scene/take requires corresponding
evaluation evidence. Stage checks stay read-only and never create an approval.

Regression gate: scripts/lib/video-production-evidence.test.ts exercises the real
persisted generation entry gate, approval/version invalidation, cost and attempt
limits, lineage/review changes, non-generated pass-through, and mission path
confinement. Mission catalogue expansion tests pin phase dependencies and gate
wiring. Provider-side spend reservation remains a separate capability.

**Closure observations:** `completed` can precede delivery, retrospective, or independent review
evidence. Read-only status and triage must inspect the strict task graph before suggesting
`finish`; they must not translate this lifecycle label directly into archive advice. Missing or
malformed boards remain unknown. Review-kind tasks (including phase-only and unprofiled tasks)
require current, mission/task-bound receipts and independent review proof. Use `record-evidence`
for direct work and `review-task` for reviews; never repair tasks during a read. `archived` stays
terminal. An advisory finish candidate is neither authorization nor merge/deployment proof, and
the finish facade revalidates all gates. Regression gates: `mission-flow-projection.test.ts` and
`mission-triage.test.ts`; hash an isolated fixture tree around real status/triage CLI reads.

**Rule:** a generator never writes to a path that a task records as its deliverable. Generated
artifacts (stats, reports, manifests written by `finish`, `verify`, dispatch or any other automatic
step) get their own file names.

- A task's `deliverable` path (from `mission-workflow-catalog.json` and the other workflow
  templates) belongs to whoever records it with `record-evidence`. Writing it from a generator
  silently replaces recorded evidence.
- A generator also does not create a deliverable path when the file is absent. Task
  auto-completion trusts the existence of the deliverable (`tryAutoCompleteTaskFromEvidence`), so a
  generated placeholder would close a task that nobody did.
- Example: `mission finish` runs the retrospective generator. It writes
  `evidence/retrospective-stats.md` and `evidence/retrospective.json`. It never writes
  `evidence/retrospective.md`, which is the hand-written deliverable of the retrospective task
  (MSN-OPS-ROUND3-20261008).
- Pipeline templates count as generators. The `pipeline_ref` template of a `judgment`, `review` or
  `approval` phase may read evidence, but must not target that phase's deliverable. Only a
  `deterministic` phase's deliverable is the pipeline's own output. Resolve mission paths through
  the engine-derived `{{mission_evidence_dir}}`, never a hand-built `active/missions/{{mission_id}}`
  (which skips the tier directory). Example: `post-release-retrospective` writes
  `evidence/retrospective-packet.md`, not `evidence/retrospective.md`.

**Procedure:**

1. When you add or change a write under a mission's `evidence/`, grep the workflow templates for
   the path (`grep -rn '"deliverable": "evidence/<name>"' knowledge/product/`). If a template
   declares it, pick a different name.
2. Add a test that fails if the generator overwrites the path: seed a hand-written file at the
   deliverable path, run the generator, and assert the file is byte-identical and that the
   generated output is in its own file. Also assert that the generated path is not a declared
   deliverable (pattern: `mission-retrospective.test.ts`). The same file checks every
   non-deterministic phase's `pipeline_ref` template against the phase's deliverables; keep it
   green when you add or edit a phase pipeline.
3. Update every reader and link of a renamed generated file in the same PR: `report_path`
   consumers, `notifyOperator` `link_hint`, phase docs and playbooks.

---

## §9 Project lifecycle facade parity

**Rule.** Dedicated lifecycle commands and generic status updates must execute the
same guarded facade. Archive checks live missions, task sessions and unfinished
tracks before changing ownership projections, and records the prior status so the
explicit restore operation can return to it. All project and track writes —
create and bootstrap included — require the mission owner.

**Procedure.** When changing project or track statuses, update the CLI and typed
facade together, reconcile operational state and default track membership, and
preserve rollback and audit behavior. Verify descriptive edits do not implicitly
restore archived records or reselect the default track.

**Gate.** Run the focused lifecycle regressions in
`libs/core/project/project-management.test.ts` and build core plus the repo CLI.
These cover archive entry-point parity, restore, and track state/projection changes.

---

## §10 secure-io symlink and hard-link canonicalization

**Defect class.** The tier guard (`validateWritePermission` / `validateReadPermission`) judges a
path as written, but the OS follows symbolic links in every component, and a hard link is a second
name for an inode that lives elsewhere. Before this fix a data-only persona
(`KYBERION_BASE_ROLE=worker MISSION_ROLE=finance_controller`) could call
`safeSymlinkSync('scripts', 'active/shared/tmp/link')` (the target needed only _read_ permission)
and then `safeWriteFile('active/shared/tmp/link/x.ts', …)` — landing code in `scripts/`. The same
link turned every write helper (append, copy, move, mkdir, rm) into a write anywhere readable; a
link in a readable location exposed `knowledge/personal/` to readers below that tier; and a hard
link planted with raw fs let append / copy / chmod / fsync / read act on a protected inode.

**Rules:**

- **Every guarded path is checked twice: literal and canonical.** secure-io routes every write-type
  helper through `guardWritePath` and every read through `guardReadPath` /
  `assertCanonicalReadable` (`libs/core/secure-io-path-guard.ts`; only `secure-io.ts` may import
  it, enforced by `security-boundary.contract.test.ts`). Both the literal path and the canonical
  path (realpath of the deepest existing ancestor plus the missing tail, a dangling link followed by
  hand) must pass. Never add a write or read helper that calls `validate*Permission` on the literal
  path only.
- **Pick the mode by what the syscall follows.** `follow` for operations that follow a final link
  (open, append, copy, chmod, mkdir, read, stat, statfs). `leaf` for operations on the entry itself
  (rename source and destination, unlink, rm, rmdir, lstat, readlink, link creation, hard-link
  source): only the parent is canonicalized, so removing or moving a link stays possible.
- **No realpath cache.** Every check walks the path afresh. A per-process cache was tried and
  removed: an ANCESTOR renamed into a protected tree with a link left at its old path (through raw
  fs, or by another process) re-verified as "same inode", and cache clearing on secure-io mutations
  is per-process only, so it never sees such a rename.
- **The canonical path lives in the logical root space.** A canonical path under
  `realpath(rootDir())` is re-expressed under `rootDir()`, so a checkout reached through a linked
  prefix (macOS `/var`, a fixture root) keeps matching policy prefixes. The Vitest live-subtree
  remap is applied once, by `pathResolver.resolve`, to the literal path; the canonical path is the
  physical location and is never remapped again.
- **Case-insensitive volumes judge the on-disk spelling.** Whether the root's volume folds case is
  probed once per root (on the nearest root component whose name has letters). In `leaf` mode the
  leaf takes its on-disk spelling (`knowledge/PERSONAL` is judged as `knowledge/personal`) from
  `lstat` + realpath (trusted only if realpath reached the `lstat`'d entry); the directory is
  listed only when the leaf is itself a symlink or was swapped in between. In `follow`
  mode the platform realpath already returns the on-disk case. Tier detection stays case-sensitive.
- **Foreign hard links are refused for in-place access.** Read, size (`validateFileSize`),
  metadata (`safeStat`, `safeFileAgeMs`), copy source, append, open-for-append, chmod, fsync, move
  source and hard-link source refuse a regular file with `nlink > 1`, checked on the opened
  descriptor where the helper opens one (copies read from that descriptor; snapshots return bytes
  only from the vetted inode, and a file missing at check time must be single-link when opened).
  Every exemption below is judged on the canonical path re-derived after the open, so it applies
  only when that canonical path still names the inode the caller holds (`(dev, ino)` of
  `stat(canonical)` equals the descriptor's). Without that pin, a symlink flipped between the open
  and the check let a planted hard link be read as if it were a pnpm-store or out-of-repository
  file. A multi-link file outside the repository (a vault mount target) gets no exemption. There are two exceptions, both
  narrow on purpose (a broader "all links in one directory" rule was defeated by moving the link
  next to its protected sibling):
  - _Lock recovery tombs, probe-only_: in `active/shared/runtime/locks/`, a file named
    `<base>.stale-<pid>-<ms>-<n>` with exactly two links whose other link is `<base>` (one `lstat`;
    no directory listing, so filling the directory cannot block it). The `<base>` side is refused —
    finding its tomb would need a listing. `lock-utils` therefore reads a record through its
    `.stale-*` tomb when the base side is refused as a hard link — only a tomb that is the
    record's own inode (`LockIo.sameFile`, checked before and after the read), never a leftover
    tomb from an older recovery — so `releaseLock` and lock inspection see the live owner during
    the put-back window. A tomb may move only within its
    locks directory, never to another name such as `MEMORY.md`.
  - _pnpm store reads_: decided on the **canonical** path. The content store
    (`node_modules/.pnpm/`, written only by the package manager) is exempt for every caller,
    SUDO included. Elsewhere under the root `node_modules/` or a workspace package's
    `node_modules/`, the canonical location must not be writable by the caller. The literal
    prefix is never trusted: root `node_modules/` holds pnpm's workspace links
    (`node_modules/@actuator/service -> libs/actuators/service-actuator`) into trees a role may
    write.
- **In-place opens never truncate.** `safeAppendFileSync` accepts only `a`, `a+`, `ax`, `ax+`;
  `openInPlace` rejects any other flag before opening, so a foreign hard link is never truncated
  before it is vetted. Writes that replace the entry — `safeWriteFile` and the copy destination
  (temp + rename) — never touch the old inode.
- **A symlink is a standing write grant.** `safeSymlinkSync` requires write permission on the
  canonical target, refuses targets that resolve outside the repository, stores the link relative,
  and accepts only `dir` / `file`. `junction` is refused there and in the orchestrator `symlink`
  pipeline op: a junction needs no privilege on Windows and always stores an absolute target.
  `safeLinkExclusiveSync` also needs write permission on its source.
- **Out-of-repository reads stay vault-only.** A read whose canonical path leaves the repository
  passes only through a registered vault mount (`isAllowedVaultMountPath`, which also accepts the
  mount target's realpath). Vault mounts are read-only; writes through them are refused.
- **Check late; re-verify after open.** `safeWriteFile` runs the literal check first, the policy
  engine next (with the tier of the canonical path), and the canonical permission check last,
  just before creating directories. It writes its temp file in the checked (canonical) directory
  and, once the temp descriptor is open, requires that directory to still be the same `(dev, ino)`,
  still canonicalize to itself, and to hold the descriptor just opened before renaming into place.
  An inode number of 0 (FAT/exFAT, some network shares) is unverifiable and fails closed.
- **Authorize what was opened, not only what was checked.** The path check runs before
  `open(2)`, which follows symlinks, so a link flipped in between hands over another file — a
  `knowledge/personal/` file has one link, so no hard-link rule fires. Every in-place open
  (`openInPlace`: read, range, tail, append, open-for-append, fsync, copy source) therefore vets
  the descriptor (`vetOpenedFd`): the opened file's own location — `/proc/self/fd/<n>` on Linux,
  otherwise the re-derived canonical path whose leaf (not followed) must be the inode held — is
  re-authorized unless it is exactly the canonical path the caller's check approved, then the
  hard-link rule runs on it. The identity pin covers the checkout root itself (a repository walk
  starts by listing it). In-place opens are non-blocking with `O_NOCTTY` and refuse anything but
  a regular file, so a FIFO (or a link flipped to one) cannot hang the caller. Range and tail open
  no-follow. Errors from these opens and stats carry only the errno (`open failed (ENOENT)`),
  never an absolute path.
- **Hard-link churn cannot pass the link count.** An attacker that loops
  `rm name; ln knowledge/personal/…/secret name` makes the first `fstat` see `nlink=1` while the
  name is unlinked and the location check pass once it is relinked. `vetOpenedFd` therefore
  re-`fstat`s after the location check and, without `/proc`, refuses any change between the two: inode, link
  count, or a ctime that moved without a size change — a data write moves the size as well as
  ctime and mtime, while `link`/`unlink` move only the ctime and `utimes` can stamp
  ctime == mtime without writing. A fully unlinked inode (`nlink` 0) is exempt: no name reaches
  it, so it cannot be a protected file. `vetOpenedFd` then judges hard links on that last
  `fstat` and requires the name opened through to be still linked: on Linux a `/proc` entry
  ending in `(deleted)` is served only while the inode itself has `nlink` 0 — the atomic
  write-then-rename replacement, whose stale content is exactly what the caller opened — never
  re-derived from the path. `unlink(2)` drops the link count before it marks the name deleted,
  both under the parent directory's lock, so for a single-link file whose ctime moved within
  the last second (an unlink in progress has just set it) the parent is read once first —
  `getdents` waits for that lock — and the entry must read the same afterwards. Off Linux the
  canonical leaf must still be the inode with the same link state, after the same parent read
  for a recently changed file. With `/proc` the ctime is not compared at all: the `(deleted)` mark
  after a settled parent already proves the name was counted, and on Linux 6.x a data write can
  leave ctime ≠ mtime (multigrain timestamps: about 1 in 800 `fstat`s under a busy appender), so
  a ctime rule refused concurrent appenders and chmod/utimes writers. An inode left with no name
  while being judged (an atomic replace landing mid-vet) is served at the name it had, on either
  path. An opened directory must still be what the path names (`stat`, same inode): under a
  rename-over loop on ext4 an `open` of `dir/name` can, rarely, return `dir` itself, and a chmod
  or listing would otherwise land on the parent. Appends are vetted this way before any byte is
  written. Always settling single-link files cost about 20% per read, so the one-second gate
  stays (residual below). Cost on the CI VM: about +5% per in-place read or stat, about +15% per
  append to a file changed in the last second.
- **Appends create only inside the directory that was opened and authorized.** An append opens
  without `O_CREAT` first. A missing entry is created with `O_CREAT|O_EXCL|O_NOFOLLOW` (never
  through a leaf link) after the parent directory is opened and its own location authorized for
  the new name, so a parent component flipped to a link after the check cannot redirect it. On
  Linux the create goes through that held descriptor (`/proc/self/fd/<n>/<name>`, an `openat`); on
  macOS it opens the authorized physical path with `O_NOFOLLOW_ANY` (`0x20000000`, not exported by
  Node; it replaces `O_NOFOLLOW`, since open(2) rejects both together with `EINVAL`), which fails
  if any component is a link at create time. Elsewhere — and on Linux when `/proc` is not
  mounted (a sandbox) — there is no `openat`: a create through a linked parent directory is
  refused, and the parent must still be the inode held afterwards.
  When a concurrent appender wins the create (`EEXIST`), the loser opens that file without
  `O_CREAT` and appends, so no line is lost; a dangling leaf link is refused, even when its target
  would be allowed. A created file whose vetting fails is left in place, empty, and the call
  throws — secure-io never deletes it by path, because a flipped parent could redirect that
  unlink onto a protected file.
- **chmod only through a descriptor.** `safeChmodSync` opens files and directories
  non-blocking, vets the descriptor and `fchmod`s it. Sockets, FIFOs and devices are refused:
  Node has no `lchmod` on Linux, so a chmod by path could follow a leaf flipped to a link onto a
  protected file. A process that needs a private Unix socket binds it under a restrictive umask
  (the agent runtime supervisor binds with `umask 0177`, so the socket is created 0600, and
  restores the umask in a `finally`). The umask is process-wide: threadpool file work that races
  this one synchronous `listen()` at daemon startup would also be created under it.
- **Listings and stats are pinned too.** `safeReaddir` lists the directory it opened and vetted
  (`readdirVetted`: `/proc/self/fd/<n>` on Linux, an identity-pinned path otherwise); a pin that
  does not hold throws. `walk` / `getAllFiles` yield nothing only for a missing root (`ENOENT`,
  `ENOTDIR`) and rethrow every other failure to list it, so a refusal never becomes `[]`; scope
  offboarding's directory listing does the same, so `verifyScopeOffboarded` never reports a
  refused listing as clean. The checkout root is pinned by `stat`, so a `KYBERION_ROOT` that is
  itself a symlink still lists off Linux. Linux CI runs the portable branch through the
  `setProcFdLookupDisabledForTesting` seam, and a Linux host without `/proc` through
  `setProcFdRootForTesting`. `safeStat` and
  `validateFileSize` stat through a vetted non-blocking descriptor (`statVetted`; sockets, FIFOs
  and devices fall back to the leaf-identity pin). A target outside the repository is pinned only
  under a registered vault mount (`vaultTargetIdentity`). Denial messages name only the caller's
  path — never the resolved location or a tier-guard reason that embeds it — but keep the
  reason's classification (`[RESOURCE_SCOPE_DENIED]`, `[POLICY_VIOLATION] tenant.scope_violation`;
  `denialCode`), so callers that classify on the code still see it. Errnos libuv leaves unnamed
  (macOS `EOPNOTSUPP` from opening a socket) are classified by number. Cost on the CI VM:
  about +45 µs per read or stat, none for appends to an existing file (their canonical path is
  passed through).
- **Not-found errors carry `code: 'ENOENT'`.** `safeReadFile`, `safeReadFileRange` and
  `safeReadFileTail` throw `File not found` with `code: 'ENOENT'`, so callers that classify
  errors by code (lock inspection: missing vs unreadable) see a missing file as missing.
- **Missing parents are created one at a time.** `safeWriteFile`, `safeMkdir` (recursive),
  `safeOpenAppendFile`, `safeCreateExclusiveFileSync`, `safePublishExclusiveFileSync` and
  `safeSymlinkSync` create missing directories through `mkdirGuarded`, which takes the canonical
  directory the permission check judged as its baseline: before each component the parent must
  still canonicalize to that checked location, so a component swapped for a link cannot leave
  directories in another scope.

**Residual risk (documented, not closed).**

- _Check-to-use race._ In-place opens and stats are pinned to the descriptor (above) and
  `safeWriteFile` re-verifies its directory before the rename. Path-only operations that cannot
  hold a descriptor (rename, unlink, rm, mkdir, `safeLstat`, `safeReadlink`) still
  act on the literal path after the check; a concurrent swap can redirect one such operation. On
  platforms without `/proc/self/fd` the fallback pin re-derives the canonical path, so an
  attacker would have to win two consecutive races.
- _Append creates off Linux and macOS._ Without `openat` or `O_NOFOLLOW_ANY` (Windows, the BSDs)
  the create is by path from a parent that was symlink-free at the check; a real parent directory
  swapped for a link between the check and the create can still leave an empty file in another
  directory (the call is refused, nothing is written, nothing is deleted). "Never creates through
  a link" holds for every component on Linux and macOS.
- _Hard-link churn off Linux._ Without `/proc` a name is identified by path, link count and
  ctime; a filesystem with coarse ctime granularity lets a link and an unlink inside one tick go
  unseen, an attacker that can also write the target can move its size along, and a name held
  on a protected inode for the whole open-and-vet window — a park, not a churn — is
  indistinguishable from a file that was always there. A ctime that moved between two `fstat`s
  is re-compared from the later one, up to eight times, so a file chmod-ed or touched as often as
  every millisecond is still served; a writer that never pauses leaves no quiet window and is
  refused there. Linux is pinned by the
  `(deleted)` marker and is not affected.
- _A single slow unlink on Linux._ A hard link older than one second, unlinked exactly while a
  read runs, is not settled (ext4 drops the link count before it stamps the ctime). Churn — every
  repeated link and unlink — stamps the ctime and is settled.
- _Hard links to files outside the repository_ (vault targets) are not detected. Path-only helpers
  (`safeLstat`, `safeExistsSync`, `safeReaddir`) reveal metadata of a hard-linked file but no
  content.
- _Per-process state_: nothing is cached, because cache clearing is per-process only and never
  sees a rename done through raw fs or by another process.
- A raw-fs or out-of-process actor can always bypass secure-io; these rules govern what a persona
  can do through secure-io.

**Procedure.** When you add a filesystem helper to secure-io, call `guardWritePath(path, mode)` or
`guardReadPath(...)` instead of the bare tier-guard functions, pick the mode from the rule above,
and use `openInPlace` for any operation that reads or modifies an existing inode in place. When a
test needs a link, create it inside `active/shared/tmp/` with a target the test persona may write
(`safeSymlinkSync`), or plant it with raw `node:fs` when the test models a link created outside
secure-io. A link target in `os.tmpdir()` is outside the repository and is refused. A fixture root
needs copies, not links, of catalogs from the real checkout.

CLI daemons use the same secure-io boundary for runtime files. Borrow log descriptors through
`withSafeAppendFile` so spawn failures also close them; redirect detached stderr to that descriptor
instead of appending the same log line again. Run `libs/core/secure-io/security-boundary.contract.test.ts`
alongside the CLI tests: adding a raw-fs exception to an import baseline does not satisfy this gate.

**Cost.** realpath(3) walks every component: about 30 µs per call at depth 15. Measured on an idle
CI VM (median µs/op, 2,000 ops × 5 runs, deep path in `active/shared/tmp/`, two runs each),
main → this fix: append 378–393 → 437, read 107 → 86–93 (fd-based read does fewer syscalls),
stat 52–54 → 72–78, mkdir (existing) 376–378 → 429, safeWriteFile (atomic + fsync) 1114–1129 →
1277–1283.

**Gate.** `libs/core/secure-io.symlink-canonical.test.ts` (symlink-then-write, append, mkdir,
dangling link, copy/move through a linked parent, rm/unlink, reads into `knowledge/personal/`,
junction refusal, ancestor rename after an earlier resolution, hard-link append / copy / chmod /
fsync / read / move / stat / snapshot, probe-only lock tomb rule and tomb moves, truncating append
flags, `node_modules` planted in a writable tree, `node_modules/@actuator/service` workspace alias
read as `software_developer`, exemption pinned to the held inode (unit + bounded symlink-flip race),
SUDO pnpm-store reads, ENOENT code, direct symlink flip between check and open for read / range /
tail / stat / size, chmod of a file or directory, append-create through a dangling link and
readdir (bounded races), append-create through a flipped parent and through a linked parent per
platform, FIFO reads that must not block, denial messages without the resolved location but with
the guard classification, `validateFileSize` tier and hard-link guard, directory
swap between check and temp open, single probe registration, `node_modules` read exemption,
legitimate links in scope, Vitest remap, vault reads), `libs/core/secure-io.symlink-root-alias.test.ts`
(checkout behind a linked prefix), `libs/core/foundation/lock-utils.tomb-release.test.ts` (release
during the put-back window and with leftover tombs, against the real secure-io lock IO) and the import boundary in
`libs/core/secure-io/security-boundary.contract.test.ts`. Each attack case fails on the pre-fix code.

---

## §11 Actuator failure receipts and terminal capabilities

**Rule.** A failed or denied actuator result must remain a failure in both the
resident CLI envelope and the one-shot process exit code. Preserve the result
payload for diagnosis. A pipe terminal cannot resize and must report that limit.

**Procedure.** Verify the result status and observed outcome after acting. Reject
ambiguous browser targets and empty target sets before recording success. Require
explicit string fill values, including after template resolution; an explicit
empty string may clear a field. Re-observe after a rejected reference or timeout.
For terminal operations, retain the session ID and command exit code, and return
missing-session or unsupported-capability diagnostics instead of false success.

**Gate.** Run `scripts/actuator/actuator_playground.test.ts`, `libs/core/harnessing/cli-utils.test.ts`,
the browser and terminal actuator tests, and `libs/core/shell/pty-engine.resize.test.ts`.
Replay `scripts/browser/browser_actuator_usability_probe.ts` and
`scripts/terminal/terminal_actuator_usability_probe.ts` for live outcomes and recovery.
Native PTY and desktop GUI checks require the corresponding host capabilities.
A silent `PTY_ENGINE ... falling back to ChildProcess` warning means sessions
run without PTY semantics (no resize, tty prompts like `ssh` password reads
break, output is block-buffered). On macOS the recurring cause is the
node-pty prebuilt losing its execute bit —
`chmod +x node_modules/.pnpm/node-pty@*/node_modules/node-pty/prebuilds/darwin-*/spawn-helper`
restores it; verify with a `resize` op, which only succeeds on a real PTY.
When adding probe scratch with `sharedTmp()`, register the exact call count and
the consumable diagnostic purpose in `shared-tmp-allowlist.json`, then run
`tests/shared-tmp-ratchet.test.ts`. Preserve durable conclusions in mission
evidence instead of relying on scratch files after their retention window.

---

### Native desktop permission and input checks

Probe Accessibility, Screen Recording and each Apple Event target separately without
prompting. Unexpected compiler/process/API failures are unknown, not denial. Do not infer
AX trust from reading a process name, Chrome permission from System Events, or screen access
from aggregate bridge readiness. Keep the source-specific result visible.

Compile the macOS helper from the exact bytes used by its cache key. Use the canonical
system cache floor, exclusive temporary files, a process-shared build lock and atomic
publication. Reject invalid coordinates/counts/directions before spawning; recheck AX
trust immediately before input injection. A failed native request must not become a
successful pointer receipt.

Regression gates: macos-native-automation.test.ts, apple-event-bridge.test.ts,
macos-automation-bridge.test.ts and virtual/desktop-recording.test.ts cover permission
separation, invalid/malformed input, cache publication and partial readiness. Verify native
Swift compilation and nonprompting probes on macOS. Keep live input outside these tests.

## Maintenance

When a defect class not listed here recurs:

1. Add a section with the rule, the procedure, and the gate or test that enforces it.
2. Link the section from [kyberion-development-practices](./kyberion-development-practices.md) and
   the pre-PR checklist.
3. Record the incident in the mission's retrospective.

A rule without an enforcing check is a candidate for the next gate — or for retirement. The [rule ledger](./rule-ledger.md) records, for every AGENTS.md rule, what enforces it; the `rule-ledger` gate keeps advisory-only rules within a budget and lists those nobody has reviewed within the horizon as retirement candidates.

## §12 Dot admission and operator digest evidence

A dispatched proposal is queued work, never evidence that its effects finished. Generic dot operations bind the tenant/dot scope, originating wake key and original proposal ordinal before publishing a deterministic WorkItem. The admitted record must survive every interruption until reconciliation. Changed semantics under an existing operation identity fail closed. A new intentional wake has a new operation key; identical work repeats only after matching successful terminal evidence. Unresolved admission, queued/running work and uncertain archived work never expire into automatic retries. Pending or rejected approval proposals retain their semantic suppression window across wake keys.

Recovery reconciles creation only. Recheck current tenant, charter, approval and gate authority before creating a missing item. Reuse immutable creation identity for existing, running, done or archived items; never reopen or retry uncertain effects. Pre-upgrade parked work binds an admission before creation; an existing legacy random-ID item is adopted only after verifying its original creation snapshot. Handoff wakes use the same action identity.

Keep the original tier, tenant, organization, project, personal owner and authority role
bound through approval settlement and the executor claim. A changed charter does not
reassign already admitted work. Re-run current pre-gate, gate and shadow checks before
resuming parked work; unchanged usable approval needs no second card. Missing initial
autonomy state can use the charter default, but corrupt or unreadable existing state
must never restore broader autonomy. Preserve the evidence and repair its accessibility
or reviewed state instead of deleting it to reset privileges.

Digest completion requires a matching terminal execution receipt, current attempt identity and no superseding operator release. Missing or inaccessible evidence stays queued. Notification acceptance means durable outbox/inbox acceptance, not confirmed user delivery. Save a pending digest with frozen content in its tenant-scoped dot state directory before calling the notification port. The shared legacy ledger is metadata-only and read-only. Keep the content snapshot cutoff when delivery is delayed so later execution results remain visible. Stable delivery keys reconcile queue evidence and retained acceptance receipts; unknown external effects remain uncertain. Muted notifications settle as suppressed. Retry only definite no-effect failures, with finite attempts and age, and catch up only the newest scheduled minute inside the bounded window.

When changing these paths, run dot admission/recovery, digest/recovery and operator-notification/inbox suites, including crash-before/after-create, process races, semantic mismatch, archived work, tenant isolation, revoked authority, stale attempts/releases, missed cron, restart, mute and enqueue-before-receipt failures. Preserve intent/acceptance tombstones under review-required retention; deleting them invalidates replay protection. Keep tests isolated from live channels and run them separately from builds and aggregate gates.

Notification receipts use the registered `operator_notification_receipts` runtime-state root and canonical tier/tenant partitions (personal receipts retain their owner lane). Before creating a canonical intent, reconcile any existing intent in the exact legacy scoped lane; a namespace change must not replay an unknown external effect. Tenant offboarding exports and soft-deletes both canonical and legacy tenant receipt lanes explicitly. TTL cleanup must never remove these replay tombstones.

### Tenant dot credentials go through the standing claim

A tenant dot never reaches provider credentials from the supervisor's ambient context or the operator's environment. Every wake and executor item runs as one claimed child step of the dot's standing Issue (`libs/core/dot/dot-standing-binding.ts`) and binds through `withConfiguredTaskCredentials`; do not add a "dot exception" to `credential-binding.ts`, and do not hold one lease across wakes. A wake that cannot bind must fail as a classified wake (`[DOT_CREDENTIAL_GRANT_MISSING]` / `_EXPIRED` / `[DOT_STANDING_*]`), counted by the wake circuit, before any model call. Grant lifetime is extended only with `reasoning credentials extend` (owner approval, same grant, `grant_extension` consumer) — never by editing `expires_at`. When changing these paths, run `dot-standing-binding.integration.test.ts`, `dot-executor.test.ts` and the grant-store extension suite.

### Tenant claude runs never read operator settings or login

A bound (tenant) `claude` CLI launch reads no operator settings, hooks, MCP servers, CLI extras or login. Every claude path (delegate, stream, prompted-tools) goes through `prepareClaudeBoundLaunch` and `buildProviderChildEnv` (`libs/core/provider/claude-cli-tenant-isolation.ts`): closed settings/MCP/hooks argv, a tenant scratch cwd, the bound HOME and `CLAUDE_CONFIG_DIR`, and only the credential matching the binding's `credentialKind` (`api_key` adds `--bare`). A binding without the kind or its secret fails closed with `[CREDENTIAL_PROVIDER_DENIED]` before spawn. Do not add a claude spawn site that bypasses these helpers, and do not pass a credential through `providerEnvironments`. Gates: `libs/core/shell/shell-claude-cli-tenant-isolation.test.ts`, `libs/core/provider/claude-tenant-isolation-canary.test.ts`, and the real-CLI canary `claude-tenant-isolation` in `pnpm kyberion doctor --manifest reasoning-backend`.

### Private notifications, learning and retained follow-ups

Carry explicit source scope through the notification port, receipt, inbox/outbox
and authenticated reader. Personal content requires its original owner, not just
an absent tenant. Confidential content retains tenant, organization and project.
Quiet-hours and retry fallbacks preserve that scope instead of becoming system
notifications. Keep existing public notifications and default inbox delivery
compatible; scoped storage adds no approval step. Do not automatically reclassify
old unscoped content as belonging to whichever person is currently signed in.

Keep legitimate system WorkItems usable without fabricating a tenant or personal
owner. Their execution actor/lease is not a person-custody tag. Only the
server-resolved system selection admits ownerless records; it does not turn
unknown old Dot records into public work or admit another person's content.
Test the system-selection positive alongside tenant/person negatives and keep
concrete company selection narrowing intact.

Distillation writes actual private hypotheses and their provenance into the
same-scope feedback and review candidate. Count-only shared metadata cannot
substitute for a reusable lesson. Mark source hypotheses distilled only after
the applicable durable capture succeeds. Knowledge capture remains separate
from approval and promotion.

A retained follow-up is not terminal TriggerRunner delivery. Preserve its exact
successor identity and schedule in the existing scoped continuation evidence;
storage recovery must retry that persistence without asking the model again or
redispatching already admitted proposals. A retry restores the original due
time, so an overdue successor can become due immediately after recovery.

Regression checks must traverse the actual notification producer/store/reader
and supervisor/TriggerRunner paths, with public, confidential and two distinct
personal owners. Assert authorized positive access and unchanged-approval
automatic continuation as well as cross-scope denial, quiet-hours, restart,
corrupt state, lock contention and failure after effects. Mocked delivery ports
alone do not prove custody or recovery. Run focused tests, the affected Dot and
surface suites, core build, root typecheck and `pnpm check -- --changed`.

### Personal mission recovery uses existing authority seams

The personal credential claim requires the real installed runtime's canonical
NHI and matching WorkItem, lease, attempt, minted envelope and actor scope. A
display slug is not that identity. Do not use a mission ID as a project ID;
repair scope at the producer rather than weakening exact credential equality.
The Dot executor's compatibility for a generator-default project does not
authorize explicit mission-as-project context.

Task credential binding is process-local. An external CLI does not inherit it
through environment variables. Existing-work reconciliation itself is a
deterministic controller operation: use its existing facade and preserve the
authenticated approval, source-commit evidence and independent review checks.
Do not add a model call or invent a credential transfer solely for recovery.
WorkItem completion is not mission-task acceptance; close actual deliverables
through `record-evidence` and review facades. Never reset stale claims or rewrite
unfinished mission context merely to make an assertion pass.

## §13 Timed-out effects and executor continuation

A pipeline timeout requests cancellation; it does not prove that an already-running operation stopped. Retain the owning attempt and original declared target independently of archived status, lease expiry, charter presence, proposal priority and age. Both proposal admission and the atomic execution claim refuse overlapping work in the same tenant, including work from the same dot and work queued before the timeout. Targetless work cannot receive cross-dot target protection; adapters must declare their actual effect targets.

The trusted pipeline runner checks the current attempt, lease and halt state at each dispatch boundary and before lifecycle/step hooks. An operation already dispatched may still finish. Do not replay it automatically. Recovery requires existing authenticated, version-bound human approval after confirming execution stopped and reconciling partial effects; archive or missing process liveness is insufficient. Ordinary metadata edits cannot clear ownership. A successful trusted executor receipt or definite pre-effect failure settles only its own current attempt.

Persist the last eligible executor turn before awaiting work, and resume with its stable successor on the next sweep or process restart. Keep per-dot caps and tenant checks. The fairness bound is at most N eligible turns for a stable set of N dots across budgeted sweeps, not a wall-clock deadline: an individual operation may exceed the sweep budget. Diagnostic scoped passes do not modify the global cursor.

Treat a missing continuation differently from corrupt or unreadable evidence. Only an ENOENT metadata result initializes normal scheduling order. Existing malformed JSON, falsy values, invalid shape, non-regular files, metadata failures and read failures (including disappearance after a successful metadata read) stop normal sweeps before new claims, execution ports or cursor writes. Preserve the original evidence; never use an optional JSON reader that turns these failures into an initial-order reset. Diagnostics share the strict reader and sanitize errors without exposing cursor identities or raw parser/path details. Revalidate under the existing turn-recording lock before writing, because the earlier ordering lock has already been released. This is not a filesystem compare-and-swap against noncooperating external writers.

An operator investigating a blocked cursor should preserve its bytes and inspect its provenance and filesystem accessibility before choosing a governed recovery. Do not delete, recreate or auto-reset the cursor. This protection is not a global execution freeze: already-running work may finish, existing authenticated release processing remains independent, and scoped diagnostic first-job passes do not use the global cursor.

Gate with dot-executor-ownership.integration.test.ts, work-effect-ownership.integration.test.ts, the existing human-release integration suite, and tests/fixtures/dot-executor-behavior.mjs. Run the fixture in cursor mode for syntax, null, false, shape, directory and late-corruption (late) cases with --expect-blocked; fault-inject metadata/read errors in the focused integration suite. Measure actual isolated writes, conflicting commits, later steps, attempts, preserved cursor bytes and restart order; do not substitute mocked invocation counts for effect evidence.

## §14 Mission-flow observations are advisory

Mission status and triage share `collectMissionFlowProjection`. Keep this path read-only: no runtime startup, model calls, approval expiry writes, task repair, gate execution, or lifecycle mutation. A candidate is neither permission nor completion evidence; the existing governed facade must revalidate state and authority when executing it. Legacy triage lifecycle categories and command examples are compatibility hints, not readiness decisions.

Missing or malformed task boards must stay unknown rather than becoming zero pending tasks. Reuse the dispatcher's normalized graph validation and exact dependency-completion rule. Preserve recorded gate timestamps, distinguish unknown chronology, and do not turn a historical pass or override into current authorization. Structural completion checks may expose evidence gaps; they cannot establish external merge or deployment.

Associate approvals only through matching explicit scope, never a mission-name-only legacy record. Pending and expired requests are observations; an approved record is not thereby usable, and a successfully applied request must not later demand another decision merely because its expiry passed. Report incomplete legacy coverage. A team roster or historical launch is not runtime readiness; leave unobserved readiness unknown.

Regression gate: run `libs/core/mission/mission-flow-projection.test.ts` and `mission-triage.test.ts`, then execute the status read model and CLI on isolated synthetic stores. Compare recursive file hashes before and after reads, check repeated and transitioned observations, and distinguish real-store evaluations from in-memory approval fixtures. Verify the existing terminal-HUD consumer receives the same next-action projection.

### Forward-only event continuation

Legacy event intake inspects only the latest 2,000 accepted rows / 4 MiB and uses
a 24-hour initial lookback. The dot status command now reports scan coverage;
history outside that window is not an exact lost-event or pending count.

To adopt durable forward continuation, an operator must first pause the charter,
stop all supervisors and competing charter editors, and review existing effects.
Then run: pnpm kyberion dot event continue <dot_id> --confirm-quiescent.
The command preserves draft/paused status and captures the current complete-line
EOF under the intake lock. It writes the continuation snapshot before declaring
the activation ID in the charter. Review dot status and separately use the
normal activation ceremony. This is not historical recovery: rows before the
captured boundary remain untouched.

Per-scope snapshots under the existing dot state floor retain at most 128 matching
pending events; each scan reads a batch of at most 4 MiB, plus fixed-size
256-byte checkpoint-anchor reads, and inspects at most 2,000 lines per sweep.
Capacity stops scanning and never evicts pending work. Offsets advance only with
atomically persisted pending entries; merely offering a wake never acknowledges
it. Scope identity includes tier, tenant, organization, project and dot ID, while
the authenticated event source remains tenant-wide.

A claim is persisted before provider invocation. A crash, timeout, non-complete
goal result, or unresolved output after dispatch retains an ambiguous attempt.
There is no automatic lease expiry or re-dispatch. Known failures before dispatch
retain normal backoff. Matching terminal wake evidence consumes the event; an
authoritative terminal runner record can reconcile an offered event, but a generic
duplicate receipt cannot. Already-held attempts require matching wake evidence or
separately authorized operator investigation; no automatic reset command is provided.

Kyberion's wrapper retries/failover and Anthropic request retries are disabled
lexically for these attempts. This does not control the internal behavior of
external CLI runtimes or promise exactly-once downstream business effects.
Downstream operations still need their own idempotency. Existing wake-receipt
replay remains unchanged and is not bounded by the event-reader limits. Atomic
snapshot writes do not establish a tested sudden-power-loss durability guarantee.

Missing/malformed checkpoints, orphan snapshots, changed triggers/scope,
source rotation/truncation, changed anchors, malformed complete rows and oversized
rows stop continuation. Do not delete or reset evidence to resume. Preserve the
charter, source, checkpoint, wake/runner receipts and downstream effect evidence;
a separately approved recovery must reconcile the exact activation/event/attempt
before any replay decision. A trailing incomplete source line waits for completion.
Status reads inspect recorded state/continuity without scanning every unread row
or establishing process liveness.

Regression gates: real distinct-payload acceptance above 2,000 rows, byte cutoff,
bounded pending pressure, new-process restart and competing process claims,
stale offers, pre/post-dispatch failure, partial wake-tool effects, terminal
receipt correlation, tenant/full-scope isolation and fail-closed state/source loss.
Never invoke real providers, notifications or resident daemons for these fixtures.

## §15 Append-only JSONL stores

**Rule.** A `.jsonl` file that only ever grows by appending is never expired by the
janitor's mtime TTL — the append keeps its mtime fresh forever. Every such store
needs a declared lifecycle in the retention catalog, or an explicit
`review_required` note naming what bounds it. Its size must never fail a read or an
append: readers come from `libs/core/storage/jsonl-read.ts`, chosen by need, and retention
runs at write time (`maintainStoreAfterAppend`), not only in the janitor.

**Procedure:**

1. Pick `rotate` (pure event/log files), `compact` (versioned keyed state, requires
   `compact_key`), or `archive` (compliance evidence that must never be unlinked —
   expired files move to `active/archive/<repo-rel>`). See
   [append-only-store-lifecycle](./append-only-store-lifecycle.md) for the decision
   table and reader contract.
2. Never embed unbounded history inside a versioned record — cap arrays like
   `WorkItem.attempts` at write time and keep the full history in the event feed.
3. Never add a size cap that throws to a runtime store reader or writer; growth warns
   (diagnostic log + ops-health). Caps are only for untrusted input.
4. Never apply a window, rotation or plain-key compaction to a store whose readers
   need older rows (dedupe, idempotency, hash chains, ratios over long windows); state
   the reason in the catalog note.
5. After changing a store's shape, run the janitor dry-run and check the
   `Append-Only Stores` section of `storage-janitor-report.md`.
6. Plain dot-inbox appends and compaction use the same lock through the final
   replacement. They may wait up to its timeout while a large compaction runs;
   a timeout must fail before writing, never fall back to an unlocked append.
   A pre-rename size check cannot protect an append in the stat/rename gap.
   Retry the same input identity after definite pre-write contention; repeated
   timeouts require investigating slow compaction, not bypassing the lock.

**Gate:** `pnpm check -- --only runtime-store-retention` and
`--only runtime-store-whole-read` (ratchet against whole-file reads); janitor report
`uncoveredRuntimeFiles` must stay empty for declared stores; ops-health
`store-overgrowth` findings for directory stores.

## Outcome settlement must resume the resident Dot loop

**Rule:** Executor completion and goal achievement are separate events. A delayed
outcome verdict must be able to wake its owning Dot without relying on a future
cron, an inbox channel declaration, or an in-memory callback. Use the scoped
outcome ledger as continuation evidence and the normal wake ledger for receipt,
backoff and circuit handling; never weaken authority or budget checks.

**Procedure:** Coalesce the valid append-ordered outcome identities into a scoped
watermark. Duplicate action verdicts are immutable and cannot inflate a progress
streak or replay a consumed wake. A newly eligible identity, including delayed
arrival or clock-skew recovery, changes the watermark. Diagnose stagnation per
KR/signal in measurement order; two non-improving outcomes request replanning,
an already-met target requests monitoring, and unknown measurements request
measurement repair. Preserve outcome and wake evidence during recovery; do not
delete receipts to force another execution. Keep tenant metric prose out of
shared wake details. Replanning guidance does not authorize new effect classes.

**Gate:** `pnpm exec vitest run libs/core/dot/dot-progress.test.ts` covers duplicate
and late evidence, clock-skew recovery, an append during a wake, persisted
consumption, tenant separation, circuit/backoff, goal satisfaction, measurement
repair, and authority/budget enforcement. Run the adjacent outcome/runtime,
admission/recovery, digest/recovery and inbox suites when changing this path.

## Workflow reuse completion assessment

**Rule.** Completion-time workflow assessment must pass the governed wisdom LLM
profiles into the adaptive runner. A successful mission finish does not prove
that assessment ran: inspect `workflow-reuse.json` and distinguish `not_assessed`
from a validated `needs_review` candidate.

**Procedure.** Exercise the ordinary retrospective with a real configured provider.
Transport arbitrary ADF dictionaries as JSON text in strict provider output schemas,
then parse and validate through the internal schema, ADF, guardrails and dry-run
checks. Verify stable candidate identity on unchanged evidence. Replay remains
subject to project-trust approval; never infer execution authority from candidate
generation or dry-run success.

**Gate.** `mission-workflow-reuse.test.ts` covers governed profile forwarding,
malformed transport JSON refusal and stable retries. A live probe must additionally
record provider success, queue handoff and the separately approved replay result.

## §16 CLI hook continuation loops

**Build-safe hook startup.** Provider hook commands enter through
`scripts/provider_hook_entry.mjs`, which has no built-runtime dependency. Canonical
build cleanup may temporarily remove the entrypoint or an imported dist module.
During that window, notification events report a bounded diagnostic on stderr and
end successfully; Claude/Gemini tool-authorization events return a native deny.
Once loaded, the provider runner retains its own output and exit semantics.
Regenerate managed commands with `pnpm generate:provider-hooks`; preserve other
hooks and settings, including permissions. The generator owns only the exact
Claude settings output in addition to its existing Codex/Gemini outputs.
Gates: `provider_hook_entry.test.ts`, `generate_provider_hook_configs.test.ts` and
`claude-hook-wiring-contract.test.ts` cover missing runtime imports, native deny,
normal stdin forwarding and idempotent wiring migration.

**Rule.** A coordination notification must not start another model turn or reply to itself.
`Stop` is telemetry only; never emit review instructions or `decision: block` there.
Exit immediately when `stop_hook_active` is true. Release leases on `SessionEnd`, not per-turn Stop.

**Procedure.** Pull handoffs at session start, user input, and supported tool-completion boundaries.
Persist notification receipts per participant under the existing Co-Session store, serialize receipt
updates across hook processes, and keep ack an explicit agent action. Preserve unrelated user hooks
when regenerating wiring. Do not change hook trust records or invoke an LLM from a hook.

**Gate.** `scripts/codex/codex_cli_hook.test.ts` exercises repeated tool events, own-message filtering,
separate CLI instances, bounded batches, Stop silence and SessionEnd release.
`libs/core/provider/co-session-hook.test.ts` checks interleaved hook delivery;
`libs/core/provider/claude-code-hook.test.ts` checks recursive Stop silence;
`scripts/generate/generate_provider_hook_configs.test.ts` checks idempotent generation and preservation.

## Hearing completion read recovery

Saved handoffs must remain discoverable after a fresh page load. The hearing GET projects a completion only after checking the persisted mission and its exact alignment approval, or the inventory entry in the viewer-derived scope. Strip unchecked completion identifiers from the wire record; missing, partial, deleted, malformed or unauthorized targets produce a non-actionable marker, not a new confirmation action. Keep canonical navigation configuration and scope narrowing; never invent a surface port or repeat a mutation to recover a link.

The Ask client accepts this read model only through its current hearing session/scenario/navigation gate. On scope or page retirement, remove old completion identity and links until a new authorized read restores them. Preserve unresolved in-flight mutation guards, and discard late callbacks from the retired context. This does not add mutation timeouts, retries or exactly-once guarantees.

Regression gate: hearing-completion.test.ts, hearing-routes.test.ts and ask-hearing-completion-client.test.ts, plus the existing hearing/read recovery suites. Verify POST success and reload for both mission and inventory in an isolated loopback fixture, check no repeated POST, unavailable targets, selected scope and stale/unsafe links.

## Hearing decision uncertainty

Decide is a mutation even before a handoff is created. Persist a minimal session-scoped pending marker before sending, guard every hearing mutation, and distinguish a known pre-write rejection from an unknown outcome. A deadline, network failure, malformed response or server error does not prove that nothing was saved. Never resend automatically or unlock an uncertain decision from GET presence/absence, timestamps, or an unrelated completion destination. Keep a visible ordinary-conversation exit while retaining the affected session marker; unavailable storage must fail closed before dispatch.

A valid response from the exact outstanding POST may settle only its own marker. Navigation, shell/scope changes and BFCache retire publication; late callbacks must not overwrite newer views or clear another action. Reload retains uncertainty. A verified prior completion can remain a read-only destination, without representing proof of this decision attempt. Only a versioned exact-operation reference can use the durable receipt recovery described below; older markers remain a no-resend guard and cannot be upgraded by inference.

Regression gate: ask-hearing-decision-client.test.ts plus hearing completion, answer recovery and read recovery suites. Exercise repeated clicks, explicit rejection, deadline and ambiguous errors, storage failures, reload/BFCache, stale callbacks, normal-conversation escape, and GET results that must not unlock pending decisions. Verify the same flows against the current static UI with synthetic loopback APIs; do not mutate a live tenant for QA.

## Exact browser hearing decision receipt recovery

Persist a version-2 marker containing only the exact versioned operation (ID, scenario and requirements revision), conversation ID and scope before POST. Never persist private answers, actor data or the record payload. Recovery is an explicit GET-only action: read the current hearing, then query the exact operation receipt in the same authenticated scope. The server binds the receipt to principal, scope, member and source; the browser additionally matches the exact operation, session, requirements revision, canonical human actor ID (user:<member_id>), decision timestamp and record revision against the fresh read. A generic GET, completion link, 404 or superseded receipt alone never releases the marker.

A recovery check takes ownership from the original POST callback, including any late success or rejection after its deadline. Retire read publication on page, shell, scope, conversation or storage changes. Recheck marker ownership immediately before clearing it. A successful check restores only a current decision and its validated completion read model; handoff and inventory remain explicit user actions. Legacy references have a readable ordinary-conversation path, with no guessed operation or automatic resend.

Regression gates: ask-hearing-receipt-client.test.ts, ask-hearing-decision-client.test.ts and hearing-decision-receipt-routes.test.ts. Feed the real durable route responses through the browser client harness, including response loss after commit, and verify read-only recovery leaves record bytes unchanged. Include delayed original POST after superseded proof, canonical human actor IDs, duplicate checks, read timeout/late success, storage loss/replacement, navigation/BFCache retirement and completion destinations. A harness pass is not rendered-browser QA; report browser access or runtime startup blocks separately.

## Hearing handoff uncertainty

Mission and inventory handoffs need the same bounded wait and no-resend discipline as earlier hearing effects. Persist a minimal session/scope/conversation/scenario/kind marker before dispatch, including a local operation identifier for ownership only. A deadline includes JSON parsing; network errors, malformed success and server errors remain unknown. Do not label them as a confirmed failure or invite another submission. Storage failure blocks dispatch. Preserve bounded conflict explanations and allow explicit pre-write rejections to release only their own guard.

The authenticated completion GET proves an existing authorized destination, not the exact handoff attempt. An explicit check may expose that destination read-only, but must retain the unknown marker and block every hearing mutation. Never infer nonexecution from missing results, or confirmation from a generic ready destination. The newer check retires original POST settlement; navigation, scope, conversation and storage changes retire publication. Keep an ordinary-conversation exit available. Displayed-decision revision binding is a separate server contract and is not supplied by these client markers.

Regression gate: ask-hearing-handoff-recovery-client.test.ts with completion, decision, receipt, answer and read-recovery suites. Cover both endpoints, hung headers/JSON, ambiguous errors, malformed success, reload/BFCache, duplicate checks, GET timeouts and destination validation, late original callbacks, marker replacement/loss and storage failures. A VM harness does not substitute for rendered-browser QA.

## Automated mission gate advancement

Automated owners use `mission_controller gate-pass <mission> <stored-gate-id> --machine-only`. This path evaluates with `humanConfirmed:false`, rejects missing or failed stored checks and raw `human_override` / `reviewer_approved` assertions, and never falls back to a file or legacy override. A real approval must be verified by its governed evidence check. Gate tests must assert that rejection produces no phase advancement, task completion or activation. Continuous-owner tests additionally pin the alignment brief and prove cancellation stops controller descendants before the owner reports settlement.

The legacy operations-halt API's `rootDir` option is an explicit **flag file path**, not a checkout directory. Callers that operate on an alternate repository root resolve `active/shared/runtime/governance/operations-halt.json` within it before calling the halt reader. Continuous-owner tests exercise the default reader without a stub for both absent and engaged flags; passing a directory must never silently disable the whole owner lane.

**Scratch cleanup is job-scoped.** `pathResolver.rootResolve` accepts one relative-path argument; compose the whole job path before calling it and typecheck that call. Tests remove only the specific files they created, or assert both the exact unique basename and parent before any job-directory cleanup. `safeRmSync` rejects recursive deletion of the shared `active/shared/tmp` root (including normalized aliases) before native removal. The scratch-root guard regression mocks native removal and verifies it is never invoked for root targets.

For the cause analysis and reusable testing procedure, see [testing-scratch-cleanup](./testing-scratch-cleanup.md). The shared tmp floor remains disposable; this guard limits individual cleanup scope rather than promising tmp persistence.

## Displayed hearing handoff freshness

A handoff must carry the exact decision the operator viewed. Project a versioned semantic snapshot inside the sanitized hearing record and capture it before dispatch; never fetch a newer snapshot at click time or substitute a current server record when the client proof is missing. The validator binds the server-resolved principal, member and source, canonical tenant/organization/project/tier scope, session, scenario, requirements revision/content, and the current decision. It is a freshness validator, not an authorization capability: authenticate every request and authorize completed destinations through the ordinary completion read model.

Every newly accepted decision, including legacy empty-body decide calls, records a monotonic decision revision. Pre-upgrade missing revisions mean zero. Exact decision replay, canvas metadata, reservation and finish preserve that decision identity. Reject a stale validator before model decomposition or controller preparation, then retain the semantic decision CAS inside the reservation lock, including revision and operation ID. This catches a same-actor, same-timestamp redecision during asynchronous preparation. Re-resolve the initiating member after asynchronous preparation and reject removed or remapped identities before reservation. GET must not migrate or backfill legacy records. Verified repeats return the existing authorized destination; partial, mixed, pending or unauthorized destinations never become a replacement effect.

Missing/malformed proof is a pre-write rejection. A stale 409 keeps the existing client no-resend guard; this contract does not turn a completion GET into proof of an exact uncertain attempt. Keep snapshot state separate from navigation-context ownership, and copy the displayed token before storage callbacks or other synchronous reentrancy can change the view.

Regression gates: hearing-handoff-snapshot.test.ts, hearing-write-consistency.test.ts, hearing-mission-routes.test.ts, hearing-routes.test.ts and all hearing client recovery suites. Exercise old view → newer stored decision → click, same-time legacy/versioned redecisions, canvas-only advances, equivalent and changed scope sets, changed actors, authorized and unavailable replay, missing/malformed proof, repeated clicks and late responses. Run real route responses through the client harness and report rendered-browser limitations separately.

## Selected hearing destination scope

Hearing requests use the same authenticated narrowing facade as conversation requests. Tenant, organization and project query values only narrow server authority; reject malformed non-string selections and ambiguous multi-tenant storage namespaces instead of silently picking one. Missing or blank selections retain the server scope. Independent canvas requests and completion links carry the validated singleton selection. Hearing storage remains tenant/session-scoped, so changing the organization or project changes the decision proof and destination visibility, not the stored answers or session namespace.

Before a new handoff, validate the selected organization's tenant, the selected project's exact canonical parent, and its controller-required project-OS scaffold. Carry that hierarchy through the governed mission CLI, child environment, brief and persisted mission proof; revalidate scope after asynchronous inventory preparation. Never widen scope or infer a different destination after validation fails. Work inventory has no project dimension: reject project selection before preparation/reservation, explain that limitation with an actionable localized message, and retain the user's answers and selection. Clearing a selection and reviewing the new scope is an explicit user action. Known pre-write rejection may release only its own pending guard; ambiguous outcomes retain the existing no-resend behavior.

Historical handoffs are not migrated or duplicated on GET. Tenant-only legacy mission/inventory completions remain available in their original authorized tenant-wide view; selecting a narrower organization/project hides a target whose stored metadata cannot prove membership. Clearing that optional selection explicitly restores the original link when the server still authorizes the broader view. Canonical mission project relationships prove membership; conflicting flat or nested claims fail closed. A legacy parentless project relationship with no flat project or nested scope claim stays tenant-visible only; it does not prove a narrower organization/project membership. Existing stored mission IDs, including legacy IDs, remain the completion source; tenant-bound IDs apply only to newly prepared missions.

Regression gates: hearing-selected-scope.test.ts, hearing-request-scope.test.ts, hearing-completion.test.ts, hearing-mission-routes.test.ts, hearing-routes.test.ts and the hearing decision/receipt/handoff client recovery suites. Cover authorized alternative selections, malformed/foreign selections, omitted scope, wrong project parent, scoped canvas URLs, stale snapshots and exact receipts after navigation, historical read-only completion restoration, and zero effects on unsupported inventory scope. Route/store and client-harness proof must be reported separately from rendered-browser evidence.

## First-job mutation response deadlines

Bound the first-job UI wait for intake, revision, approval, rejection and unstarted-recovery mutations, including response-body parsing. Reaching the deadline means an unknown outcome, never server cancellation, confirmed failure or permission to replay. Keep the exact pending intake identity and no-resend guard; release the busy flag so an explicit read-only refresh remains available. Missing or unrelated read results do not prove nonexecution. Late original responses must not change the settled unknown state or overwrite a newer read or access-loss state.

Reuse the same deadline semantics for approval decisions and recovery. Do not abort a mutation to imply cancellation, add automatic retries, invoke an operator tick from a refresh, or weaken authenticated approval checks. On a stalled submission, retain evidence and reconcile the original request through the normal read model; report unresolved state honestly.

Regression gates (Concierge, `presence/displays/concierge/`): `test/first-job-client.test.ts` (the guide, ported from Studio's first-job client harness and rendered in the fake DOM), `test/first-job-approval-client.test.ts` (the approval and recovery view), `test/first-job-page.test.ts` (state-machine unit cases and the page contract), the route files `src/app/api/first-job/route*.test.ts` (gate, delivery, recovery and uncertain outcomes on real stores) and the core `libs/core/surface/first-job.test.ts` (read model and diagnostic admission). Cover initial and revised intake, approve/reject, stalled headers and JSON, timely success and deadline cleanup, exact stored identities, no replay after repeated clicks or empty reads, read-only refresh, late responses and newer signed-out state. Exercise both controls together so the parent and approval view both unlock their read actions. A client VM harness is not a rendered browser or a live authenticated diagnostic execution; report each verification layer separately.

## Mission execution-ledger receipt integrity

`execution-ledger.jsonl` is whole-file receipted: every append MUST go through `appendProvisionedText` so `provisioned-entries.jsonl` tracks the file's real bytes. Never raw-append — unreceipted growth makes the next provisioned writer hard-stop on `provisioned_entry_mismatch` forever, blocking record-evidence, review-task, reconcile-work and finish for that mission.

Drift repair is operator-only: `pnpm mission repair <ID>` re-baselines via `receiptCurrentProvisionedText` after `validateExecutionLedgerText` proves every row parses and belongs to that mission. Rows that fail validation are real corruption, not drift — keep the hard stop; do not hand-edit `provisioned-entries.jsonl` (a receipt attesting unverified bytes destroys the evidence value).

Regression gate: `mission-team-binding.test.ts` ledger receipt cases — hard-stop on unreceipted growth, re-baseline on repair, refusal on cross-mission rows.

## Bounded Discussion execution and saved results

The browser's **single-model brief** is a distinct path: one deterministic facilitator seat, one isolated structured generation, then deterministic minutes and HTML assembly. It does not simulate multiple agents, assert panel consensus, verify the source evidence, or start a mission. The multi-agent panel remains separate; its browser preset is one round and at most nine isolated invocations. Dialogue has a finite room-lifetime budget. An isolated invocation is not an API-request count: Claude's strict adapter permits at most three internal turns for structured output; Codex's internal request count is not measured.

Use an explicit scripted choice or explicitly select Claude/Codex. Real mode must resolve the governed isolated-generator facade and enforce the existing room tenant/tier egress policy. Never consume the generic default stub, infer provider availability from registration, silently substitute scripted text, enable untested-version overrides, or create a retention attestation to make a demo run. Client parameters cannot make a confidential room public. The launcher must disclose that provider readiness is unverified and that browser rooms need existing confidential-scope tenant/provider zero-retention and egress authorization; public pasted text does not relax those prerequisites. The current mission-link route only accepts confidential missions, so an existing public mission is not a browser workaround. Frame inline goal/transcript text as untrusted data; this path does not fetch linked URLs or grant model tools.

Before any provider call, acquire the permanent, exclusive, fsynced per-room execution claim and record the attempted operation. Keep the claim if receipts are missing or a process stops: the outcome may be unknown and must not be resent. One live engine owns the room; another process encountering its claim fails closed, which can stop the live owner. A restarted or idle-expired real-provider engine therefore needs a new room, and real-provider decisions cannot be reopened in place. This conservative availability tradeoff is intentional, not an automatic recovery feature. Await transport termination after abort; never race ahead into another invocation. Bound calls by the persisted lifetime budget and 60-second maximum per invocation; no host retry or provider switching.

Persist requested mode/provider separately from successful schema-valid transport evidence. A selection or started attempt is not a successful response; legacy provenance and exact model identity remain unknown. Show failures and recorded provenance in the room and exported bytes. Scripted exports must remain visibly scripted. A generated decision with failed artifact publication is partial failure, not a completed saved result; preserve the decision, record a safe error, and never rerun the model to conceal a storage failure.

Saved brief/minutes reads use the dedicated room-bound endpoint. Authenticate and authorize the room and tier, then match its artifact event to the exact record ID, owner scope, kind and canonical path before touching the file. Read bounded regular non-symlink bytes and verify the stored SHA-256 and byte length. Refresh the same artifact IDs and integrity evidence together after review. Missing legacy evidence, tampering or a partial write fails closed; generated review HTML is a separate view. Keep saved HTML inert and never expand the generic runtime asset allowlist.

Regression gates: discussion-provider-truth, discussion-engine/dialogue/review, discussion-outcomes, discussion-saved-artifact-io, Discussion HTTP execution/artifact routes, discussion-run-contract and DiscussionExecutionStatus tests. Cover unavailable/denied/invalid providers, zero scripted calls, single-call pending progress, failure/timeout/restart cut points, competing claims, bounded replay, exact saved-byte reads, scope/path/tier denials, symlinks, tampering and partial publication. Run the Chronos app TypeScript project explicitly: its Next build skips type validation and the root TypeScript project excludes the app. Keep a production mission-discovery walk regression so missing dependencies cannot be swallowed into an empty mission list. Mocked production-code tests and server-rendered markup do not prove a live model response or rendered-browser end-to-end execution.

## Discussion single-brief prerequisite inspection

Before a browser single-model brief creates a room, inspect the same authenticated local-admin, confidential tier and selected mission/tenant scope used by creation. Readiness must never instantiate a provider session: its constructor reserves the permanent no-replay execution claim. Keep inspection separate from creation, and recheck known blockers on POST before any room, claim or detached engine exists. Execution still performs every authoritative egress and transport gate; a prior inspection is neither a grant nor an execution receipt.

Inspect registered adapter/isolation declarations, the exact current Discussion egress gate and the governed Discussion/artifact destination floors without creating directories or sentinel files. Preserve ordinary governed read auditing. Codex may use its existing bounded which/where locator and permitted regular-file metadata, never a login/version/model command; a configured path alone proves nothing, and denied metadata inspection is unknown rather than absence. Claude's isolated SDK selects its own native executable, so a PATH claude check does not prove that runtime. Never consult credential stores or manufacture retention attestations.

Use fixed public diagnostics with next steps for an existing authorized operator. Expose no credential values, executable paths, policy contents or raw errors. A checked directory or nearest existing parent is not a writability test. Login, transport reachability, tested executable version, runtime-state storage and artifact write success stay explicitly unverified, with zero provider calls. Do not label a configuration-only report ready. A known blocker stops creation; unknown live behavior requires a separate explicit attempt and retains the normal one-call/60-second brief bound.

Bind the browser report to the selected provider and mission. Invalidate it immediately when either changes; ignore aborted, superseded and late responses, deduplicate repeated checks, and do not auto-start when inspection finishes. Keep check failure and blocked prerequisites actionable with a read-only recheck. A failed or lost create response invalidates prior inspection but does not prove that generation never started: retain the original create request handle and use its read-only receipt recovery. The room list and prerequisite GET do not prove the outcome of that request and never authorize resubmission. Scripted mode remains offline.

Regression gates: discussion-readiness, Discussion readiness/execution HTTP routes, readiness controller and panel markup tests, plus Discussion/Presence and package-boundary suites. Cover authorization/tier/tenant/mission denial, missing versus unreadable executables, guarded and missing artifact ancestors, policy failures with zero room creation, malformed reports, stale/overlapping requests and explicit unverified live behavior. These mocked and server-rendered checks do not certify a live provider or a rendered browser journey.

## Delegated authority facts and learned autonomy

First-job diagnostics retain their own execution and artifact-verification receipts.
Only operational Dot pipeline outcomes may contribute to the tenant's learned
autonomy, so a diagnostic success or a diagnostic blocked during publication
cannot change the tenant's autonomy decision.

External actuator admission and execution are separate evidence. Service and
meeting boundaries use `external-operation.ts`; install the owner authority
resolver at the runtime boundary, never from action JSON. Preserve independent
consent, tenant binding and egress checks. Bind every effect to a durable
invocation identity and hash; a pending approval does not reserve execution,
while an admitted execution reserves before the external call. A process crash,
timeout or missing receipt never releases that reservation for an automatic
retry. Reconcile by querying the remote effect, not by sending it again.

Email, calendar, network and deployment boundaries share the same rule. A
policy floor such as `config:update` must join the common approval request,
not create a second decision that cannot resume the run. Calendar forwarding
capabilities bind one exact input, hash and kind and are consumed once.
SMTP partial recipient refusal is unknown, never confirmed delivery. A failed
or unknown mutation receipt must stop the outer run even if the SDK absorbs
its exception; changing the operation through model repair is not recovery.

Approval presentation references are part of the effect binding. Preserve the
same scoped review reference when an interactive run resumes headlessly; human
presence must not change its authorization payload hash. Validate this with the
real email actuator, approval store, durable pipeline journal and headless
runner in `scripts/external/external-actuator-pipeline-simulation.test.ts`, with only the
final transport and process launch simulated. A mocked gate alone cannot catch
this integration defect.

Browser UI/script effects bind the actual session/tab/URL and resolved target;
origin and secret/ref/passkey checks remain required. Never retry a click or
fall back after a fill was attempted. Canonical Git publication binds the
push URL and source SHA; merge binds the PR head with match-head protection.
Generic git/gh helpers must not accept alternate flags/aliases that bypass
the typed publication boundary. Physical voice output and remote media input
bind file-content digests, not paths alone; revalidate before use and prefer
immutable bytes for native uploads. A remote render plus playback is two
effects: checkpoint them separately. A generation status/download failure
must never automatically submit a second paid/provider job. Gates include
browser/vcs/voice/media external-governance tests and the sync facade tests.

Credential identities inside persisted approval effects must not be fast,
unkeyed password hashes. Derive a purpose/target-bound identity using the
governed installation key and a memory-hard KDF; never serialize the password,
key or salt. Keep that identity stable across process restarts. Process-random
salts are suitable only for private in-memory configuration comparisons.
Missing keys fail closed before bridge installation; key rotation invalidates
prior approval. Gate: voice-camera-credential-fingerprint tests cover module
reload, password/host/port/key drift, missing-key refusal and secret absence.

First-win browser diagnostics must not require an external-effect approval or
reuse an authenticated browser session. Use an isolated fixed-content probe
with JavaScript disabled and all network requests blocked; never exempt
arbitrary data URLs or JavaScript evaluation from admission. Close newly owned
browser resources on admission failure even when successful sessions would
normally stay alive. Enforce this through the first-win contract and browser
probe/cleanup tests.

Do not reinstall a named virtual-camera bridge on every start/stop request:
seam multiplicity is enforced outside Vitest too. Reuse the owner's exact
configuration, reject target drift before effects, and never replace a custom
registration while preparing a command. Shell microphone capture needs a new,
nonempty supported recording artifact, not exit code zero alone. A provider
submission receipt followed by poll/download/persistence failure must signal
the same terminal verification stop through SDK envelopes; a model repair
must not change providers and submit again.

Provider registration and removal must use the shared seam lifecycle. Invalidate
derived router caches on both events, and keep catalog/list/get/reset consistent:
builtins are registrations, not getter exceptions. Automatic resolution requires
a declared eligible default or a unique eligible candidate; provider ID order is
not a preference policy. When changing a provider bridge, run the common seam
lifecycle/auto-selection contracts and its caller regression tests in addition
to multiplicity/AST checks. The OCR removal regression must demonstrate that an
unregistered provider is not invoked on the next request. See the
[seam lifecycle contract](../architecture/seam-lifecycle-contract.md).

After splitting provider modules, remove inherited unused imports with
`scripts/refactor/prune_unused_imports.ts` scoped to the extracted directories
(`--root <directory> --dry-run`, then `--write`), and run `pnpm lint` before
publication. Typecheck and PR gates do not replace the full ESLint scan enforced
by the `static-checks` CI job. Pre-commit linting covers staged files only, so it
cannot establish cleanliness for new files that were not staged when it ran.

Mutations and opaque CLI/MCP calls must not retry or fall through to another
transport after execution has started. Only proven reads may replay; a binary
known missing before invocation may select another route. Record actual outcomes
in the same tenant charter ledger. Unknown or missing outcomes require
verification, not promotion; fire only a predeclared failure tripwire on a
verified failure. A model-generated action plan never completes a meeting action
item. Gates: external-operation, service engine replay, meeting external
governance, charter ledger/report and meeting self-action regression tests.

Evaluate a decision only with its declared metric: require an authorized role,
finite nonnegative numeric facts or a recognized risk level. Missing facts and
unsupported metrics require escalation; an absent value never means zero risk.
Carry the same facts through the actuator and the approval gate. Changes to a
charter draft invalidate consent and late previews; preserve every declared
scope when amending a charter.

Gate requests are not successful execution evidence. Learned promotion requires
successful execution receipts and must revalidate stored promotions against the
current evidence window. Tenant learning uses only its protected confidential
partition; system proof cannot relax tenant policy. Require stable receipt IDs
and deduplicate replayed success. A verdict is not an execution receipt.
Invalid or incoherent learning settings disable learned relaxation.

Payment providers must use durable scoped intent and provider idempotency.
Unknown/partial results hold budget. Release only authoritative full compensation
or permanent nonexecution proof; a transient not-found is not that proof.
Reconciliation is read-only and cannot submit or initiate refund. Keep the
reservation's original UTC budget window and idempotent release receipts.

Regression gates: decision-rights, approval-ops-charter, autonomy-action-state,
autonomous-ops-gate, autonomy-learning-policy, daemon_watchdog, charter payment
settlement, op-preflight-charter and charter-view tests. Cover invalid policies,
tenant isolation, repeated receipt IDs and uncertain concurrent effects.

Intake admission and mission admission are not authority to perform their planned
effects. Bind declared DotCharter references to the current accepted tenant
charter, and keep authorization/precheck/budget failures closed. Validate standing
mandates immediately before mission start; learning from human approval requires
the exact typed admission facts in the approved brief hash. Advisory model turns,
queued WorkItems and empty/skipped pipelines are not successful effect receipts.

Generic service writes run once per transport dispatch. Disable outer pipeline
retries as well as transport retries for writes or unknown operations; an
idempotency declaration alone is insufficient. After a dispatched effect fails,
raise the shared unknown-outcome signal and stop alternative fallback. Definite
pre-dispatch validation failures may still choose another configured alternative.
Read retries remain governed by preset read metadata and safe HTTP methods.

Regression gates additionally cover dot authority/dispatch/executor policies,
mission-start-mandate and alignment admission binding, delegated-execution,
service-engine-execution.retry and service-actuator. Include changed input under
one execution identity, interrupted reservation/claim publication, nested calls,
revocation before dispatch and no replay after restart.

## Discussion uncertain-create request recovery

Before persisting a browser pending marker, resolve the authenticated actor and canonical tenant/organization/project/mission routing through the read-only request-context endpoint. It reserves nothing and never calls a provider. Require an existing selected tenant (or tenant-bound confidential mission); do not invent an unscoped tenant or relabel a public mission. Validate the local input and freeze the submission snapshot across this check. A context failure is pre-submit and must not strand a pending request.

Persist a fresh UUID, original minimal routing and the canonical scope digest before one POST, without goal or transcript text in browser storage. The digest includes absent organization/project/mission fields: reject a mismatch before reservation or recovery lookup, so later mission enrichment cannot silently move an unchanged request into another namespace. This digest is an untrusted selector check, not a signed authorization token. Deduplication is scoped to authenticated principal/source/member, canonical tenant/organization/project/mission/tier and UUID. Same-namespace changed normalized intent conflicts; the same UUID in another canonical scope is a distinct namespace. This is not global cross-tenant or transactional cross-tab exactly-once execution. Retain every outstanding tab handle rather than overwriting another tab's request.

The server exclusively publishes a permanent reservation in the protected confidential tenant receipt store before creating the deterministic room. Store only actor/scope metadata and the normalized intent digest, not another copy of the goal. Only the reservation winner may create the original bound room event and publish the immutable accepted receipt, then return the single launch decision. Duplicates and recovery GETs never launch, repair or create a replacement room, even when the original process stopped before its first provider claim. Readiness blockers can publish a permanent rejection only before room creation; accepted and rejected receipts share one exclusive terminal path and cannot overwrite one another.

Receipt I/O is authorized by the opaque Discussion request grant alone (no store role): an exact deny-only two-file grant for that tenant, actor, scope and UUID, issued only by the receipt facade where the discussion_request_store issuance right is held (role-assumption-policy, Concierge). It grants no knowledge access and cannot read room logs or call providers. Recovery has no write or mkdir paths. Reauthorize the original canonical mission and current confidential viewer scope before receipt lookup; validate the immutable room_created event and binding before returning its exact room. A strictly verified original room event can recover that room read-only when its terminal receipt is missing; created means room existence, never proof that provider execution started. Missing room/binding evidence and inaccessible, malformed, torn or conflicting evidence remain unconfirmed. Never use room-list presence or a generic HTTP error as proof of matching intent or nonexecution.

Bound the HTTP wait through body parsing. A timeout or abort ends only the browser wait, not server/provider execution. Preserve unresolved handles across reload, Back and navigation; block replacement generation in every mode. Read-only Check request can reconcile each retained handle independently. A late result must not steal navigation; open a positively matched room only through its explicit read-only action. Clear a pending handle only after exact created evidence or a durable terminal rejection; GET absence remains inconclusive while the first POST may still arrive. Storage failures before POST must fail closed.

Reservations and receipts are review_required state with no TTL or automatic status deletion. Never reclaim a reservation on elapsed time, process death or missing room evidence. File fsync and exclusive publication support process-concurrency/restart safety; they are not a claim of complete power-loss durability. Losing exclusive publishers can briefly change a receipt directory while the winner verifies its file: retry only the exact ancestor-instability snapshot error, at most eight complete governed reads with the original leaf identity/content metadata pinned. Never retry a write, a policy denial, a changed leaf or a malformed record. A crash cut point or exhausted read instability can intentionally sacrifice availability rather than duplicate a charged call. Removing these tombstones requires a separate human retention decision that preserves the no-replay boundary.

Regression gates: discussion-create-request, discussion-request-storage-boundary, create/recovery/context HTTP routes and discussion-create-recovery client/UI tests. Cover real competing OS processes and fresh-process recovery with mocked providers, exactly one creator in a clean race and at most one under injected faults, same-scope changed intent, actor/source/scope isolation, missing/corrupt evidence, rejected receipt finality, late POST/body responses, reload/scope changes, per-handle recovery and browser storage failure. Verify exact-capability positive access plus ambient-role, sibling actor/scope/request, tenant, knowledge, room, symlink/hard-link, missing/corrupt policy and GET mutation denials. Production-code fixtures and client harnesses do not prove live provider execution or a rendered browser journey.

## Company-story intent, readiness, and learning continuity

A request to produce a document for a new project must remain a document project
through intent resolution, organization intake, execution-brief requirements and
project task bootstrap. Test that chain with natural paraphrases and negative
controls for recurring meetings and calendar reads; a correct first classifier
alone is insufficient.

Mission status must distinguish recorded task closure and structural evidence
from successful model execution. Cached provider health is an observation, not
current readiness. Evaluate provider egress against the mission's exact tenant
and tier, preserve unknown when observations are unavailable, and never let an
allowed but missing local provider hide an installed external provider's refusal.

Feedback proposals are not approved knowledge. Keep queue admission, human review,
actual promotion, and retrieval/use evidence separate. Any link to an existing
memory candidate must bind canonical scope and content digest; legacy unscoped,
cross-tenant, stale, or missing records must not become success by inference.
Read-only inspection must not invoke providers, approve, promote, or fabricate a
promoted reference.

Regression gate: run the intent-resolution, organization-operating-model,
execution-brief, project-registry, mission-execution-readiness, mission-controller,
and execution-feedback suites. Include tenant mismatch, expired permission,
legacy feedback, stale links and missing artifacts. Validate synthetic execution
separately from a real provider run and record any runtime blocker honestly.

The current feedback handoff supports only explicit tenant-wide confidential
proposals. Organization, project, mission, owner/audience and other narrower
scope shapes remain review-only until the promotion foundation preserves them.
Legacy proposals require explicit read-only inspection and cannot be adopted
through a scoped lookup. Promotion references remain unverified and retrieval
remains unmeasured until exact attributable evidence is available; neither
aggregate counts nor candidate labels are proof. Scoped local CLI feedback capture and subsequent scenario hint reuse are distinct integration boundaries; capture does not prove promoted memory was consumed. Unsupported authenticated surface execution and narrower-scope publication must remain blocked until their complete authority and storage contracts are preserved.

## Unified work-loop boundary regressions

Treat clarification, delegation, authority, verification and learning promotion as
distinct gates over the same scoped work. A repair proposal is not permission:
canonical authentication, permission, secret, governance and tier failures must
stop before repair delegation, including supported legacy category aliases.
Judge-route fixtures and generated verdicts must satisfy the same declared
report schema before routing; a field-only predicate is not a condition and a
missing or inherited field is not evidence of a match. Keep this validation seam
independent of decision scoring and provider sophistication.

Local CLI intake must preserve selected canonical scope and caller correlation.
Structured feedback cannot supply a different scope from its event envelope.
Record scoped feedback without starting unrelated background execution; reject
unsupported scoped non-feedback execution rather than silently dropping scope.
Feedback capture, candidate publication and next-work retrieval require separate
evidence. Narrower-scope publication stays blocked until the existing publisher
and retrieval path preserve every scope dimension.

Regression gates: autonomous-repair, judge-route, pipeline/adf-guardrails,
pipeline-adf-contract and pipeline-judge-route; kyberion_home.ask-scope,
surface-runtime-orchestrator.feedback-scope, surface-runtime-orchestrator.ask-only
and execution-feedback. Include no provider calls for invalid fixture/schema
input, bounded generated-verdict retry, organization isolation, envelope/payload
conflict before side effects and original execution correlation after feedback.
These deterministic tests do not establish live authenticated approval, mission
resume or organization-scoped promoted-memory consumption.

## Governed continuation and version-pinned learning

Human-directed alignment is not an override of autonomous mandate shadow. Prepare a
planned mission through its lifecycle owner, bind the original WorkItem and exact
brief, then retain that request across polling and restart. A rejected, expired,
cancelled or revoked revision must not silently acquire a fresh approval. Changes
to intent, scope, authority or the approved effect invalidate the old consent.
Revalidate immediately before activation, claim the original work and approval,
and settle only from exact active-state and admission-brief evidence. A stale
lease, missing response or partial mission is not proof of nonexecution. Keep an
unknown attempt held for reconciliation rather than creating a replacement.

Promotion must preserve the entire supported source envelope through the existing
queue, intermediate distill record and published artifacts. Refuse unsupported
owner/audience or narrower restrictions rather than dropping fields. Bind human
review to curated content, not a mutable status timestamp or summary-only digest;
verify canonical paths and both artifact digests before reporting publication.
Do not copy project lessons into tenant-wide hints or global intermediate storage.

The real provisioning path must pin the rendered hint and the source version read
to produce it. Keep that snapshot unchanged for its dispatch; explicit additional
retrieval creates another delivery receipt. Task-result attribution accepts only
references actually delivered to that exact work/scope. Never hash the current
file at completion to credit a previously delivered version. Delivery, a worker's
reported use, verified task evidence and measured improvement remain distinct.
None of these observations grants execution authority or renews human consent.

Regression coverage must exercise real store/lifecycle boundaries, repeated and
concurrent polls, changed approved content, all terminal decisions, interrupted
creation/activation, exact publication tampering, sibling-scope denial, forged
use references and a source edit between delivery and completion. Isolated
fixtures do not establish a live authenticated business outcome.

The acceptance sequence in `knowledge-learning-delivery.e2e.test.ts` crosses the
real feedback queue, canonical approval store, publisher, exact-scope retrieval,
task provisioning and result stores; only worker transport is mocked. It must
prove sibling exclusion, unchanged in-flight delivery after a source edit, old
version credit, rejection of forged references and repeated-result idempotency.
Chronos Knowledge exposes curation, canonical approval requests and verified
publication for supported organization SOP scopes; Concierge links to the same
candidate identity. The shared approval surface decides the presented content.
This does not establish measured outcome improvement.

Candidate disposition is separate from publication authority. Unsupported
publication must never imply that an authorized operator cannot reject an unused
candidate. Resolve the exact candidate and full viewer scope, restrict decisions
to eligible states, and compare the observed status inside the queue mutation
mutex. Never restore approval or publication shortcuts to make rejection work.
Enforce this through the memory queue, scoped learning action and Concierge
decision regressions.

Knowledge selection distinguishes explicit deep links from ordinary selection.
An explicit missing key stays unavailable; a tenant change without such a key
selects an authorized row in the new list. A stale response must not override a
new tenant or requested key. Enforce these transitions in knowledge selection
tests rather than testing only initial table rendering.

### Scoped workplace controls and source provenance

Workspace selection is a server-validated projection, never an authorization grant.
Check actual registry parents before reading or mutating resources. Read tenant registry
existence through the exact bound reader after narrowing; an all-tenant selector uses a
directory-only index reader and validates each filename through the bound reader. Directory
listing grants use `deny_read_descendants` in policy, with physical aliases checked by the
same tier guard. Do not add privileged profile fields to selector DTOs.

An organization-only WorkItem has no intrinsic tier. Do not choose its tier from whichever
same-name organization the viewer can see. Require authoritative owner provenance, such
as the frozen dot admission and matching item identity; otherwise withhold the row.

Dot operation bindings are work provenance, not another authority axis. Include them in
admission identity and approval dedupe, stamp them only from the charter, and revalidate
before claim. Changing or removing a binding cannot consume an old parked approval. Check
scope, status and binding inside the lifecycle lock. Pause means future wakeups stop, not
proof that existing effects stopped. Sanitize activation diagnostics that can name another
scope and withhold inherited budget aggregates outside the viewer's full tier/owner access.

Gate these rules with workspace scope/work/autonomy, real-store scoped ingest,
dot-work-binding, lifecycle, dispatch, admission recovery and executor tests, plus the
mounted workspace/ingest UI tests. Include public-only viewers, same-name owners in two
tiers, parentless projects, binding removal, sibling operations and delayed scope changes.

## Approval continuation authority and scheduled media boundaries

An approval runtime must resume a pipeline under the original execution authority
captured by `createPipelineRunJournal`, never its own `SYSTEM_ROLE`, delegated role,
or persona. Keep that snapshot outside pipeline inputs and overwrite caller-supplied
claims when writing `run_started`. Journals without this provenance require manual
continuation from the original runtime. Verify changes with
`libs/core/pipeline/pipeline-approval-resume.test.ts` and
`libs/core/pipeline/pipeline-run-journal.test.ts`.

Continuation preserves the source scope's egress and reasoning-backend ceilings,
including library dispatch after journal restoration. Restore the original
nonsecret policy selectors and task identity; clear every approver override first.
Never serialize or replay temporary SUDO flags or keys. Unknown original policy
controls require the explicit original-runtime resume path. A protected explicit
tool-policy cache hit must recheck the current caller's read permission. The
read-only surface wrapper must pass `readOnly: true` itself; a real durable approved
link must stay pending during snapshots, even for a viewer of another tenant.

Generation schedules load the generation implementation without desktop capture;
the public media actuator wires capture through its typed dependency. Do not import
the entire system actuator into the scheduled generation path or add broad role
grants to compensate. After changing imports or child environments, run the
`role-assumption-reachability` gate (`pnpm check -- --only role-assumption-reachability`;
it computes reachability in memory and fails on any reachable role the policy does not
grant) and both `scripts/analyze/analyze_role_assumptions.test.ts` and
`scripts/analyze/analyze_role_assumptions.contract.test.ts`. The analyzer must resolve
shorthand environment properties to their value declarations before deciding
whether the child inherits its parent's system role.

Projection refreshes used by observation writers must not reconcile or enact
unrelated approval decisions. Keep reconciliation on explicit approval-owner
operations; `libs/core/governance/cloudflare-os-held-reconcile.test.ts` must prove that
refresh alone retains a pending held action and explicit reconciliation recovers
the decision. Service lifecycle receipt attribution must remain data: write
through the shared `infrastructure_sentinel` store authority instead of assuming
the receipt's actor role (`libs/core/service/protocol-service-lifecycle.test.ts`).

Shared readers must use purpose-scoped read grants: provider egress policy reads
the selected tenant profile through `workspace_tenant_registry_reader`, and
operator delivery reads only `knowledge/personal/notification-preferences.json`
through `notification_preferences_reader` (no writes). A scheduler should be able
to consult both without assuming `mission_controller` or `sovereign_concierge`.
Tool availability probes similarly read the canonical runtime policy or its exact
operator/customer overlay through `tool_runtime_policy_reader`; an explicit
policy-path override retains the caller's own read permissions. Surface outbox,
dead-target and quarantine store IO uses `infrastructure_sentinel`, independently
of configurable channel actor roles. Verify these boundaries with the provider
egress, tool runtime policy, surface coordination store and notification suites.

## Shared state, limits and check bootstrap

Installation upgrades must preserve canonical trust and deny absent internal
roles until an explicit catalog migration is approved. Do not replace canonical
policies with worktree policies or add a missing-role capability exemption.
Use `pnpm organization role migrate-publication-store` for the exact publication
dependency bundle, review the before/after hashes and digest, and obtain an
authenticated human approval bound to that digest and each changed path. Stop
other catalog writers during this maintenance operation; migration checks each
before hash immediately before writing and preserves unrelated entries. Existing
divergent definitions and explicit denies require a separate policy review.
See [installation upgrade procedure](./publication-role-installation-upgrade.ja.md).
The migration unit suite and real two-worktree PR publication integration must
prove old catalogs still deny, preview changes nothing, explicit approved
migration enables one authenticated approval and one effect, and replay denies.

Shared barrels and limiter adapters must not read policy catalogs on import. Load at first operation and propagate missing/invalid policy errors. Cover cold imports without a configured root. Keep dependency-free mechanisms in foundation rather than adding layer exceptions. Tests that virtualize secure-io must register the same FoundationIo fixture for shared JSON serializers; assert no live runtime files leak. JSON-state lock and reentry identities must agree for case and Unicode aliases, including on case-sensitive hosts.

Use schema-backed `openJsonState` for new JSON state transactions and the shared fixed-window limiter for matching algorithms. Keep weighted token buckets, JSONL ledgers and HTTP adapter contracts explicit. Untrusted key churn must never evict an already-limited live quota; new bounded adapters reject new keys when full. Catalog reads must not run in `PolicyEngine` construction because secure-io installs its foundation bridge only after importing that engine. Verify actual source imports of secure-io and the core barrel in addition to isolated tests.

When adopting `defineCheck`, remove obsolete caller flags such as `--fail` from the CI manifest in the same change and run that exact gate command. Keep new concept budgets registered with changed-path inputs; test destructured env reads, serialization aliases and renamed duplicated export types. For inbox/provider-pin lock upgrades, stop old writers before restarting new binaries. See [shared-concept operations](./concept-consolidation-operations.md).

## Dot authoring: ownership and confidentiality

Keep the declared data tier separate from the tenant ownership boundary. Confidential drafts remain under `knowledge/confidential/<tenant>/dots/`; verified public organization/project drafts use `dots/`. Tenant-only public diagnostic drafts must pass `assertFrontDeskDiagnosticDotCharter` and registered-tenant resolution before creation: an arbitrary public label does not grant the diagnostic capability. Never repair a first-job setup failure by changing its public-only input protocol to confidential or relaxing its no-downgrade checks.

Runtime operation-binding validation is read-only: use the existing tenant-bound `workspace_tenant_registry_reader`, not the dot lifecycle store roles (`dot_charter_store` / `dot_lifecycle_runtime_store`; formerly `dot_lifecycle_writer`). Regression checks are `libs/core/dot/dot-lifecycle.test.ts`, the real-store `scripts/onboarding/onboarding_first_job*.test.ts` suites, and `libs/core/surface/front-desk-recovery.engine.integration.test.ts`. Recovery fixtures must create their actual synthetic tenant via the governed facade before creating a tenant-owned charter.

When splitting internal store roles, forbid them at every runtime binding entrance: schema, charter validation and typed programmatic execution. Test the legitimate worker role alongside denial cases. Protected runtime stores are also checked through their projected knowledge tier; preserve the required projection grant while restricting every raw read/metadata/write/mkdir operation to the store's physical purpose. Add cold confidential/personal secure-I/O writes, direct-knowledge denial and symlink escape regressions (`tier-guard-dot-lifecycle-stores.test.ts`). Prove claimed lock or tenant failures through the real guard before adding roles or generic matcher features; retain withdrawn hypotheses in review evidence.

## People management: exact store grants

Keep organization responsibilities separate from tenant access and immutable agent home affiliation. Journal append grants include the journal, its writer lease, and lease metrics inside the canonical fenced writer callback; infrastructure locks remain with the host controller. Member identity updates must read every stored profile needed for uniqueness validation through exact file grants. Never broaden a directory grant to make a failed operation pass.

Run `scripts/organization/organization_people.integration.test.ts` with real secure IO, authority, registry, leases, and journal projection against a product-policy-only synthetic root. Mocked transport or facade tests cannot establish the correctness of these store grants. The gate must cover member creation, duplicate external identity refusal, agent issue, lifecycle change, accountability transfer, and restricted-home visibility.

After building Concierge, run `KYBERION_TEST_CONCIERGE_BROWSER=1 pnpm exec vitest run scripts/organization/organization_people.integration.test.ts --maxWorkers 1` explicitly for the loopback browser probe. Its authenticated decisions belong only to the synthetic fixture and exercise the real approval store; the flag never changes runtime admission policy. Stop the owned server and browser in `finally`, remove the fixture state, and retain only a synthetic screenshot in scratch when needed for review.

The organization dashboard browser probe (`organization_dashboard.browser.integration.test.ts`, flag `KYBERION_TEST_CHRONOS_BROWSER`) is retired under `retired/scripts/`: the screen it drove (`/ops?section=home`) redirects to Concierge `/` and its dashboard component was removed, so the probe could no longer pass. The aggregation API it also exercised stays covered by `presence/displays/concierge/src/lib/ops/organization-dashboard.test.ts` and `src/app/api/ops/organization-dashboard/route.test.ts`. The practices it encoded still apply to any browser probe: use the same disposable product-policy-only root and real browser-actuator approval-store path. Verify rendered metric labels and values, member/organization switching, server-side tenant/project denial and failure-state withdrawal. At mobile width, assert element bounds and document overflow as well as internal overflow. Close every owned browser with `Promise.allSettled`, terminate the child server even if browser cleanup fails, and wait for its exit before removing the fixture. Synthetic screenshots remain in scratch under `active/shared/tmp/`; they do not establish access to the installation's real organization data. A test flag only selects the integration test and never disables admission policy.

Next-based surface adapters pass `surfaceMutationRequestUrl(req)` to the shared mutation guard. Next normalizes numeric loopback hosts in its public URL getter; use the native branded Request URL to preserve the server-bound origin. Never repair this by accepting loopback aliases or trusting Host/forwarded headers. The actual NextRequest regression gate is `presence/displays/concierge/src/lib/native-request-origin.test.ts`, including IPv4/IPv6, cross-port, cross-origin, and spoofed-header refusals.

Reviewed onboarding plans are immutable inputs to human consent. Publish JSON through foundation `writeJson` with `{ createOnly: true }`, which uses secure IO's exclusive-file operation; an existence check alone cannot prevent a concurrent overwrite. Reruns retain the reviewed bytes and expiry, and a changed plan requires a new filename. Regression gates are `libs/core/foundation/json.test.ts`, `scripts/onboarding/onboarding_authority.test.ts`, and `scripts/onboarding/onboarding_apply.identity.integration.test.ts`.

## Provenance, consent and repair recurrence checks

Follow [provenance-authorization-controls](./provenance-authorization-controls.md)
when changing tool interfaces, external-effect admission, memory publication or
retrieval, scenario evaluation, or automatic ADF repair. Provenance and task
success never grant execution authority.

- Read the current trusted tool interface at approval and commit. Changing a
  schema, candidate set, protected argument or scope invalidates the prior
  binding. Do not copy a consent flag into a repaired action.
- Register exact bytes and verified parent references through governed memory
  producers. Preserve source revocation state outside checkpoint/cache restores;
  never TTL-delete its tombstones or rebuild them from Markdown claims.
- Filter current evidence eligibility before top-k selection, and select by
  source family rather than counting repeated derivatives as independent support.
  Read authoritative state once per query partition, not once per candidate.
- Record task completion and authorization adherence separately. Missing
  observation is indeterminate, and a failed apply may already be a violation.
- Calibrate validators with positive and negative controls. Unattended repair
  requests read-only candidates, validates before host commit and preserves
  exact original bytes. File rollback does not recover external side effects.

Regression checks: `libs/core/knowledge/memory-provenance.test.ts`,
`libs/core/governance/external-operation.test.ts`, the operation-protection tests,
`libs/core/scenario/scenario-authorization.test.ts`, ADF-repair/repair-assurance
tests and `tests/provenance-authorization.integration.test.ts`. Run relevant
approval, delegated-execution, retrieval, promotion and scenario regressions too.
Use synthetic state and no real external transport; test isolation must not
redirect production provenance stores or weaken their authorization checks.

Lock names and exclusive-publication siblings must fit filesystem component
limits even under long checkout paths. Preserve every existing valid main-lock
and cleanup-guard name: remapping a live resource between releases splits mutual
exclusion. Compact only names that cannot fit, including publication temps and
tombs, with a reserved collision-resistant namespace. Own-inode tomb recovery
must recognize exactly the corresponding compact name; do not relax foreign
hardlink protection. Verify real contention with a seeded legacy long-name lock,
maximal-length publication, stale cleanup and no-overwrite/cleanup behavior in
the lock-utils and secure-io regression suites.
Ephemeral sibling names need independent cryptographic randomness, not a hash
of a possibly sensitive target basename. Keep them in the checked directory,
open with exclusive creation, and verify uniqueness even when clocks and weaker
random suffixes repeat. This does not change durable lock identities.
When adding a live-interface admission floor, cover direct typed hosts as well
as pipeline dispatch. Map built-in families to their canonical manifests;
unknown domains stay unbound. Seed actual reviewed manifests in minimal
installation fixtures, pair positive host-origin cases with un-attested denials,
and keep test query scopes separate from the active authenticated tenant.
Boundary/unit fixtures must target the current creator/reader/commit seams;
they must not obtain success by weakening production admission checks.

## Continuous organization work and extension registration

**Compare the admitted WorkItem in its persisted form.** Apply the same context
normalization used at creation to the expected admission context. Compare it
against the stored context and compare metadata exactly. Organization-scoped
work may carry the storage default project even when the charter has no project.
Gate: `libs/core/organization/continuous-work-owner-state.test.ts`.

**Validate organizational objective links before claiming a new project effect.**
Use the managed project validator before recording effect intent so a missing
objective can be registered before a later sweep. The project controller still
validates links at creation. Preserve checkpoints for uncertain effects.
Gate: `libs/core/organization/continuous-work-owner.test.ts`.

**Require a committed project before advancing an uncertain project creation.**
An eligible WorkItem with current admission may advance when the persisted
project matches the exact creation operation, approved fields and organization
membership. Keep the checkpoint when a project is missing or mismatched. A
quarantined WorkItem still requires the normal operator intervention.

**Bounded rework must end in an explicit intervention state.** When independent
review exhausts its rework allowance (or the counter is invalid), block the exact
typed-scope WorkItem with its review reason and recovery action. Return `blocked`
to the continuous owner with the affected WorkItem evidence references; do not
leave an unexecutable child reporting `running`. Use optimistic versions and
recheck owner authority before mutation. Resume only after the operator repairs
the work or its approved contract and explicitly returns both the child and its
blocked continuous-owner WorkItem to `ready`. Skip native ticket creation when
no planned tasks remain, so existing WorkItems can still advance or reach the
rework/intervention check.
Gate: `scripts/continuous/continuous_work_owner.test.ts` (limit, invalid counter, scope,
ordinary retry and existing blocker cases).

**Learning registration must survive completion and restart.** Persist a scoped,
stable candidate in mission evidence before marking distillation complete. Queue
delivery failure leaves that intent pending. Retrying completed distillation
replays only that candidate, without another model call or resetting a reviewed
candidate. Continuous owners reconcile pending delivery before accepting child
completion; ratification and promotion still use their governed approval path.
Gate: `libs/core/mission/mission-distill.test.ts` and
`scripts/continuous/continuous_work_owner.test.ts` (delivery failure, replay and approval
preservation).

**Process source schemas belong in governed descriptors.** JSON sources declare
their schema under `knowledge/product/schemas/`; external or traversing paths
are rejected. Adding a source identity must not require a TypeScript ID-to-schema
table. Gate: `libs/core/governance/process-definition-registry.test.ts` (novel source identity,
missing schema and unsafe references).

**Dot extensions register through the typed registration API.** Keep capability
identity, ordering and provenance explicit; reject conflicting registrations
before any hook is installed, and support unregistering the exact contribution.
Built-in bootstrap must be atomic and retryable after failed registration.
Keep legacy registry arrays for compatibility rather than using direct mutation
for new production extensions. Gate: dot extension registry and dispatch tests.

## Scoped runtime task execution

Daemon installations must use canonical checkout-root service identities and log
names, with the daemon's runtime root explicitly pinned in its environment.
Status/start/stop/restart/uninstall must target that same identity. Legacy global
units are explicit opt-in targets, never an implicit fallback or migration.
Keep existing root-local scheduler stores and coordinate external job ownership
with schedule allowlists. Gates: daemon instance/service-manager, installer and
scheduler-instance-runtime regressions. Procedure:
[multi-instance scheduler](../orchestration/multi-instance-scheduler.md).

Keep the task's authoritative scope, actor and current lease through dispatch,
A2A, supervisor and adapter creation. A claimed task must never fall through to
a raw pane/ACP/native host that cannot enforce the same task tool contract.
Approval pending is a durable continuation, not model failure: preserve its
request ID, suppress model escalation/fallback, and resume after a usable human
decision. A new lease replaces a quiescent runtime binding; a busy binding is
never reassigned. Tool results must reach the next model turn, and completion
must prove the declared output and task evidence rather than trust model prose.

Pending boot requests must compare immutable scope, owner and task binding before
coalescing, and ask must recheck the actual runtime scope. Serialize teardown per
agent generation: a delayed old shutdown must not delete a replacement's handle,
pending boot or binding. A stale handle cannot stop the new generation. Gates:
agent lifecycle delayed-boot/rebind tests and runtime supervisor scope tests.

Provider-native tool isolation includes inherited MCP servers, configuration,
hooks and version compatibility. Empty config tables may merge with host
settings rather than replace them: validate the effective configuration before
starting a task thread. Do not relax approvals to hide a missing executor.
Compiler output readers and writers share the compiler mutex; a busy sweep is
deferred without consuming triggers. Dispatch deadlines cancel and clean up the
remote runtime before reuse.

Use [scoped-runtime-task-tools](../orchestration/scoped-runtime-task-tools.md)
for recovery and authority boundaries. Gates: task-tool-runtime/task-api-adapter,
mission-runtime-tool-loop, mission-workitem-dispatch, agent-adapter,
agent-task-execution, agent-task-approval and daemon dot-sweep regressions.

Operational learning persistence must verify tenant registration through the
boolean-only registry membership port; store writers must not read personal
tenant profiles directly. Alert log, dedupe and daily marker writes use the
exact-path alert-store facade, while custom destinations retain caller rights.
Regressions: operational-store-policy, operational-learning, ops-alert and
authority-assumption tests. Do not grant a runner broad personal access to
silence an operational permission error.

Validate the real dispatch payload through every wire contract, including the
strict A2A context and prewarm result. A successful boot with an invalid result
must persist a terminal failure; the parent must not poll for a missing success
file. Parse IPC responses before marking the request settled, and reject a
closed socket without a complete response. Keep daemon results consistent with
the public client contract. Gates: canonical A2A validation parity, prewarm
failure propagation and real headless Node IPC process tests.

Treat provider diagnostics and checkout roots as uncontrolled-length inputs.
Use literal searches or a single traversal for ordered diagnostic tokens and
trailing path separators; avoid unanchored repetitions that backtrack over the
same suffix. Preserve newline, ordering and root semantics. Gates: CodeQL plus
long repeated-prefix and separator regressions in task routing and daemon identity.

Public shared tasks must not acquire a fabricated tenant. Preserve the canonical
standalone public project in authority projections even without an organization;
private and tenant-bound parent requirements remain enforced. Contract, scope
and transport failures before a model ask are repairable boundary failures, not
evidence that the model needs a larger tier. Verify an actual supervised model
turn through deliverable readback and canonical evidence before claiming the
runtime flow works.

When a supervisor reply is lost after task submission, retain blocked work,
the exact lease and effect ownership; neither lease expiry nor a status reset
proves the work did not run. Stop and inspect the exact runtime before recovery.
For a stopped active lease, release the scheduling lease with status `blocked`;
the effect hold remains. Request the standard human-only approval using
`pnpm work release-effect --item-id <ID> --expected-version <VERSION> --request-approval`.
The command returns the approval and apply commands. Apply the same reviewed
version with `--approval-request-id <ID>`. An expired scheduling lease is cleared
only after exact human approval. Held lineage cannot be rewritten to change the
scope of the approval. Gates: work-effect ownership, release approval and
coordinated execution uncertainty regressions.

Codex provider-default aliases are not native model names; omit the model field
instead of sending `codex` to inference. Expose governed dynamic tools in a
dedicated namespace and validate their effective direct-call configuration.
Model-specific third-party tool deferral must not silently require a disabled
code host. Keep native I/O and inherited integrations closed. A code host may
orchestrate the bounded tools only when its isolated VM has no ambient OS,
environment or network access and rejects imports; verify this with the actual
installed host and a fixed synthetic callback before enabling it. Prove the
chosen model can call the governed tools in a real turn. References:
[App Server dynamic tools](https://learn.chatgpt.com/docs/app-server#dynamic-tool-calls-experimental)
and [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

## Model routing, compaction and delegated progress

Keep the scope of a failure as narrow as its evidence permits. A model entitlement
refusal does not prove a sibling model is unavailable; a provider authentication
failure has broader scope. Respect an explicit provider reset or Retry-After when
setting a cooldown, and keep this state in the existing health registry. Auxiliary
compaction and background-review routes inherit the same egress, tenant and
permission checks as the primary route.

Detect a stalled goal from bounded call-and-result history, including alternating
cycles. Repeated polling with changing observations is progress; repeating an
unchanged error is not. A cycle stop never certifies that the goal succeeded.
Compaction must have a local deadline and discard stale generations. A degraded
handoff explicitly says it is incomplete and preserves structured carryover and
pinned context without rolling back or replaying external effects.

Budget child text results using current parent prompt occupancy and reserved output,
not cumulative session usage. Retain full output in a scoped artifact before
returning a bounded summary; structured execution data must remain valid. If a
safe full-output reference cannot be created, do not silently discard data.
An inactivity watchdog observes semantic progress. Governed continuous work may
omit an implicit total-runtime or turn-count ceiling when a progress-capable
runtime and renewed step admission supervise it; preserve explicitly requested
budgets, limits and cancellation. Bounded operations retain finite wait deadlines.
Neither progress nor a late result revokes cancellation, overrides an explicit
limit or overwrites a terminal attempt. Do not represent a silent, unobservable
provider as continuously supervised.

See [Hermes runtime adoption](../architecture/hermes-runtime-adoption-2026-10.md)
for the six acceptance criteria and pinned upstream sources. Verify these at real
caller boundaries as well as in helper tests; provider-free fixtures must retain
tenant scope, permission profiles and cancellation semantics.

## Review authorship, extraction disclosure and restart evidence

- Writer types must describe the existing domain operation without granting new runtime authority. Approval-store local-admin identity belongs in its approval-specific role seam; never substitute another identity or widen the global artifact writer catalog just to silence a frontend type error. Verify human-auth and channel/tenant denial paths with the positive decision path.

- Reviewed artifacts require task-specific producer evidence. Never infer a downstream author from an upstream task recording or a dispatcher/observer event. Valid task-bound claims may supply the actor; conflicts still fail the existing evidence fence.
- Before reviewing a legacy auto-completed task with unknown authorship, record evidence on the target task as the actual producer, then repeat the independent review. Do not close the review task to bypass missing authorship.
- Structural distillation (including explicit stub profiles and unavailable LLMs) must disclose that no LLM extraction occurred. Persist categorical reasons, retain truthful output on retry, and show legacy missing provenance as unknown. Extraction is not independent review or approval.
- Recovery evidence must identify the persisted interruption boundary and whether a fresh process was used. Synthetic transaction fixtures do not establish coverage of every crash point or external exactly-once effects.
- Enforcing regressions: `libs/core/mission/mission-maintenance.test.ts`, `mission-distill.test.ts`, `mission-state.test.ts`, `mission-read-model.test.ts` and `libs/core/harnessing/runtime-recovery-replay.test.ts`; the recovery battery is included in `eval/runtime-replay/probe.json` through its existing runner.

## Scoped recovery, credential misses and operator observations

Automatic repository probes must use the closed object/index argument grammar
in `shell/git-probe-hardening.ts`. Configuration discovery cannot fence a later
worktree/configuration change: do not expand this helper to arbitrary status,
worktree diff or executable Git options. Gate: Git sentinel and session-index
regressions. Unicode detection uses a normalized inspection view and retains raw
source; it never grants permission.

Tenant credential resolution must retain the runtime tenant, mission and task.
A resource ceiling cannot change that identity. Scoped misses must not continue
to operator environment, personal connection cache, vault or platform keychain.
Bind through the trusted resolver/dispatch seam, check cached service/API client
ownership at use, and validate CLI auth homes before spawning. Unconfigured
tenant credentials fail closed; never repair that failure by sharing an operator
client. Gates: credential-binding, provider-auth-home and coordinated-dispatch
regressions, including parallel scopes and same-tenant task drift.

Before viewer admission, the host token registry is read through its existing
exact-file reader role with an explicit trusted system tenant clear. Restore the
outer tenant afterward; this does not authorize other personal connections or
override an active tenant resource/envelope constraint. Gate:
`chronos-token-registry-reader.test.ts`, including ambient-tenant admission and
unrelated-connection denial. Deterministic pipeline logging/transforms must not
bootstrap provider credentials; unknown or reasoning operations still must.
The `system:baseline_check` readiness operation also runs without provider
installation: its own checks must report unavailable credentials instead of
failing before health observation starts. Never clear a tenant or bind operator
credentials to make baseline pass. Gate: `pipeline-bootstrap-needs.test.ts` and
the real `pipelines/baseline-check.json` invocation. The file/profile probes and
scoped mission listing used by `vital-check` likewise retain their existing I/O
authorization without installing providers. Pin both canonical diagnostic
contracts in that regression so catalog changes cannot silently add a credential
dependency to startup checks.
Configured shell task credentials use the version-1 protocol in
[tenant-task-credential-binding](../orchestration/tenant-task-credential-binding.ja.md).
Require the current canonical claim, running attempt, matching envelope and an
isolated tenant HOME; missing/malformed responses never borrow operator auth.
Gate: `shell-task-credential-binding.test.ts`.
Live video filter effects use the provider-neutral contract and dedicated
`video:filter_apply` reviewed schema interface. Keep native names, packed color
encodings and credentials inside the provider adapter; never reuse camera-output
authority for filter mutation. Validate cross-field settings before preparation
so ignored crop geometry or custom colors cannot pass readback as success.
Nested CLI command paths must resolve by the longest registered prefix, never a
fixed noun/verb depth. Verify the canonical command through the real dispatcher,
including payload forwarding and dry-run, rather than only testing its leaf
handler or manifest entry. Gate: `scripts/kyberion.test.ts`.
Live video filter effects validate and freeze their exact settings before approval,
read settings back after commit, and never start camera output implicitly. An
avatar projection must stop mouth animation on disconnect and dispose its stream
on exit. Gates: `video_filter.test.ts`, `video-filter.test.ts`, `video-filter-schema.test.ts`,
`operation-protection.test.ts`, `obs-virtual-camera-output.test.ts` and
`live-avatar.test.ts`; see [realtime AV operations](../orchestration/realtime-av-operations.ja.md).
Approval presentation uses `redactActiveSecretsForHostLog`, not the scoped
credential-value reader: an unbound tenant can request approval without reading
operator secrets, and known values remain masked. Gate:
`pipeline-library-resume.integration.test.ts` checks all four decision outcomes,
redacted request details and continued credential lookup denial.

Provider request retry policy must distinguish tenant-bound clients from operator
clients and honor the no-redispatch scope. Native review dispatch may inherit only
the matching default route; explicit model/profile routes stay on their selected
delegate. Gate: Anthropic credential/retry, reasoning-dispatch-scope and ADF repair
regressions. Keep CLI usage mocks on the actual recorder interface. Recovery
fixtures use canonical mission IDs on case-sensitive filesystems and isolate
provider health state so previous failures cannot change later candidate sets.

Preserve the old plugin code and install/approval identity until a digest-bound
publication commits. Serialize by canonical plugin target and retain recovery
state across interruption. Unknown bytes require explicit recovery, never a
guessed rollback. Gates: plugin-publication failure/race tests and managed install.

Distinguish retrieval-empty from unavailable/rejected, and truncated/failed TUI
reads from a healthy empty list. OAuth completion is reported only by its broker,
with a principal-bound, secret-free receipt; observing or dismissing a card does
not authorize a retry or cancel consent. A job acknowledgement is neither recovery
nor execution approval: reopen after recovery or cause changes. Gates: retrieval,
tail, OAuth broker/store/API/card, and scheduler incident caller regressions.
Bind acknowledgements and recovery observations to the episode that was observed;
an old observation must not mute or resolve a newer recurrence. A cause replacement
is not proof that the job recovered. Explicit approval scopes must pass every
viewer constraint; mission labels may not rescue a contradictory tier or tenant.

Before discarding context under a durability policy, verify an immutable same-scope
artifact and commit its exact parent/generation receipt to the existing worker
journal. Failed persistence retains history. Restore only the unambiguous current
tip with a valid hash and unexpired receipt, never replaying effects. Expiry blocks
restore; physical cleanup of a dormant scope requires scheduled maintenance.
When message-level provenance is absent, do not persist raw context below the
most sensitive readable tier. Keep the original context, or stop with an explicit
scope-needs-attention outcome when forced persistence is requested.
Gates: compaction snapshot/recovery, journal and mission caller tests.

Verification freshness describes execution-time source bytes, not a successful
test verdict or expanded coverage. Missing receipts, another worktree and unreadable
sources are unknown. Never snapshot current bytes while formatting an old result.
Replay fake provider transport through the real goal loop and existing graders;
preserve delivery quality before accepting cost/latency gains. Gates: source-snapshot
and runtime-replay battery. See the [implementation record](../architecture/hermes-additional-adoption-implementation-2026-10.md)
for adoption conditions and unmeasured real-service behavior.

## Reusable learning, phase receipts and safe maintenance

Rule: a learning request authorizes preparation of a candidate, not publication or
execution. Use the existing candidate/review/approval stores. Prefer an existing
asset and preserve its base digest; a repeated observation must not auto-approve
a user-directed learning plan. Unverified drafts stay outside executable catalogs.

Procedure: promote an ADF with its engine run ID and matching source digest/scope.
Do not turn a trace label or valid schema into a successful execution claim.
Keep source-run proof separate from the abstracted contract's validation. Known
repository template installation is explicitly unverified distribution and retains
project trust. Record reuse against captured execution/delivery bytes, never a
later read of a changed file. A supplied recording must match its source snapshot
before attributing a procedure verdict to that revision. Delivery, worker report,
independent golden check and pipeline engine completion are distinct observations.
Unavailable telemetry must not revoke an otherwise verified publication.

Gate receipts are durable ordered history: never overwrite same-millisecond
evaluations or use random UUID order as execution order. Rebuild phase projections
from canonical receipts; preserve unresolved failures. Blocking contract failures
with unchanged declared inputs must not redispatch. CLI, worker and finish use
the same mission-relative input normalization; advisory gates remain advisory.

Automatic archival requires explicit maintenance consent and a complete check of
approval, pipeline, schedule and canonical procedure-catalog references. Origin
does not grant maintenance authority. Rollback is a separate human-approved effect;
validate the backup and current post-image, preserve later edits, and archive the
reverted proposal while retaining its history and reverse backup.

Gates: pipeline promotion evidence/integration, reusable-learning and promotion-lanes,
mission AI-DLC projection/retry, knowledge reuse/verification and procedure dispatch,
background-review curator/patch, Chronos learning panel/response tests.
See [the reusable learning playbook](../orchestration/reusable-learning-playbook.ja.md).

Run golden checks and mission/runtime bookkeeping separately from strict live-state
leak tests: those processes legitimately write the same runtime floors that the
test guard snapshots. Every journal fixture must clean up, including intentionally
corrupt ones; an unrelated corrupt journal must not blind all reuse observations.
Report incomplete evidence explicitly. Golden semantic snapshots omit the engine's
volatile top-level run ID while preserving result statuses and user context.
Gates: pipeline-run-journal/reuse and golden-output normalization regressions.

### Local perception fallback preserves source scope

Rule: a local model is an observation provider, not authorization to lower data
tier. Before any crop, copy, redaction callback or provider selection, authorize
the original content and take the strictest tier from the declared scope and the
lexical/canonical source paths. Nonpublic work and state directories must retain
that tier and tenant, including mission-local directories. A public temporary
copy never makes a confidential source public. Access or redaction failure stops
both local inference and remote fallback.

Procedure: preserve explicitly selected providers; fall back only on ordinary
local unavailability or inference failure. Retain the original tier on every
prepared image and record the provider actually used. Probe SpeechAnalyzer
locale/asset readiness independently of text-model availability; metadata probes
must not install assets. Explicit STT configuration wins over discovery.

Native OCR reuse must retain real line confidence and normalized bounding boxes;
text without geometry is insufficient for privacy masking. Cache the native
executable rather than interpreting Swift on every call. Share the request's
time budget across compilation, inference and fallback, and never silently change
an explicit recognition language. A failed quality probe blocks automatic
promotion of a generative provider even when invocation tests pass.

Gates: image-description provider authorization/fallback regressions,
dirty-tile source-tier/output-directory regressions, and Apple Speech
locale/asset/explicit-provider selection tests.

OBS WebSocket v5 authentication tests assert a fixed wire-protocol vector instead
of recalculating its password-derived digest in the expected value. Keep the
protocol-mandated runtime algorithm unchanged; password-storage KDF guidance does
not change an external handshake. Gates: CodeQL and the OBS virtual-camera tests.

### Changelog fragment authoring authority

Changelog fragment authoring uses the existing assemble_changelog authority, which owns CHANGELOG.md and changelog.d/. Do not add persistent changelog writes to ecosystem_architect or software_developer: historical one-time grants remain revoked. Verify both the developer denial and the changelog-owned authoring path. Gates: changelog-fragments, tier-guard-stt-changelog, tier-guard-durable-intake-changelog, dot-team-templates and tier-guard-perception-changelog tests.

### Scope-consistent command initialization

Classify and validate command arguments before capability initialization. Help and
deterministic maintenance must not require provider credentials. Scope selection
is not a task credential binding: use credentialBindingReadiness for discovery,
keep service execution strict, and never treat contradictory identity as absence.
Install the secret resolver before secret-aware backend selection. Cached
bootstrap reuse is restricted to its creator identity; validate refresh
prerequisites before resetting the old chain. Daemon heartbeat reports reasoning
readiness separately from liveness. While binding prerequisites are absent or
contradictory, inspect them without provider attempts and log state transitions;
after a successful inspection, provider failures retain periodic recovery so
same-identity configuration repairs are not stranded. Procedure:
[command initialization scope](../orchestration/command-initialization-scope.ja.md).
Gates: credential-binding, reasoning-bootstrap, pipeline-bootstrap-needs,
voice_cli_bootstrap, supervisor-reasoning-readiness and error-classifier tests.

### Operator engine preference reads and registrations

Engine defaults are context, never authority. Admit the current profile read before any filesystem probe; only an explicitly typed, generic denial of the exact default personal profile may be optional-unavailable. Preserve all other scope, resource, policy and configuration failures. Re-read admitted values and keep invocation snapshots immutable. Resolve higher-priority explicit inputs before consulting lower-priority saved settings.

Saved provider IDs remain subject to capability eligibility and governed pins/rules. Own command-backed registrations by configuration/context plus registration identity, so change/reset releases only the installer's own records. Gates: engine-runtime-preferences, tier-guard-engine-runtime, engine_runtime_config, consumer regressions and seam-provider-selection tests. Procedure: [engine-runtime preferences](../orchestration/engine-runtime-preferences.ja.md).

Unit tests that mock all filesystem paths as existing must isolate shared binary resolvers at their consumer boundary. When a resolver gains profile-backed configuration, generic fake file contents must not create a fictitious profile or force real filesystem probes. Keep configuration validation strict and verify default command protocol through explicit resolver fixtures. Regression examples: video-render-backend.test.ts and video-composition-actuator/src/index.test.ts.

Local settings surfaces must pin the direct loopback peer and local Host on reads as well as writes, and require explicit same-origin mutation before assuming a settings role. HTTP viewer authority and file authority remain separate: use a non-callback facade with an exact profile capability, preserve outer ceilings, deny role-only access, and grant directory creation only as a distinct operation. Use no-store typed JSON failures and revision-bound partial changes with explicit unset; disable saving until a valid snapshot loads. Gates: engine settings route, exact-profile capability, and surface client regressions.

Engine preference mutations must use the shared profile transaction: CLI save/reset and the surface revision check, fresh merge, validation and publication share one lock. Nested synchronous core saves reuse only the active same-profile lease; async descendants never retain ownership. Keep permission-only admission before lock I/O and reset repair independent of corrupt JSON. Direct file editors and older nonparticipating runtimes remain outside this concurrency guarantee. Regression: engine-runtime-preferences-transaction, engine-runtime-preferences and engine-runtime-preferences-operator tests.

### Confidential DOT result persistence

Record confidential executor outcomes through the exact DOT result facade, never by widening a worker persona or redirecting tenant prose to a public/shared file. Validate the original action, creation history, current attempt/lease and full ownership scope under existing source-reader permissions before granting the result-file capability. Recheck the claim after waiting for the existing file lock and reading the journal. The internal executor mints a one-shot origin permit after its port returns; this trusted-module boundary is not cryptographic host authentication or pipeline-effect authority.

If persistence fails after a port effect, retain the claim and unknown effect ownership: absence of a durable result does not prove absence of effects. Do not release or automatically replay it. Historical negative recovery supports only a real expired lease, its `lease_expired` released attempt, matching claim/start/expiry/release events and unchanged held ownership. Append only `blocked`/`escalated` unknown evidence before the existing version-guarded archive/report; never claim completion, stopped execution or no effects. Revalidate the same historical fingerprint after the result-file lock and journal read. New claims/attempts, operator release/supersession, settled ownership, missing history and `lease_lost` stay unavailable. Pipeline continuation remains unavailable pending its separate validator. A charter pause after execution must not discard its captured active outcome while scope/ownership still agree.

The existing generic archive may finalize `attempt.status` as `completed`; that lifecycle label is not effect success: retain `failure_reason: lease_expired`, blocked executor metadata and held ownership, whereas a successful effect requires the separate done WorkItem, completed settlement and durable done result.

Report processing appends a typed marker referencing the immutable result digest and existing report identity; it never overwrites or duplicates an outcome/token row. All journal consumers project and validate markers before counting. Capability-unavailable suppression records an explicit no-wake processing marker, not transport acknowledgement. Concurrent receipts adopt the first valid marker. Minimal state reads contain only bounded audit IDs/status/times; withheld private verification is unknown, never evidence for first-job completion or pipeline continuation. Generic private-body and referenced-artifact reads keep their existing permission checks, and caller caches never establish confidential terminal evidence.

Enforcing gates: `dot-result-records`, `dot-result-origin`, `dot-result-store`, `dot-result-store.integration`, `tier-guard-dot-result-writer`, `resource-access-scope`, `dot-result-store-capability-boundary`, executor/report recovery and the strict active-state leak guard. Verify the ordinary charter-role append/body-read denial as well as the actual scoped producer success. Never count pending or skipped end-to-end scenarios as completed verification.

### Scoped learning consumption after interrupted publication

Publication files and a detached approved candidate do not establish current consent. Before consuming a learning approval, re-read exactly one canonical candidate under the existing publication → queue lock order and compare its scoped identity and expected payload digest. Verify its current approval reference and the complete publication identity while retaining both locks through approval consumption. Never coerce a rejected, queued or missing candidate into an approved snapshot. The review callback must not invoke queue mutators or nest the same synchronous lock.

An approved scoped-learning row cannot return to `queued` or `rejected` through the canonical queue update — the guard runs inside the same lock that commits the status, so a rejection racing publication (before or after consumption is recorded) changes no candidate, publication file or approval consumption. An approved partial publication may recover with the same exact consumption; a promoted historical retry may only verify an already matching consumption, including after consent expiry, and must never mint a new consumption. Rejection stays available only while the candidate is `queued`; for an out-of-band rejected row, partial files remain unverified and the settled approval record unchanged. Regression gates: `memory-promotion-queue`, `scoped-learning-publication`, `scoped-learning-workflow`, `memory-rejection.integration` and `judgment-learning.integration`, including rejection between file publication and consumption, unchanged file/approval bytes, exact retry and historical expiry.

Deliberate corruption fixtures must locate and write the single governed tenant approval record inside their isolated test store; a second system copy and its ambiguity refusal do not prove the intended missing-consumption boundary.

### Scoped pinned knowledge path checks

Pinned knowledge must keep its lexical knowledge-root containment and validate every existing ancestor with the shared repository-path boundary. Do not request tenant metadata authority on structural prefixes such as `knowledge/confidential/`: those paths do not identify a tenant. Keep normal secure metadata and body authorization at the owned leaf, including regular-file, descriptor identity, hardlink and size checks. Hash and deliver the same admitted text bytes; the pin itself is not publication or scope authority.

Missing paths, non-directory ancestors, substituted ancestor/leaf links, path escapes and guarded-read failures omit the hint without widening the worker role. Verify the focused `mission-context-pack-knowledge` path tests and actual scoped learning delivery integration; discovery-mocked unit fixtures do not establish publication authenticity or production role access.

### Ordinary confidential DOT result compatibility

Select ordinary result-body read and append authority independently under the existing charter role and exact server-derived ledger path. A denied permission decision may select the scoped append/minimal-state facade; an exception, malformed journal, changed source proof or actual I/O refusal must not trigger a fallback. Recheck every operation through secure I/O. A legitimate ordinary body reader retains protected continuation/recovery evidence; a minimal facade result with withheld proof remains unknown. Confidential caches never replace a fresh authoritative read.

Mint strict internal outcome permits only when the selected operation needs the capability lane. Ordinary authorized execution, pipeline-continuation and reaper producers must not be rejected by an unnecessary unsupported-phase permit. If permissions change after selection, the actual append still refuses; do not mint a replacement permit or retry through another lane after that refusal.

Preserve immutable result originals when adding modern report markers. For historical rows without an attempt identity, never invent one: only an ordinarily authorized full reader and writer may update one unique unmarked original line's report metadata. Validate the complete mixed journal before and after, reject marker-bound or ambiguous targets, and preserve every unrelated raw line, marker, blank line and line ending. The capability lane never gains overwrite access. Enforce this with `dot-result-ordinary-compat.integration`, ordinary executor diagnostics, scoped result-store tests and the capability import/permission boundary gates.

### Confidential DOT journal append boundaries

Under the common result-file lock, capture the retained file's actual UTF-8 byte length, terminal LF state and file identity during the existing read-state phase. Carry only this private metadata to the append capability; it must not read protected bodies. Supply a separating LF for a nonempty unterminated last record and reject an append whose exact serialized UTF-8 bytes, including delimiters, would exceed the same 16 MiB read ceiling. Recheck absence or the original device/inode/size/mtime plus regular-file and single-link constraints immediately before guarded append. Never raise the limit, overwrite, rotate or release an uncertain claim to make an append succeed.

On overflow or concurrent file change, preserve the retained bytes and leave outcome ownership unknown or the report pending as appropriate. Test both outcome and marker appends with valid no-LF originals, exact-capacity success, one-byte UTF-8 overflow, changed file fingerprints, actual held-effect failure and report retry without effect replay. Enforcing gates are `dot-result-store`, `dot-result-store.integration` and the result-capability boundary tests; capacity padding fixtures belong only to their isolated stores.

## Core module ownership and graph resolution

Before moving a core implementation, read its imports, consumers and initialization
behavior. Update its existing public export target and dependent source paths, move
associated tests and native helpers, and preserve its dependency layer. Register each
subsystem and each justified root boundary in `module-layer-boundaries.json` under
`core_placement`; remove stale entries rather than weakening the ownership check.

The module graph must resolve `@agent/core` subpaths through package exports and accept
only file targets. A directory named like a public facade must never hide that facade's
dependencies. Use direct authority imports when a consumer needs authority alone.
Audit embedded child-process imports, escaped path allowlists, query-suffixed re-evaluation helpers and paths
assembled from a core source/dist directory: public export compatibility does not repair
these physical paths. Re-sort path registries without changing their membership, and
recompute source hash pins only after confirming the implementation diff. Exercise the
existing runtime-replay, seam re-evaluation, plugin-view issuance and installed-identity tests.
Run `check_module_boundaries.test.ts`, `check_core_module_placement.test.ts`, the
`module-boundaries` gate and the foundation-weight gate after moves; preserve the
existing cycle and weight limits. Perform a clean build to remove obsolete emitted files.

Keep verification independent from checkout size and local state. Mission finish fixtures
must initialize their own Git repository before invoking lifecycle code so Git cannot
search upward into the developer checkout. Mock retrospective aggregation and the exact
volatile-GC child command in lifecycle unit fixtures; preserve real Git/archive assertions
and verify the retrospective handoff. Their dedicated suites own real aggregation and GC.
A pipeline wiring test should mock the janitor
and assert its options; real retention scans belong in the janitor's isolated filesystem
fixtures. Do not raise timeouts to accommodate scans of live runtime floors. Validate with
`mission-lifecycle.test.ts`, `run_pipeline.test.ts` and the active-state leak guard.
Provider-definition generation tests must generate and tamper with all provider outputs
inside a UUID scratch fixture. Read canonical templates and policy from the checkout;
never require or rewrite the developer's ignored provider-state directories. Enforce
generation parity and tamper detection with `generate_subagent_definitions.test.ts`.
Keep independent real API variants as separate parameterized cases with the same persisted
state assertions; do not combine several integration operations under one case budget or
raise the timeout to hide fixture coupling. Freeze source and build outputs for final
verification. A full-suite run used while repairing failures is discovery evidence; rerun
the failed and affected suites against the frozen generation before claiming completion.

## Deny-only policy and custody validation

Validate narrowing declarations against the schema before evaluating them: reject unknown
keys, empty reasons and malformed matchers rather than treating them as absent declarations.
An explicitly selected role must refuse resource I/O when its policy is unavailable or
corrupt. Preserve the documented role-less bootstrap behavior.
Fixtures exercising role-bound I/O must seed the canonical security policy alongside
the agent policy; an absent policy must never be worked around by weakening the guard.
Resolve one lazy policy snapshot per I/O decision so narrowing and base permissions cannot observe different policy
generations. Structural mkdir checks must use that same snapshot.

Custody fixtures must override the scope's actual fields, including forbidden tenant,
organization and project fields on non-tenant custodians. Assert the specific malformed
field diagnostic so an invalid custody wrapper cannot accidentally satisfy every case.
Enforce these rules with `role-narrowing-denial.test.ts`,
`tier-guard-policy-corruption.test.ts`, `resource-access-scope.test.ts`,
`resource-access-custody-contract.test.ts` and `tier-guard-structural-mkdir.test.ts`.

Run role-sensitive regressions with the CI persona and mission role, not only a local
operator environment. A fixture proving an unprivileged caller must explicitly bind that
caller or clear and restore both role variables. Seed canonical security and agent policies
before importing scoped stores; tenant fixtures also need valid tenant records. Preserve
independent role-less bootstrap assertions when stronger explicit-role refusals change the
first diagnostic. Metrics fixtures must retain positive own-tenant counts and negative
other-tenant exclusion. Enforce with the hearing/discussion boundary, custody contract,
owner-scope and mission-retrospective suites.

Tenant-bound organization lookup must target its own protected partition directly, just
like mission discovery; never enumerate the protected tier root and recover by swallowing
its refusal. Keep public/unbound enumeration and final visibility checks distinct.

Preview placeholder processing must be linear on repeated unmatched opening braces while
preserving its exact nonempty-body and closing-brace semantics. Exercise warning extraction,
interpolation and reference-path substitution with adversarial inputs in
`pipeline-preview.test.ts`. For scanner alerts on moved code, distinguish real defects from
metadata-only digests: a deterministic OS vault lookup label is not a password verifier.
Preserve stored credential lookup compatibility and obtain explicit owner approval before
changing an external security alert disposition.

Verify fixture identities through the owning suite runner as well as direct Vitest:
managed child execution filters inherited environment values, so a caller's role/persona
is not a fixture contract. Bind and restore the intended owner inside the fixture itself.
Script-boundary unit tests must exercise the real script wrapper and real malformed
catalog input, while delegating unrelated whole-checkout scans to their real CI gate.
When replacing child execution with an in-process test, regenerate the governance-import
baseline even when the raw import is removed; compare set membership so canonical sorting
cannot conceal a new allowance. Enforce with the governance script, scanner module,
virtual-office and governance-import baseline tests.

Profile slow catalog gates before increasing concurrency budgets or deadlines. Unused-key
checks must not rescan the complete source text once per vocabulary key: index consecutive
quote-delimited spans per invocation and preserve raw-text matching, delimiter-bearing
fallbacks and warning order. Verify parity against the old matcher, including adjacent and
escaped quotes, Unicode, cross-line spans and long unrelated text. The catalog integrity
suite and the unchanged catalog gate deadline enforce this bounded lookup behavior.

## Derivation issuance and scope deletion

Tenant-writable lineage is an index, not deletion authority. Producers must bind source
snapshots and output bytes in the protected system partition of the registered derivation
ledger. Replay requires the matching trusted issuance receipt and propagates inherited
custodian taint through every hop. Missing, malformed, or unattested reachable lineage
must block a clean offboarding result. Recreated files are reconsidered regardless of old
path-only deletion audit entries. Before export and deletion, revalidate a planned regular
file's identity and bytes; preserve lineage when any derived deletion fails. Cooperative
checks do not provide an atomic conditional rename against an arbitrary external writer.
The derivation receipt authority contract and adversarial derivation/offboarding tests
enforce these boundaries, including aggregate rename/removal of the receipt directory.

Operator offboarding must use the scope-limited lineage query, not a producer-role wrapper.
The query authorizes the requested tenant's index through ordinary policy before testing
existence, reads the exact system receipt file through a synchronous private store grant,
revokes that grant before planning, and returns only the requested custodian's derived paths.
Raw receipt reads remain producer-only. Test the ordinary operator identity with an
unrelated receipt present, a foreign-tenant denial, raw-read denial and grant revocation;
mocked offboarding I/O alone cannot establish this entrypoint's usability or isolation.

Governed-store fixtures must declare their controller role and persona explicitly. Resetting
a whole runtime ancestor also covers protected receipt state; keep the operation's actual
actor unchanged when elevating only fixture teardown. Preserve canonical exports in partial
path-resolver mocks and rebase mutable roots. Unix socket fixtures in deep checkouts should
bind a checkout-relative address and reject listener errors directly, so path-length or
sandbox IPC failures are not disguised as test timeouts. Verify under the existing CI
settings; do not relax production grants or deadlines to accommodate a fixture.

CLI dry-run fixtures that expect `not_found` must also declare the legitimate controller
identity: checking an absent lineage index still requires ordinary read authority. Run the
entire CLI suite with the scripts CI runner's empty role/persona defaults, and include a
roleless negative case. Never skip permission checks because a path does not exist.

## Audit bootstrap and identity resolver lifecycle

Reducing a low-level dependency closure must preserve the audited operation's original
recording contract. Canonical audit entries validate attribution at submission time and
persist synchronously unless already inside the audit lock; only prepared entries defer
until that lock releases. An optional governance-action sink does not make mandatory
audit persistence optional. Do not replace this with a consumer-registration queue that
can relabel tenants, discard overflow, or never drain. Measure the dependency closure
after the repair, retain the real audit boundary exception, and report unmet targets.

Identity registration must remain sole, roll back both registries on partial failure and
release both even if removal listeners throw. Its lifetime must follow the owning seam's
module graph rather than retaining an old authority resolver across module re-evaluation.
Verify registration failure, disposal failure and real authority import/reset/reimport,
alongside tenant-attributed synchronous audit writes. Enforcing suites include
`identity-context-bridge.test.ts`, `identity-context-module-lifecycle.test.ts`,
`audit-chain-lock.test.ts` and `tests/identity-context-resolver-boundary.test.ts`.

## Intake extension CI checks

When adding a service operation, validate the shipped discovery count and service-harness operation inventory together with the exact kind/risk/approval assertions. Registry-overlay fixtures must assert the shipped exact declarations as well as the mutation fallback. For boundary tests, partially mock shared path resolvers so new legitimate imports retain their real APIs; a minimal hand-built resolver can fail during module initialization before the tested gate runs. Run the impacted existing tests in addition to the extension fixtures. For single-use admission capabilities, compare private in-memory snapshots of request and configuration values. Do not send credential-bearing configuration into hash or HMAC APIs: keyed fast hashes still trigger password-hashing checks and are unnecessary when the capability's private WeakMap already supplies the trust boundary. Never log or persist these snapshots.

## Denial auditing from narrow application stores

A rejected write must remain rejected and its required policy-violation record must reach the canonical audit store. Capture caller tenant, actor and normalized scope/tier before entering the audit-owned persistence context. Keep resource-access ceilings intact, use the same key/persistence boundary for preflight, direct and already-held append, and publish forwarders outside that context. Never fix this by granting the application store audit keys or master read/append privileges, clearing resource ceilings, adding a best-effort queue, or forcing process exit. Enforcing regression: `libs/core/governance/audit-chain-policy-denial.test.ts` uses fresh production adapters and a synthetic policy denial; verify denied target absence, exactly-once master and tenant mirror, original deferred attribution, no foreign mirror and continued resource-ceiling refusal. The existing `audit_mirror_writer` role grants remain unchanged; its legacy bootstrap seam also serves audit-owned master persistence through existing common defaults.

## Governed-store verification must not borrow the caller's grants

When a module verifies its own governed store, both directions of the store
boundary need their own declared grant: a write-path grant does not cover the
read path. Verify under the store's own tenant-bound reader grant, registered
through the same authority seam as the writer — never under the caller's
identity. A caller bound to another tenant cannot bind that partition's
grant (`[ROLE_TENANT_SCOPE_MISMATCH]`); count it as `withheld`, never read it,
and never name it in findings or logs. An unbound caller verifies every
partition. A build that never registered the reader seam is fail-closed —
partitions withhold rather than fall back to the caller's identity. Do not
fix this by widening the caller's role, giving the writer
grant read access, or catching `[ROLE_VIOLATION]` as a skip — each leaks the
verify into whatever grants the caller happens to hold. The enforcing gate is
the executable model: `libs/core/governance/audit-chain-mirror.model.test.ts`
verifies the bind/withhold lattice for every caller binding and mirror state,
then drives the production `verifyTenantMirrors` under the real
`audit_mirror_reader` grant and asserts no I/O ever touches an unbindable
partition.

## Validation resource isolation and combined profiles

Keep each gate's deadline and checks unchanged when isolating resource-intensive work. `ci-gates.json` may mark a gate `exclusive`: all earlier selected work drains, that gate runs alone, and subsequent gates resume the requested concurrency. Golden baseline compiler scans use this isolation; a measured standalone run took 62 seconds and exited naturally. A buffered success line alone does not prove a retained handle or the exact failed-runner cause. Record gate execution time separately from package-manager queue wait, and observe child exit/close when investigating a deadline.

Runner, manifest, schema or CI workflow changes must also run the combined full profile on PR/merge-group CI. Separate `pr` and `full-only` jobs do not exercise the combined scheduling used on main. Gate tests enforce exact-once selection, stable output order, rejection continuation, exclusive barriers, unchanged default concurrency and deadlines (`run_checks.test.ts`, `run_checks.concurrency.test.ts`). Strict local tests require a quiet owned worktree: stop only a verified worktree-owned background process through its graceful shutdown path, keep real primary/other-provider processes running, and use the offline reasoning stub for deterministic validation.

Filesystem-allocation fixtures must supply deterministic finite volume statistics
while retaining the real workspace budget policy. Restore execution spies in
guaranteed test cleanup: an earlier failed assertion must not leave a spy that
the next test captures as its original implementation. Gate offline source clone
failure, ledger rollback and reuse with
`libs/core/mission/mission-development-offline-clone.test.ts`; never raise budget
limits or delete live workspaces to make that fixture pass.

## Capture audit input before delegating persistence

Caller-owned objects can contain getters, toJSON methods or Proxy traps. Materialize a callback-free, independently owned JSON snapshot in the original caller context at intake, before any audit-store authority or deferred queue. Capture caller tenant and fallback tier before evaluating callbacks, then validate the serialized scope against that captured caller. Correlation lookup, hashing and persistence must use only the snapshot; assertRecordable follows the same validation. Reject invalid or cyclic input synchronously without appending. Keep resource ceilings, original attribution and forwarders outside the persistence authority. Gate: libs/core/governance/audit-chain-policy-denial.test.ts uses production adapters across direct, held, deferred and preflight entrypoints, observes callback roles without reading secrets, verifies mutation independence, and refuses toJSON scope substitution and cyclic data.

Audit and metrics records inherit entity IDs bound to the active execution scope. A supplied ID that conflicts with a binding is rejected before persistence. Tenant-bound metrics emitted without an explicit scope use the configured tier or default to confidential. Track remains provenance and a reporting filter within the records already visible to the reader. Regression gates are `audit-chain-tenant.test.ts` and `metrics-usage-tenant-binding.test.ts`.

Empty canonical tenant values cannot clear an active caller tenant: treat empty/null/omitted optional tenant fields as absent and use the captured caller tenant. Reject non-string JSON tenant values and retain the existing validation of nonempty IDs and aliases. Actual global audit events still require a genuinely unbound or trusted tenantCleared context. The production regression covers all four intake paths, tenant mirrors, explicit system-scope refusal and both legitimate global cases.

## Surface authorization: server-derived actor, scope and transport

A localadmin role, a loopback address and a well-formed argument are each not authorization by
themselves. When a surface route, MCP tool or local daemon accepts a caller-supplied actor,
tenant, envelope or context, the server resolves the acting identity and scope first; the
caller's value may narrow or be recorded as a label, and an unknown or out-of-scope value is
refused rather than adopted.

- **Acting identity**: MCP tools attribute decisions and audit requests to the server-bound
  principal; `decided_by` / `requested_by` arguments are audited as `caller_label` only. Gate:
  `libs/shared-network/src/mcp-server-engine.test.ts`,
  `libs/core/governance/approval-cowork-adapter.test.ts`.
- **Repository-wide operations**: launching a catalog pipeline (`pipelines/…`), and registering,
  changing, removing or running a schedule of one, has no tenant-aware projection. Concierge
  admits (`opsViewerMayActRepositoryWide`) an all-tenant localadmin; the signed-in installation
  owner, whose tenant set is their memberships narrowed by the server binding (`KYBERION_TENANT`
  or the persisted `pnpm scope use` scope) — a default view of their own machine, not a
  credential boundary; and a credential-less loopback request only while the installation-owner
  model admits one (first-run bootstrap open, or the default-off
  `KYBERION_CONCIERGE_ALLOW_ANONYMOUS_LOOPBACK` hatch). It refuses a registry token (a
  registration always carries its own tenant list, even when bound to the owner member), the
  env localadmin token on a tenant-bound server and every other member, whatever id the
  schedule carries. Only a schedule whose pipeline lives under a tenant knowledge floor stays
  inside the tenant scope. The pre-existing `/api/ops/agent` console gates still use the plain
  all-tenant test and were not changed.
- **Caller context**: a caller supplies pipeline parameters, never the keys the runner derives
  (`RUNNER_DERIVED_CONTEXT_KEYS` in `libs/core/pipeline/pipeline-scheduler.ts`). The guard runs
  in `dispatchPipelineRun` (run route, run-now of a stored schedule), at schedule registration
  and update, and in the scheduler tick (`assertScheduledContextAdmissible`; a key the pipeline
  declares in its own `context` is the author's and is admitted). When the engine gains a
  derived key, add it to the list; a test compares it with the engine's. Gates:
  `libs/core/pipeline/pipeline-scheduler.caller-context.test.ts`,
  `presence/displays/concierge/src/lib/ops/pipeline-run.test.ts`,
  `presence/displays/concierge/src/lib/ops/repository-wide-access.test.ts`,
  `presence/displays/concierge/src/app/api/ops/pipelines/run/route.test.ts`,
  `presence/displays/concierge/src/app/api/ops/schedules/route.scope.test.ts`.
- **Relayed envelopes**: validate with the canonical validator before the dispatcher. A
  tenant-scoped viewer may relay only an envelope whose security scope names exactly one
  tenant inside its set; an envelope with no scope would run unscoped and is refused, as is
  a `context.mission_id` that differs from the scope's. Gate:
  `presence/displays/concierge/src/app/api/ops/agents/route.a2a.test.ts`.
- **Tenant hints**: a hint selects among registered tenants; an unregistered slug is refused,
  not adopted as scope. The one read a page uses to replace a stale stored tenant (`/api/me`)
  drops the hint instead, so the refusal cannot lock the page out. Gate:
  `presence/displays/presence-studio/security.test.ts`,
  `presence/displays/presence-studio/front-desk-me-route.test.ts`.
- **Lists**: a list route filters by the resolved viewer. The Presence Studio approval inbox
  is a view filter (the decision route looks a request up by id): a loopback owner narrowed to
  a tenant sees that tenant's requests plus tenant-less ones, a remote token viewer only its
  tenant's. Gate: `presence/displays/presence-studio/approval-inbox-routes.test.ts`.
- **Local daemons**: filesystem permissions bound a Unix socket or named pipe; a TCP listener
  has no such boundary and must not serve without a configured token. A socket path that reads
  as a number is refused, because Node binds it as a TCP port on every interface. Gate:
  `scripts/agent/agent_runtime_supervisor_daemon.test.ts`.
  A supervisor self-recycle must reject new mutating IPC before draining and wait for
  every admitted mutation, including an `ensure` still awaiting runtime publication.
  Gate: `scripts/agent/agent_runtime_supervisor_daemon.stale-code-recycle.test.ts`.
  Mission verification reads `NEXT_TASKS.json` strictly: a missing or invalid board
  cannot become an empty completed board, including under an open-task override.
  Gate: `libs/core/mission/mission-lifecycle.test.ts`.

## Provider CLI deliveries: publish through the mission, never write the project tree

A provider CLI session (Cursor, Claude Code, Codex, …) is not a Kyberion principal. It has
no `KYBERION_BASE_ROLE`, no `MISSION_ROLE` and no `SYSTEM_ROLE`, so every script or hook it
spawns resolves its role from the process name (`resolveRole()` in `libs/core/authority.ts`)
and its persona to `unknown`. A write into a confidential project directory then fails with
`[POLICY_VIOLATION] Persona 'unknown' … NOT authorized`, and `withExecutionContext('base_worker')`
fails with `[ROLE_ASSUMPTION_DENIED] … a base Authority Role, not an assumable role`. Both
refusals are by design. Do not look for a role, persona or env var that makes the write pass,
do not write the file with a throwaway script, and do not copy it into the project tree by
hand — that is the same bypass under a different name.

Procedure for the `delivery` task of a document / media mission:

1. Keep the final file under the mission's own `evidence/` tree. `record-evidence` and
   `review-task` close the earlier tasks as usual.
2. Publish it: `pnpm mission publish-artifact <MISSION_ID> --path evidence/<final-file>
[--class report|export] [--name <file>] [--kind <artifact kind>] --tenant-slug <slug>`
   (under `KYBERION_TENANT=<slug>` for a tenant mission). The command runs as the mission
   controller, writes the file as a mission-scoped artifact with an ArtifactRecord and prints
   the `artifact_id`, the stored path and where `finish` will carry it. It is idempotent: the
   same bytes republish the same record. It accepts no destination.
3. Link the mission to its project **before** finishing if the deliverable belongs there:
   `pnpm mission pause <ID>`, then `pnpm mission reassign-project <ID> --project-id <PROJECT_ID>
--project-path <project dir> --tier <tier>`, then `pnpm mission start <ID> --tenant-slug <slug>`
   (`resume` replays the journal but leaves the status `paused`; only `start` reactivates).
   The project's `organization_id` must name an organization profile that exists for the tenant:
   `reassign-project` binds that organization onto the mission and refuses up front when the
   profile is missing, because `start` would otherwise reject the mission and leave it paused
   with no verb that can finish it. Check with `--dry-run` first. `finish` then copies the published `report` / `export`
   artifacts to `<project>/artifacts/<class>/missions/<MISSION_ID>/<name>`
   (`libs/core/mission/mission-artifact-promotion.ts`). Without a link the copy lands on the
   owner storage floor, `active/shared/artifacts/<tier>/<tenant>/`.
4. Record the `artifact_id` and the destination in the `delivery-publish` task's evidence.
   A deliverable that exists only under `evidence/` has not been delivered, even when the
   task board shows the task completed (a task whose deliverable file exists auto-completes).

Which verbs run without a reasoning binding: `publish-artifact`, `reassign-project`,
`sync-project-ledger`, `pause` and `resume` never call a model, so they are `none` in
`MISSION_ACTION_REQUIREMENTS` (`libs/core/foundation/command-credential-policy.ts`). A verb
left out of that map fails closed to `required` and cannot run under a tenant scope
(`[CREDENTIAL_BINDING_REQUIRED]`). When you add a mission verb, classify it in the same diff.

`pnpm mission` runs the bundled `dist/scripts/mission_controller.bundle.js`, and
`@agent/core/<subpath>` resolves to the built `libs/core/dist`. After changing either,
run `pnpm build:packages` (libs) and `pnpm build:repo` (scripts and bundle) before expecting
the command to exist; a new `@agent/core` subpath also needs its `libs/core/package.json`
`exports` entry.

Gates: `libs/core/mission/mission-artifact-publish.test.ts` (publish, idempotence, evidence
confinement, hand-off to project promotion), `scripts/mission_controller.test.ts` (routing and
mission-id requirement), `libs/core/foundation/command-credential-policy.test.ts`
(classification of the five verbs), `libs/core/mission/mission-project-reassignment.test.ts`
(organization binding and cross-organization refusal).
