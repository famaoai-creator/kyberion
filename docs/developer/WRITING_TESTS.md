# Writing tests in Kyberion

How to write a test that passes in a fresh clone, on any OS, and never touches the operator's real runtime state. The binding rules live in [kyberion-development-practices §3](../../knowledge/product/governance/kyberion-development-practices.md#3-hermetic-tests--the-machine-is-not-a-fixture). This page shows how to follow them.

## Running tests

```bash
pnpm vitest run libs/core/path/to/thing.test.ts   # one file (fastest loop)
pnpm test -- --suite core                          # a named CI suite: smoke | unit | core | actuators | scripts | integration
pnpm vitest run                                    # everything (slow; see "After a full run")
```

- Tests run in forked workers (`pool: 'forks'`, 4 at a time). Each worker has its own `process.env`, but every worker shares the same checkout on disk.
- The default timeout is 10s locally and 30s on CI. If a test needs more locally, the test is doing too much real work: mock the slow edge rather than raising the timeout.
- **`@agent/core` resolves to `dist/`.** Any import by package name — the test file's own `import … from '@agent/core/…'` or a spawned `node …` child — loads `libs/core/dist`, not your edited source. Run `pnpm --dir libs/core build` (or `pnpm run build:packages`) after changing `libs/core` before you trust the result locally; a stale `dist/` fails tests with confusing module-not-found or outdated behavior. CI builds `dist/` first.

## Where a test may write

`active/` is the operator's **live** runtime tree: missions, delivery outboxes, the audit log and ledger, ops alerts, the inbox, task sessions, work coordination and so on. A test that writes there mixes fixtures into real state. A fixture message in a Telegram outbox can be sent by a running delivery daemon. A fixture event in the audit log becomes "evidence".

Pick the first option that fits:

| You need…                                        | Use                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| A scratch file or directory                      | `pathResolver.sharedTmp('<suite>-<pid>/…')`, removed in `afterEach`/`afterAll`           |
| To exercise a store (outbox, audit, sessions, …) | The store's own API, or `pathResolver.shared('…')` for the path — the sandbox handles it |
| A whole isolated repository root                 | A fixture root: temp dir + `KYBERION_ROOT`, then import the module once in `beforeAll`   |
| A fixture mission                                | A fixture root, or clean up the mission directory in `afterAll` (see below)              |

### The Vitest sandbox (`vitest-live`)

Under Vitest, `path-resolver` maps the live operational subtrees into `active/shared/runtime/vitest-live/pool-<n>/`. The full list is `VITEST_LIVE_SUBTREES` in [`libs/core/path-resolver.ts`](../../libs/core/path-resolver.ts). The mapping applies to `pathResolver.shared()`, `resolve()` and `rootResolve()`, and therefore to every `secure-io` call, for reads and writes alike. Code under test still round-trips through the same API, so most tests need nothing special.

Three rules keep you on the sandbox:

1. **Build paths with `pathResolver`, never `path.join(root, 'active/…')`.** A hand-built path skips the remap. Production code that takes an injectable `rootDir` should wrap the result in `pathResolver.vitestLivePath(...)`, as `task-session.ts` and `work-coordination.ts` do. A fixture `rootDir` passes through unchanged.
2. **Assert the store's sub-path, not the `active/` prefix.**

   ```ts
   // ✗ breaks under the sandbox, and pins an implementation detail
   expect(path).toContain('/active/shared/coordination/channels/slack/outbox/');
   // ✓
   expect(path).toContain('/coordination/channels/slack/outbox/');
   ```

3. **Do not read or seed live paths with raw `fs`.** `fs.existsSync(path.join(cwd, 'active/…'))` looks at the live tree while the code wrote to the sandbox. Use the same `pathResolver` path the code uses:

   ```ts
   // ✗ checks (and its rmSync cleanup deletes) the operator's real directory
   const DIR = path.resolve(process.cwd(), 'active/shared/runtime/feedback-loop/hints');
   // ✓ the sandboxed directory under Vitest
   const DIR = pathResolver.shared('runtime/feedback-loop/hints');
   ```

The sandbox is skipped when the project root is not the checkout that contains the code (a fixture `KYBERION_ROOT`). Fixture roots are already isolated, and a parent test and the child it spawns always agree.

### Fixture roots

Use a fixture root when the code under test reads repository data you want to control: schemas, governance JSON, a tenant registry.

Set the environment first, then import the module once per file in `beforeAll`. `path-resolver` reads `KYBERION_ROOT` at import time, and each test file already starts with a fresh module registry. Reset per-test state through the module's own reset hooks in `beforeEach`, not by re-importing:

```ts
let thing: typeof import('./thing.js');

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kyberion-thing-'));
  fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{}'); // marks it as a project root
  // copy only the knowledge/ files the module needs
  process.env.KYBERION_ROOT = tmpRoot;
  thing = await import('./thing.js'); // after KYBERION_ROOT is set
});
beforeEach(() => {
  thing.resetThingCacheForTests(); // the module's own reset hook
  // rewrite the fixture files the test reads
});
afterAll(() => {
  delete process.env.KYBERION_ROOT;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
```

Do not call `vi.resetModules()` and re-import the secure-io / tier-guard / authority stack in every test. Each re-import repeats that stack's module initialisation, and the pattern has crashed macOS Vitest workers ([operations-hygiene-runbook §5](../../knowledge/product/governance/operations-hygiene-runbook.md#5-tests-pollution-and-host-dependencies)). Use `vi.resetModules()` only when a test needs a fresh instance, for example after `vi.doMock`.

Import a heavy stack (the mission worker, `@agent/core`) in `beforeAll` with an explicit hook timeout, for example `beforeAll(async () => { await import('./mission-orchestration-worker.js'); }, 60_000)`. Its one-time load then does not count against the first test's 10s budget.

Accepted uses of `vi.resetModules()`:

- **Once in `beforeAll`, when a static top-level import already bound `path-resolver`** before `KYBERION_ROOT` was stubbed (`scripts/onboarding/onboarding_first_job*.test.ts`, `scripts/front_desk_execution_step.test.ts`). This works only when the static import did not load the authority stack. Process-global singletons, such as the policy engine (`Symbol.for` on `globalThis`), survive the reset and keep the repository root, so writes under the fixture root fail closed with `Policy engine has no loaded policies`. In that case remove the static `@agent/core` imports instead (`scripts/org.test.ts`).
- **Only inside the tests that `vi.doMock`.** Drop the mocked graph again afterwards (`viewer-context.test.ts` in both presence displays). If the module that imports the mocked dependency is not loaded yet, skip the reset: `vi.doMock` applies to its first import. A second module generation re-registers process-global hooks, such as the execution-scope role validator, and later tests in the file see them (`chronos-token-registry-reader.test.ts`).
- **Per test, when the module keeps module-level caches that have no reset hook** and each test feeds different fixture data (`libs/core/authority/authority.branch.test.ts`, whose storage stack is mocked).

`libs/core/event/stimuli-journal-rotation-role.test.ts` and `scripts/virtual/virtual_office.test.ts` are working examples.

### Tests that time out only under load

The machine running your tests is often busy with other suites and agents. A test that passes alone and times out under load usually does real work it does not need ([operations-hygiene-runbook §5](../../knowledge/product/governance/operations-hygiene-runbook.md#5-tests-pollution-and-host-dependencies) has the measurement procedure):

- **Call scripts in process.** Import the script once in `beforeAll` and call its exported `main(argv, print)` or render function (`scripts/org.test.ts`, `tests/mission-orchestration-dashboard-contract.test.ts`). A child `node` process costs seconds of start-up per call. Keep a child only when the CLI process is the subject, as in `tests/a2a-lifecycle.test.ts`. That suite passes `KYBERION_REASONING_BACKEND=stub` and an explicit, measured `timeoutMs`.
- **Mock the edge that does the work.** A mocked transport does not stop a helper from spawning `mission_controller` or probing host CLIs (`tests/best-of-n-judge.test.ts`).
- **Settle what a timed-out test started.** Vitest does not cancel a timed-out test, so its async work runs into the next test. Track the promises a test starts and `await Promise.allSettled(...)` them in `afterEach` before cleanup.
- **Keep per-test mocks away from cached catalogs.** A mock that answers "this file does not exist" for one artifact must not answer the registry loader too. Otherwise the result depends on which test loaded the registry first (`libs/actuators/media-generation-actuator/src/index.test.ts`).
- **Check order independence.** Run the file with `--sequence.shuffle --sequence.seed=222` (and a few other seeds).

### Fixture missions in the live tree

If a test must create a mission under the real `active/missions/`, remove it, and restore any env it set:

```ts
it('records task details', async (ctx) => {
  const previousRole = process.env.MISSION_ROLE;
  process.env.MISSION_ROLE = 'mission_controller';
  const missionPath = pathResolver.missionDir('MSN-MY-FIXTURE', 'public');
  ctx.onTestFinished(() => {
    safeRmSync(missionPath, { recursive: true, force: true });
    if (previousRole === undefined) delete process.env.MISSION_ROLE;
    else process.env.MISSION_ROLE = previousRole;
  });
  // …
});
```

Leftover fixture missions show up in `pnpm mission list` and in mission hygiene for every operator who ran the tests.

## Other gates that exist for tests

- **Approvals** go to `active/shared/runtime/vitest-approvals/run-<id>/pool-<n>/` (`approvalStoreRoots()`; `<id>` is a per-run nonce, so concurrent runs in one checkout stay apart). Files that run one after another in a pool share that directory, so a record one file leaves behind is read by whichever file the scheduler runs next. Clear every channel your file writes in `afterEach`, and assert only on the records your test created (for an append-only log, the entries after the length you read before acting). `tests/vitest-approval-store-guard.ts` clears the pool store around every file and names a file that left records behind; under `KYBERION_TEST_LEAK_STRICT=1` (CI) that fails the file unless it is on the shrink-only `tests/fixtures/approval-store-leftover-baseline.json`.
- **Operator notifications** are suppressed under Vitest. A delivery suite opts back in with `KYBERION_ALLOW_TEST_NOTIFICATIONS=1`.
- **Traces** are not persisted under Vitest unless the caller passes a `dir` or sets `KYBERION_TRACE_TEST_PERSIST=1`.
- **Child processes** inherit `VITEST` / `VITEST_POOL_ID` (`SAFE_EXEC_ENV_ALLOWLIST`, `CHILD_PROCESS_ENV_KEYS`), so a script spawned by a test uses the same sandbox.
- **Network egress** to anything but localhost is rejected by `tests/vitest-network-guard.ts` (explicit `host:port` exceptions go in `KYBERION_VITEST_NETWORK_ALLOWLIST`); mock remote clients instead.
- **Locks** (`active/shared/runtime/locks`) are not sandboxed: many suites partially mock `path-resolver`, and lock files are short-lived. A test that holds a lock on purpose (a timeout scenario) must `releaseLock` it in `afterAll`.

## Things a test may not depend on

These are covered in detail in development practices §3:

- **An onboarded profile:** seed `my-identity.json`, `my-vision.md` and `agent-identity.json` under a fixture knowledge root.
- **Installed provider CLIs:** seed `active/shared/runtime/provider-cache.json`, and don't call `refreshProviderDiscoveryCache()` afterwards.
- **Leftovers from earlier runs or `/tmp`:** create what the flow validates.
- **The calendar:** use `vi.useFakeTimers({ now, toFake: ['Date'] })` for the whole flow.
- **Host binaries** (`sqlite3`, LibreOffice, CJK fonts): a test that needs one must skip or mock when it is absent. Otherwise it fails on minimal machines and CI images. Gate on the probe of the module that owns the dependency, so the test skips exactly when the code would fail: `it.skipIf(!probeHistorySearchBackend().available)` (sqlite3 with FTS5 trigram), `it.skipIf(!pickCjkFontSource())` (CJK font), `describe.skipIf(!detectRasterCapabilities().hasPdfRaster)` (poppler). CI installs these, so the tests still run there.

Smell test: _would this pass in a fresh clone, on a different OS, on the first run?_

## Registration ceremonies

Some gates fail when a test adds something new:

- A new **direct `node:fs` import** (test setup files, guards): add the file to `tests/fixtures/governance-import-baseline.json` in the same change.
- A new **`KYBERION_*` variable** read by non-test code: run `pnpm generate:env-registry` and fill in its description. Files under `tests/` are not scanned.

## After a full run

`tests/vitest-active-leak-guard.ts` (a Vitest `globalSetup`) snapshots the live-state roots before the run: `active/` and the gitignored roots outside it (`knowledge/personal/`, `knowledge/confidential/`, `customer/`), which `git status` cannot show. Afterwards it lists every file the run created or grew outside `active/shared/tmp`, `active/shared/cache` and `vitest-*` roots:

```text
[vitest-active-leak-guard] tests wrote 3 file(s) into live state (active/, knowledge/personal/, …) … | evidence: active/shared/tmp/vitest-active-leaks.json
```

Open `active/shared/tmp/vitest-active-leaks.json` to see the files. Fix a leak in one of these ways:

- route the writer through `pathResolver` or `vitestLivePath`;
- add the store's subtree to `VITEST_LIVE_SUBTREES`;
- move the test to a fixture root.

`vitestLivePath` maps `active/` subtrees plus the repo-root stores in `VITEST_LIVE_REPO_SUBTREES` (the `work/metrics/` ledgers). A write to `knowledge/personal/` (for example the tenant registry) or to `customer/` needs a fixture root, a mock, or a skip of that code path under Vitest. Do not sandbox those trees: tier-guard authority depends on the real path.

Set `KYBERION_TEST_LEAK_STRICT=1` to make the run fail on any leak. CI sets it for every workflow that runs Vitest, and `pnpm test -- --suite …` forwards it to the Vitest child. Also check `git status`: tracked files must never change during a test run.

**Runs started by an agent session.** The kyberion-claude-code hooks write to live state in the checkout the agent works in. They keep writing while the agent's own test run is in progress, for example when the agent starts a long run in the background and ends its turn. You do not need to start the run from another cwd. The guard attributes some of these writes and still reports the rest:

| Hook write                                                                                                                                                 | File                                                                             | Guard                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PostToolUse, UserPromptSubmit and Stop audit rows                                                                                                          | `active/shared/logs/audit/audit-<date>.jsonl`                                    | Attributed. The row has `metadata.session_hook`, and its `agentId` and `action` are the hook's.                                                                          |
| The same rows in a tenant-bound session's audit mirror                                                                                                     | `active/shared/runtime/audit-mirror/confidential/<slug>/audit-<date>.jsonl`      | Attributed. The rows are identical to the master chain's.                                                                                                                |
| Stop CLI token-usage row (`metrics.record('claude-code-cli')`, recorded with no scope)                                                                     | `work/metrics/execution-metrics.jsonl`                                           | Attributed. The row has a top-level `session_hook` with event `Stop`, and both `component` and `agent` are `claude-code-cli`.                                            |
| Lock files taken by every audit append and every metrics-ledger append                                                                                     | `active/shared/runtime/locks/`                                                   | Ignored if the lock is gone when the report is written (`transient_locks`). Reported if it still exists.                                                                 |
| Tier-guard denial rows recorded while PreToolUse evaluates a write (`agentId: tier-guard`, `tenant.*` actions)                                             | the same audit daily file                                                        | Reported. Tier-guard records them asynchronously under its own generic agent id, so stamping them would mean a new parameter through tier-guard.                         |
| Hook rows without a host session id (the payload failed to parse, or the host omits `session_id`)                                                          | audit file, metrics ledger                                                       | Reported. These rows have no stamp.                                                                                                                                      |
| Co-session presence, events, leases and delivery receipts (SessionStart, UserPromptSubmit, SessionEnd and PostCompaction, only while a co-session is open) | `active/shared/runtime/co-sessions/`, `active/shared/observability/co-sessions/` | Reported. Presence is folded in place, leases and receipts are rewritten JSON, and the row builders are shared with the operator `co-session` CLI.                       |
| Any appended region above 8 MiB                                                                                                                            | any                                                                              | Reported without being read.                                                                                                                                             |
| A created file, such as a new audit daily file after the UTC date changes, or the first audit file and chain key of a fresh checkout                       | any                                                                              | Reported. If a created audit or audit-mirror file holds only stamped rows, the report lists it under `created_session_hook_only` and the error says so. Rerun the tests. |

How attribution works (`libs/core/provider/session-hook-provenance.ts`):

- The hook writes the stamp only when the payload has a host session id and the process has no test-run marker (`hasTestRunMarker`: `VITEST`, `VITEST_POOL_ID`, `VITEST_WORKER_ID` or `KYBERION_VITEST_RUN_ID`). A test child spawned with `VITEST: ''` still carries the run id, so it does not stamp.
- A child whose env is stripped of every marker, and which runs the hook entry with a session-id payload against the real root, would stamp. Never write a test like that.
- The stamp stores the host session id in the audit row's metadata and in the metrics row. The id was already stored before this change, as the co-session participant id.
- The guard reads only the bytes a file gained during the run while the file keeps its inode. A file replaced during the run (inode change), one that shrank or was rewritten in place, or one deleted mid-run is inspected too: declared daemon-owned stores and byte-identical knowledge-tier rewrites are attributed (below), everything else is reported — a `removed` entry names a live file deleted during the run.
- If every appended row is an attributed hook row, the guard lists the file under `session_hook_appends`.
- Anything else reports the file: one row without the stamp, a stamp on a row the hook does not write, a line that does not parse, or an appended region that does not start at a line boundary.
- `grown_unattributed` in the report gives, per reported file, the reason and the first unattributed line's number within the appended region. It also gives that row's `agentId` and `action`, or its `component`, and never the payload. Use it to tell a known unattributed hook write from a real leak.

Do not copy the stamp into a test fixture to get past the guard. A test that writes to the live audit chain or the metrics ledger is the leak the guard exists to catch.

**Runs on a checkout that also hosts live daemons.** The chronos scheduler, the agent-runtime supervisor and mission workers keep writing while your test run is in progress — a cron delivery on the hour, a process-log line, a heartbeat rewrite. Those rows carry no session-hook stamp, so they used to be reported as leaks. `libs/core/provider/live-runtime-attribution.ts` attributes them instead:

| Live-runtime write                                      | File                                                                                  | Attribution                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger deliveries on a cron boundary                   | `active/shared/runtime/trigger-deliveries.jsonl`                                      | The row is a well-formed delivery and the `claimOwnerPid` it claims is still alive at report time. A test child's row claims a pid that is dead by teardown: reported.                                                                                                      |
| Process-log lines                                       | `active/shared/logs/process/*.log`                                                    | Well-formed log row; `meta.pid` (or `pid`) alive at report time.                                                                                                                                                                                                            |
| Worker-event envelopes (shared and mission-partitioned) | `active/shared/logs/worker-events/**/worker-events-*.jsonl`                           | Well-formed envelope whose `source.trigger_delivery_id` names an idempotency key recorded in the live deliveries journal. An envelope without one, or naming an unknown delivery, is reported.                                                                              |
| Schedule-registry re-saves                              | `active/shared/runtime/pipeline-schedules.json`                                       | Replaced file; the sorted schedule-id set is unchanged. A changed id set is reported.                                                                                                                                                                                       |
| Heartbeats                                              | `active/shared/runtime/heartbeats/*.json`                                             | Replaced file; `daemon_id` + `pid` unchanged and that pid is still alive.                                                                                                                                                                                                   |
| Watchdog run reports                                    | `active/shared/runtime/heartbeats/watchdog-runs/*.json`                               | Replaced file; the `unhealthy`/`confirmed`/`alerted` sets are unchanged. A run that found anomalies is reported.                                                                                                                                                            |
| Dot autonomy state                                      | `active/shared/runtime/dot/*/*/autonomy/*.json`                                       | Replaced file; `dot_id`, `level`, `since`, history length and `last_promotion_check_day` unchanged.                                                                                                                                                                         |
| Dot key-result ledgers                                  | `active/shared/runtime/dot/*/*/kr-ledger.jsonl`                                       | Well-formed KR row and the `dot-<dot_id>` heartbeat the row names is live. A row naming a dot with no live heartbeat is reported.                                                                                                                                           |
| Supervisor decision journal                             | `active/shared/observability/mission-control/agent-runtime-supervisor-events-*.jsonl` | Well-formed `{ts, decision}` row and the `agent-runtime-supervisor-daemon` heartbeat is live.                                                                                                                                                                               |
| Provider session-length trackers                        | `active/shared/runtime/session-length/*.json`                                         | Replaced file; `version` + `session_id` unchanged (the provider host keeps bumping the counters while its session is alive). A changed session id is reported.                                                                                                              |
| Dot signal ledger                                       | `active/shared/runtime/dot-signal-ledger.jsonl`                                       | Well-formed signal row and the `dot-<dot_id>` heartbeat it names is live.                                                                                                                                                                                                   |
| Runtime health samples                                  | `active/shared/runtime/health/*.jsonl`                                                | Well-formed `{timestamp, process_name, rss_mb}` row and the heartbeat for that process name is live (a bare name also matches its `<name>-daemon` heartbeat id).                                                                                                            |
| Audit chain rows                                        | `active/shared/logs/audit/audit-*.jsonl`                                              | A governance row whose `correlationId`, `metadata.delivery_id` or `metadata.idempotency_key` names a delivery in the live journal, or a `surface_runtime` broker-decision row (`provider_selection`, `reasoning_runtime_selection`) while the supervisor heartbeat is live. |
| Provider probe stores                                   | `provider-cache.json`, `provider-capability-registry.json`                            | Replaced file; the provider-id set is unchanged (the supervisor's reasoning-backend probe recomputes them on a TTL). A provider appearing or disappearing is reported.                                                                                                      |
| Knowledge-tier profile and tenant docs                  | `knowledge/personal/**`, `knowledge/confidential/**`                                  | Replaced file whose content is byte-identical to the snapshot's (a periodic profile sync or an editor's atomic save changed nothing). Any content change is reported. Files above 1 MiB keep the plain inode rule.                                                          |

Attributed files are listed under `live_runtime_writes` in the report, not counted as leaks. A created ledger holding only live-runtime rows (a daily rollover) or a declared store first written mid-run (a new daemon's heartbeat) is named under `created_live_runtime_only` — still counted, like `created_session_hook_only`. Anything unrecognized stays reported: attribution fails closed, so a well-formed but unsigned row, a dead claimed pid, or a changed store signature all report the file. A content change with no declared rule — an operator-profile file under `knowledge/personal/` actually _edited_ mid-run, for example — stays reported so a human can tell an operator action from a real leak.
