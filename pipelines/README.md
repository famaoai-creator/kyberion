# Pipelines

## Directory Layout

```
pipelines/
  *.json          ← Kyberion system operation pipelines (self-ops only)
  fragments/      ← Reusable step groups (core:include targets)
  browser/        ← Recording-backed browser procedures (draft; lease-gated by the browser extension)
  config/         ← Config flows (surface-registration, tenant-onboarding, voice-engine-setup)

knowledge/product/pipeline-templates/
                  ← Canonical user-facing pipeline patterns (parameterized, no personal data)
                    Tenants instantiate these into their own namespace before running.
                    See `knowledge/product/pipeline-templates/README.md` for the preflight requirement.
```

**Scope rule:**

- `pipelines/` contains only pipelines that operate Kyberion itself — health checks, self-repair, onboarding, capability assimilation, chaos tests.
- User-facing workflows (voice, meeting, sales, content, etc.) live as **templates** in `knowledge/product/pipeline-templates/`.
- Tenant-specific instantiations go in `knowledge/confidential/{tenant}/pipelines/`; operator-bound instantiations go in `knowledge/personal/pipelines/` (gitignored, per-machine).
- A personal pipeline that declares `schedule` in `knowledge/personal/pipelines/*.json` (direct children only) is picked up by chronos. It runs in a child process under role `chronos_personal_runner` (no tenant binding; the role's grants cover the personal pipeline dir, its runtime allowlist at `knowledge/personal/governance/pipeline-runtime-allowlist.json`, and the volatile layer those pipelines own) and only after an authenticated human approved its current content via `pnpm kyberion project-trust request <path>` → `pnpm kyberion approve <id> project-trust` (any edit invalidates the approval). Schedule ids are namespaced `personal-<id>` so a local file can never shadow a repository schedule.
- A tenant pipeline that declares `schedule` in `knowledge/confidential/{tenant}/pipelines/*.json` (direct children only) is picked up by chronos for **registered, operational** tenants. It runs in a child process bound to that tenant (`KYBERION_TENANT`, `KYBERION_TENANT_SCOPE_REQUIRED=1`, role `chronos_tenant_runner`) and only after an authenticated human approved its current content via `pnpm kyberion project-trust request <path>` → `pnpm kyberion approve <id> project-trust` (any edit invalidates the approval). Symlinked paths are refused. Run-time needs (credential scope, reasoning backend, tenant egress overlay) are declared in the ADF `runtime` block and injected only into that child process, bounded by `{knowledge_root}/governance/pipeline-runtime-allowlist.json`; the daemon needs no `AUTHORIZED_SCOPE`. Details: [tenant-bound-runtime-probing](../knowledge/product/governance/tenant-bound-runtime-probing.md).
- The reviewed classification of every pipeline in `pipelines/` — **audience** (`system` / `organization` /
  `tenant` / `personal` / `product`) and **placement** under this scope rule — lives in
  [pipeline-scope-registry.json](../knowledge/product/governance/pipeline-scope-registry.json)
  (schema: [`pipeline-scope-registry.schema.json`](../knowledge/product/schemas/pipeline-scope-registry.schema.json)).
  It is a documentation/triage aid: the runtime never reads it and no pipeline declares it. Entries are
  removed when their file leaves `pipelines/` (promoted to a template or instantiated under a
  tenant/personal scope), so the registry always describes what physically remains here.

**Workflow composition:**

- A step may select `facets.persona`, `facets.policies`, `facets.instructions`, and `facets.output_contract`.
- A step may declare `reasoning.provider`, `reasoning.profile`, `reasoning.model`, `reasoning.permission_mode`, `reasoning.tags`, and thresholded `reasoning.promotion`.
- Resolution is fail-closed and traceable: environment override → promotion → step declaration → policy routing by step/tag/persona → pipeline default → governed policy. Tenant facets are available only inside a matching non-public tenant scope.
- Validate facet purity with `pnpm check -- --only facet-purity`; validate the complete repository contract with `pnpm run validate`.

**Running a system pipeline:**

```bash
node dist/scripts/run_pipeline.js --input pipelines/<name>.json
# or shortcut:
pnpm pipeline --input pipelines/<name>.json
```

**Running a template directly (dev/testing only):**

```bash
node dist/scripts/run_pipeline.js --input knowledge/product/pipeline-templates/<name>.json
```

**Trust boundary:** only paths under `pipelines/` and
`knowledge/product/pipeline-templates/` are the pre-trust executable surface.
A pipeline anywhere else (e.g. `active/shared/tmp/`) fails with
`[TRUST_REQUIRED]` unless its exact human approval is supplied:
`pnpm kyberion project-trust request <path>` → `pnpm kyberion approve <id> project-trust`
→ `pnpm pipeline --input <path> --project-trust-approval <id>` (edits
invalidate the approval). For discovery/scratch iteration, place the draft
pipeline under `pipelines/` and remove or promote it afterwards — that keeps
ad-hoc runs on the governed surface instead of bypassing trust.

---

## What logic belongs in a pipeline

Pipelines are declarative wiring plus a governance envelope (trace, replay, budgets, guardrails). Keep logic in the layer that owns it (→ [LAYERED_EXECUTION_PLAN](../docs/developer/improvement-plans-archive/2026-07/LAYERED_EXECUTION_PLAN_2026-07-15.ja.md)):

| Belongs in the pipeline                                                                                         | Belongs in a typed actuator op (TypeScript)                                   |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Sequential step wiring, `produces`/`consumes` channels (`sensitive: true` keeps a value out of the run journal) | State-driven loops (repeat until a computed condition, accumulate-and-decide) |
| Data-driven `core:foreach` over a known list                                                                    | Computation, data shaping, sorting/dedup                                      |
| Scenario-level `core:if` (e.g. include a login fragment)                                                        | Result verification ("did the actuator really succeed?")                      |
| Approval gates, budgets, `on_error` strategy                                                                    | Waiting/retry semantics (auto-wait belongs to the op, like browser ops)       |
| Semantic briefs handed to `reasoning:*`/`wisdom:*`                                                              | Anything you are tempted to write inside `core:transform` `script`            |

Rules of thumb:

- `core:transform` is for small glue only. Scripts longer than the governance limit (default 400 chars) trigger the `transform-script-oversized` guardrail warning — move that logic into a typed op with an input/output contract.
- Do not wrap a script with a `system:exec` step just to give it a pipeline name. Expose the script's logic as an actuator op so trace spans, budgets, and error classification reach inside it.
- For visual artifacts (PPTX/doc/video), author semantic content and set `designDefaults` / theme on the protocol — never inline per-element style literals.
- A pipeline that checks something (health, readiness, audits) declares how to read its result with a top-level `outcome` block — `{"from": "<channel>.<field>", "attention": [...], "failed": [...], "summary_from": "<channel>.<field>"}`. Organization operations judge a completed run by that value (see `pipelines/baseline-check.json` and the [operations runbook](../knowledge/product/governance/organization-operations-runbook.md)); without it, finishing every step counts as success. `summary_from` text lands in organization state, so never point it at a `sensitive` channel.

## Scratch first, pipeline on reuse

For discovery work (browser exploration, media generation, PPTX/doc/video/web design), do **not** start inside ADF. Prototype as scratch / semantic brief under `active/shared/tmp/` or mission evidence until the result is accepted, then promote — same shape as the video [`scratch-to-pipeline-video-promotion.md`](../knowledge/product/orchestration/scratch-to-pipeline-video-promotion.md). Promote into `pipelines/` or `knowledge/product/pipeline-templates/` only when reuse, CI/validation, or a publish gate needs it.

## System Pipelines

### Health & Diagnostics

| Pipeline                      | pnpm shortcut                                                                               | Description                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `baseline-check`              | `pnpm pipeline --input pipelines/baseline-check.json`                                       | Session-start health gate. The final log shows the status, failed layer when present, and next operator step.                                                |
| `vcs-development-preflight`   | `pnpm pipeline --input pipelines/vcs-development-preflight.json --context '<context-json>'` | Read-only reconciliation of a prepared WorkItem PR, independent review and server CI; implementation and repairs stay with the mission executor.             |
| `vital-check`                 | `pnpm pipeline vital-check`                                                                 | Core liveness check                                                                                                                                          |
| `system-diagnostics`          | `pnpm pipeline system-diagnostics`                                                          | Detailed system-level diagnostic report                                                                                                                      |
| `full-health-report`          | —                                                                                           | Aggregated health across all surfaces                                                                                                                        |
| `monitor-service-health`      | —                                                                                           | Continuous service health monitor                                                                                                                            |
| `system-upgrade-check`        | `pnpm system:upgrade -- --mode check`                                                       | Detect available system + dependency upgrades                                                                                                                |
| `system-upgrade-execute`      | `pnpm system:upgrade -- --mode execute`                                                     | Apply upgrades interactively                                                                                                                                 |
| `inspect-system-hardware`     | —                                                                                           | Hardware and resource inventory                                                                                                                              |
| `inspect-network-environment` | —                                                                                           | Network topology and connectivity check                                                                                                                      |
| `inspect-workspace-surfaces`  | —                                                                                           | Active surface and channel inventory                                                                                                                         |
| `agent-provider-check`        | —                                                                                           | Verify AI provider availability                                                                                                                              |
| `audit-verify-daily`          | —                                                                                           | Daily audit-chain and system-ledger integrity verification for SA-01. Schedule: `15 4 * * *`.                                                                |
| `health-degradation-watch`    | —                                                                                           | Hourly degradation watch: latency regressions and provider demotions vs governed thresholds; escalates via ops-alert (OP-04 Task 1). Schedule: `30 * * * *`. |
| `dependency-vuln-scan`        | —                                                                                           | Daily dependency vulnerability scan and ledger append for AO-02. Schedule: `0 5 * * *`.                                                                      |
| `tenant-drift-watch`          | —                                                                                           | Daily confidential tenant drift scan using scripts/watch/watch_tenant_drift.ts with alerting enabled. Schedule: `15 5 * * *`.                                |
| `cowork-integration-review`   | —                                                                                           | Cowork Integration Review — checks MCP server reachability, surface outbox health, sync-state freshness, and pending approvals.                              |
| `inspect-mission-inventory`   | —                                                                                           | List the current mission inventory through the mission controller.                                                                                           |

The daily dependency audit retains its diagnostic ledger entry when it examines zero packages. The pipeline reports a failed run, and unresolved counts are omitted for that scan.

### Feedback Loop (Self-Repair)

| Pipeline                        | Description                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `reconcile-config-fallbacks`    | Auto-repair missing knowledge JSON files recorded during config loader fallbacks |
| `reconcile-unclassified-errors` | Write rule-proposal stubs for errors that matched no classification rule         |
| `reconcile-unhandled-intents`   | Write routing proposals for unrouted or unrecognized surface intents             |

### Front-desk Diagnostic Contract

- [front-desk-request-receipt](./front-desk-request-receipt.json): opt-in local diagnostic receipt only. The supervised executor supplies its bound inputs after explicit human approval, then verifies and publishes the artifact. Not a general task executor; do not invoke it with arbitrary caller-supplied paths. Production mapping defaults to empty. See the [bounded execution contract](../docs/developer/improvement-plans-2026-10/FRONT_DESK_DIAGNOSTIC_EXECUTION_2026-10-05.ja.md).

### Onboarding & Provisioning

| Pipeline                         | pnpm shortcut | Description                                                                                                                                   |
| -------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `kyberion-autonomous-onboarding` | —             | LLM-drafted organization profile and interview questions, run by hand (`pnpm pipeline --input pipelines/kyberion-autonomous-onboarding.json`) |
| `launch-first-run-onboarding`    | —             | Interactive first-run setup wizard                                                                                                            |
| `platform-onboarding`            | —             | Organization-integration artifacts: discovery transcript → requirements → design → test plan → task plan                                      |
| `setup-oauth`                    | —             | Interactive pipeline to setup OAuth connection for a specific service                                                                         |

> `pnpm onboarding` is **not** a shortcut for `kyberion-autonomous-onboarding`: it runs the onboarding facade (`scripts/onboarding.ts`, wizard via `onboarding_wizard.ts`). Run the pipeline explicitly with `pnpm pipeline --input pipelines/kyberion-autonomous-onboarding.json`.

### Capability & Knowledge

| Pipeline                        | pnpm shortcut                                                    | Description                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `knowledge-sync`                | `pnpm knowledge:sync`                                            | Alias of `tenant-ingest` (kept for reference stability — pnpm script + MCP allowlist); inlines it via `core:include`                                                                                                                                                                                                                                  |
| `tenant-ingest`                 | `pnpm pipeline --input pipelines/tenant-ingest.json`             | DA-03 incremental ingest sync: `core:foreach` over the `jobs` registry in `knowledge-sync-rules.json` → `ingest:sync_source` (watermark differential listing; advance only on full success, `schedule.cron` daily 02:30 Asia/Tokyo)                                                                                                                   |
| `knowledge-curation-weekly`     | `pnpm pipeline --input pipelines/knowledge-curation-weekly.json` | KP-06 weekly report: scoped low-yield + freshness SLO breaches, two-week `archive_advisory` history, and steward-gated promotion candidates, plus promoted-memory reach (`memory_loop` reachable/tagged/titled counts) and advisory freshness counts for `knowledge/product/evolution/` (`schedule.cron` Sun 03:00 Asia/Tokyo; no automatic archival) |
| `knowledge:scope-reconcile`     | `pnpm knowledge:scope-reconcile`                                 | KO-19 weekly operator report: health, feedback/intent/ledger migration dry-runs, semantic/tier-hygiene checks, tenant weight proposals, and promotion audit continuity; legacy data is never auto-assigned                                                                                                                                            |
| `i18n-drift-audit`              | `pnpm pipeline --input pipelines/i18n-drift-audit.json`          | I18N-08 weekly report: ratchet baseline movement, per-locale translation-coverage regression (alerted via ops-alert), and unused-key accumulation for translation-ops review (not a gate — `pnpm check -- --only i18n` / `pnpm check -- --only catalogs` remain enforcement, `schedule.cron` Mon 08:00 Asia/Tokyo)                                    |
| `first-win-lifecycle-weekly`    | `pnpm check -- --only first-win-lifecycle`                       | LC-17 weekly dry-run: onboarding → organization → project → mission → schedule tick → meaningful hint generation; no state is applied                                                                                                                                                                                                                 |
| `history-search-refresh`        | —                                                                | Refresh the public zero-LLM conversation/mission history index                                                                                                                                                                                                                                                                                        |
| `background-review-curator`     | —                                                                | Archive stale background-review proposals without deleting governed records                                                                                                                                                                                                                                                                           |
| `surface-capability-check`      | —                                                                | Verify the governed surface capability layer and bridge integrations                                                                                                                                                                                                                                                                                  |
| `list-capabilities`             | —                                                                | Enumerate installed actuators and their ops                                                                                                                                                                                                                                                                                                           |
| `assimilate-gateway-capability` | —                                                                | Ingest an external gateway into the capability registry                                                                                                                                                                                                                                                                                               |
| `promote-procedure`             | —                                                                | Pattern A → B 昇格: 記録した手順を ProcedureCatalog に登録し、次回から Pattern B で自動実行できるようにする。入力は scripts/promote/promote_procedure.ts 内部で検証・secure-io 経由で書き込み（shell へ untrusted 値を展開しない）。                                                                                                                  |

### Organization Operations

`continuous-operations.json` provides scoped snapshot analysis and durable episode reconciliation through `core:continuous_operations`, then routes pipeline proposals through dot admission. Both example config and schedule ship disabled; run through a bound organization operation. Setup and recovery: [continuous operations playbook](../knowledge/product/orchestration/continuous-operations-playbook.md).

| Pipeline                        | pnpm shortcut                                                                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization-daily-digest`     | `KYBERION_BASE_ROLE=sovereign pnpm run pipeline -- --input pipelines/organization-daily-digest.json`   | `core:organization_digest` across every organization and tenant (confidential + public): overdue / due-today operations, business-day deadlines, pending decisions, service observation windows, open incidents. Sovereign-only, audited per run; `schedule.cron` daily 08:30 Asia/Tokyo, delivered to Chronos as counts only (the full text stays in each organization's own `digests` artifacts)                                                                                |
| `organization-operation-tick`   | `KYBERION_BASE_ROLE=sovereign pnpm run pipeline -- --input pipelines/organization-operation-tick.json` | `core:organization_operation_tick` (DL-06): runs every due scheduled organization operation across tenant scopes and recovers interrupted runs; sovereign-only, audited. `schedule.cron` `*/15 * * * *`, ships `enabled: false` — opt in per host via `KYBERION_CHRONOS_SCHEDULES=organization-operation-tick`.                                                                                                                                                                   |
| `organization-standup`          | `KYBERION_BASE_ROLE=sovereign pnpm run pipeline -- --input pipelines/organization-standup.json`        | `core:organization_standup` (DL-06): per-organization standup (operation runs, dot work, parked actions, pending decisions, blocked WorkItems, objective movement), filed as a report in the organization's scope and sent to the operator inbox (`decision_digest`). `schedule.cron` `45 8 * * 1-5` Asia/Tokyo, ships `enabled: false` (opt-in by id).                                                                                                                           |
| `organization-retro`            | `KYBERION_BASE_ROLE=sovereign pnpm run pipeline -- --input pipelines/organization-retro.json`          | `core:organization_retro` (DL-06): weekly retro (objective trend, action outcomes, refused/declined actions, incidents, budget pressure), filed per organization and sent to the operator inbox. `schedule.cron` `0 17 * * 5` Asia/Tokyo, ships `enabled: false` (opt-in by id).                                                                                                                                                                                                  |
| `organization-kr-measure`       | `KYBERION_BASE_ROLE=sovereign pnpm run pipeline -- --input pipelines/organization-kr-measure.json`     | `core:organization_kr_measure`: measures every due objective key result across all organizations (confidential + public) into the org-KR ledgers, so `pnpm organization status` reports live progress without a resident dot referencing the objective. Sovereign-only, audited; `schedule.cron` hourly at :10 Asia/Tokyo, ships `enabled: false` (opt-in by id).                                                                                                                 |
| `organization-improvement-scan` | `pnpm run pipeline -- --input pipelines/organization-improvement-scan.json`                            | `core:organization_improvement_scan` (purpose-driven improvement loop): correlates objective/KR progress, dot outcome streaks, operations friction and usage-ledger cost (USD, tokens, models, unattributed share) into a ranked read-only improvement-candidate report; candidates route through existing governed facades, never write state themselves.                                                                                                                        |
| `accountability-report-daily`   | `pnpm run pipeline -- --input pipelines/accountability-report-daily.json`                              | `core:accountability_report`: for every accountability charter in force, what ran inside it, what was held for a decision, budget use, standing tripwires and expiry, sent to the accountable human through operator notifications (same as `approval_inbox charter --send`). Does nothing while no charter is in force; `schedule.cron` daily 08:00 Asia/Tokyo                                                                                                                   |
| `decision-digest`               | `pnpm run pipeline -- --input pipelines/decision-digest.json`                                          | `core:decision_digest`: the operator's "what needs me?" digest (decisions waiting, veto windows about to proceed, autonomous actions, quiet missions) sent through the `decision_digest` route (same as `approval_inbox digest --send`); `schedule.cron` 08:50 and 18:50 Asia/Tokyo                                                                                                                                                                                               |
| `approval-store-hygiene`        | `pnpm run pipeline -- --input pipelines/approval-store-hygiene.json`                                   | `core:approval_store_hygiene`: expires pending approvals nobody will act on so they leave the queue and show up as expired in the digest. Fixture trashing needs the sovereign persona and stays manual; `schedule.cron` daily 04:40 Asia/Tokyo                                                                                                                                                                                                                                   |
| `credential-usage-monthly`      | `pnpm run pipeline -- --input pipelines/credential-usage-monthly.json`                                 | `core:credential_usage_monthly`: month-to-date usage of lent reasoning credentials per borrower tenant and `credential_ref` (tokens, estimated cost); 80% budget notice and 100% stop notice as ops alerts; `schedule.cron` daily 05:10 Asia/Tokyo                                                                                                                                                                                                                                |
| `pr-shadow-observer`            | `pnpm run pipeline -- --input pipelines/pr-shadow-observer.json`                                       | `core:pr_shadow_observe`: shadow mode for pull-request autonomy — records what the autonomy gate would do with each open PR (risk tier, CI, would it auto-merge) and settles PRs that were merged or closed. Read-only toward GitHub (`gh`), never merges or comments; read it with `pnpm kyberion pr shadow-report`. `schedule.cron` every 30 minutes, `enabled: false` (opt-in via `KYBERION_CHRONOS_SCHEDULES=pr-shadow-observer-30min`; needs `gh` authenticated on the host) |
| `action-item-reminders`         | —                                                                                                      | Daily 09:00 JST reminder sweep across all active missions. Schedule: `0 9 * * *`.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `auto-checkpoint`               | —                                                                                                      | Daily automatic checkpoint pass for active missions. Schedule: `45 5 * * *`.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mission-hygiene-weekly`        | —                                                                                                      | Weekly dry-run mission hygiene audit via core:run_mission_hygiene — stuck/abandoned missions, purge preview, and empty mission-dir candidates. Schedule: `0 9 * * 3`.                                                                                                                                                                                                                                                                                                             |
| `sdlc-cycle`                    | —                                                                                                      | E2E-05 Task 4: one-shot SDLC intake — intent → requirements draft → design spec → task plan → NEXT_TASKS.json (worker contract) → test plan.                                                                                                                                                                                                                                                                                                                                      |
| `contract-review`               | moved                                                                                                  | Moved to `knowledge/product/pipeline-templates/contract-review.json` (user-facing deliverable).                                                                                                                                                                                                                                                                                                                                                                                   |

The cadence pipelines above (`organization-operation-tick`, `organization-standup`, `organization-retro`, `organization-kr-measure`) are the **sovereign-only cross-tenant** path for a single operator. For per-tenant operation, prefer the resident-dot cadence: a dot charter with `operations_cadence` (see [`dots/README.md`](../dots/README.md)) has the agent-runtime supervisor run the tick, standup and retro for that charter's own organization as `organization_operator`, bound to its tenant (`dot-org-cadence` step) — no Chronos daemon running as `KYBERION_BASE_ROLE=sovereign` is required.

### Verification

| Pipeline                     | Description                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify-session`             | Verify surface session lifecycle                                                                                                                                                                                                                                                                                      |
| `verify-session-fallback`    | Verify session fallback behaviour                                                                                                                                                                                                                                                                                     |
| `service-lifecycle-smoke`    | Service start/stop/health smoke test                                                                                                                                                                                                                                                                                  |
| `orchestration-jobs`         | Run the `orchestration-config.json` job batch by hand (no schedule is declared)                                                                                                                                                                                                                                       |
| `ai-audit`                   | AI audit test layer (KC-05): fan `tests_ai/*.md` semantic invariants out to the reasoning backend, aggregate `report.json` (run: `pnpm ai-test`; weekly schedule; skips on stub backend)                                                                                                                              |
| `agentic-source-code-review` | Threat-model-first source review: deterministic reconnaissance/rule selection, human approval gate, scoped multi-perspective hypotheses, independent critique, and human-only validation handoff                                                                                                                      |
| `ui-voice-browser-smoke`     | End-to-end smoke test: launches presence-studio, runs voice-hello pipeline, verifies browser session, and checks meeting consent gate.                                                                                                                                                                                |
| `soak-endurance`             | Compressed soak / endurance harness for AO-04 with maintenance pulses, resource trend sampling, and fail-closed regression validation. Schedule: `30 5 * * *`.                                                                                                                                                        |
| `soak-endurance-live`        | Opt-in daily file-growth evidence pulse for OP-04 (`KYBERION_CHRONOS_SCHEDULES=soak-endurance-live-daily`). Resident daemon RSS/heap trends are sampled hourly and alerted by `health-degradation-watch`. Schedule: `30 5 * * *`.                                                                                     |
| `ui-ux-governance-audit`     | Weekly deterministic audit for canonical design tokens and operator-facing UX vocabulary. Schedule: `30 7 * * 1`.                                                                                                                                                                                                     |
| `aws-operations-simulation`  | AWS 運用操作の副作用なし決定的シミュレーション(ドライラン)。変更計画(change-plan)を入力に、terraform plan / aws-cli --dry-run 相当の実行トレース(作成/変更/削除リソース・IAM/権限チェック・影響範囲(blast radius)・切り戻し手順・前提条件の合否)を生成し、実プロビジョニングせずに評価結果を出力する。it-operation... |
| `ce-chronos-perf`            | Weekly browser-dependent CE-08 median-of-repeated-samples FPS and JS heap evidence for Chronos. Schedule: `30 3 * * 1`.                                                                                                                                                                                               |

### Source Engineering

| Pipeline                          | Description                                                                                                                                                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source-to-engineering-artifacts` | Analyze a workspace source tree and emit an evidence-backed design document, test inventory, safe test scenario pipeline, and proposal-only IaC artifacts under governed active storage.                                                                  |
| `document-review`                 | Bounded isolated comprehension review of an explicit document and references; design preset adds readiness and source drift. Returns tier-preserving report in `document_review`; caller persists it with `writeScopedArtifact` under its governed scope. |
| `agentic-source-code-review`      | Generate a threat-model plan first; only after explicit human approval does it run scoped static analysis, multi-perspective hypotheses, and independent critique. PoC and remediation remain human-only.                                                 |

Example:

```bash
pnpm pipeline --input pipelines/source-to-engineering-artifacts.json \
  --context '{"source_root":".","project_id":"repo-audit","target_provider":"aws","output_dir":"active/shared/tmp/source-engineering"}'
```

The generated `source-test-scenarios.json` may be run after review. Tests with a supported framework and no detected network/process/filesystem mutation are `safe_auto`; side-effect tests become `approval_required`, while inferred routes and unknown frameworks remain deferred. The design document includes dependency/import/export signals, and the IR, inventory, scenario, and IaC outputs are schema-validated before writing. IaC output is never an apply operation.

### Scheduled Operations (Backup, Janitor, Volatile Memory)

Routine cron-driven maintenance. Schedules are registered with chronos.

| Pipeline               | Description                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backup-daily`         | Creates an encrypted daily Kyberion state snapshot. Schedule: `15 3 * * *`.                                                                                                                                                                                                                                                                                                                                                    |
| `backup-restore-drill` | Monthly restore drill for OP-02. Restores the latest backup archive into a disposable target and reports whether the archive can be decrypted and extracted. Schedule: `45 3 1 * *`.                                                                                                                                                                                                                                           |
| `ops-health-probe`     | Daily anomaly detection (store overgrowth, alert dominance, uncovered stores) filing deduplicated WorkItems — autonomous improvement loop stage 1+2. Schedule: `45 4 * * *`.                                                                                                                                                                                                                                                   |
| `usage-weekly-report`  | `core:run_usage_weekly_report`: week-over-week system usage counts, long sessions, mission activity, trigger failures with `host_suspended` split out, Dot denials and LLM usage by execution origin. Requires explicit public system scope for audit events. Writes `active/shared/runtime/reports/usage-weekly/usage-weekly-<week>.md` (+ `.json`). Manual `pnpm usage:weekly [-- --week YYYY-MM-DD]`. Schedule `0 8 * * 1`. |

- `knowledge-hygiene-probe.json` — daily autonomous knowledge-hygiene sweep (duplicate/stale/conflicting promotion candidates → findings + org-operations WorkItems)
  | `storage-janitor` | Runs governed TTL cleanup for active/shared/tmp, shared logs, storage floors, legacy data-vault leftovers, and runtime retention directories via libs/core/storage/storage-janitor.ts. Schedule: `30 4 * * *`. |
  | `volatile-gc` | Volatile Knowledge Layer GC — single working-memory:run-gc op that scans all *.volatile.json sidecars, expires ttl/session faces, rolls over daily TODO items, and writes a summary to active/shared/... Schedule: `0 4 * * *`. |
  | `volatile-index` | Volatile Knowledge Layer — regenerates active/INDEX.volatile.{md,json} by scanning all *.volatile.json sidecars. Schedule: `0 5 * * *`. |

`daily-routine` and `weekly-review` (the operator's volatile-layer daily/weekly rituals) moved to `knowledge/product/pipeline-templates/` — instantiate them under `knowledge/personal/pipelines/` to schedule them as personal pipelines (`personal-daily-routine`, `personal-weekly-review`).

### Meeting & Voice

Meeting participation and the voice first-win path (see `docs/user/meeting-facilitator.md`).

| Pipeline                     | Description                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `voice-hello`                | Minimal voice first-win pipeline: check TTS, speak a greeting.                                                                                         |
| `meeting-readiness-next-day` | Evening check of tomorrow's calendar meetings; notifies the operator when one lacks a grant (e.g. `meeting.recording`). Opt-in schedule: `0 18 * * *`. |
| `meeting-readiness-soon`     | Checks meetings starting 60–75 minutes ahead and notifies when one lacks a grant. Opt-in schedule: `*/15 * * * *`.                                     |

User-facing meeting/voice flows now live as templates: `voice-health-check`, `voice-onboarding`, `create-my-avatar`, `meeting-facilitation-workflow`, `meeting-proxy-workflow`, `meeting-watcher`, `meeting-followup`, `meeting-hearing-session`, `meeting-tutor-session` → `knowledge/product/pipeline-templates/`. `meeting-readiness-*` stay here because they are opt-in host readiness checks.

### Media & Reporting

Governed document/deck/video production and executive reporting.

Governed deliverable workflows moved to `knowledge/product/pipeline-templates/`: `campaign-suite`, `ceo-strategic-report`, `executive-narrative-bridge`, `marketing-content`, `trial-narrated-report`, `kyberion-vtuber-narrated-demo`, `media-produce-and-review`, `mv-generate`, `narrated-explainer-video` and the other media demos (`generate-design-system-demo`, `generate-masterclass-pptx`, `kyberion-product-intro` were retired).

### Chaos & Resilience

| Pipeline                  | Description                                                |
| ------------------------- | ---------------------------------------------------------- |
| `chaos-actuator-down`     | Simulate actuator failure; validate fallback               |
| `chaos-network-partition` | Simulate network partition; validate retry/circuit-breaker |
| `chaos-secret-missing`    | Simulate missing secret; validate secret-guard error path  |

### Feature Validation Envelopes

Replayable acceptance runs for one delivered feature slice: each re-runs that slice's targeted
tests and gates in one command (`pnpm pipeline --input pipelines/<id>.json`). CI already runs the
same tests; use an envelope when re-validating the slice after touching it.

| Pipeline                        | Description                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare-os-validation`      | Cloudflare OS control plane (OS-01..15): core control-plane/egress/OAuth tests, service-actuator tests, operator- and computer-surface tests |
| `project-management-validation` | Project control and mission reassignment: project tests, typecheck, package build, Chronos typecheck                                         |
| `media-review-fix-validation`   | Media review gates: compile a canonical brief and fail on unapproved PPTX layout overflow (deterministic, no rendering)                      |
| `soak-restart-e2e`              | AO-04 soak restart: boots a worker, kills it, resumes and checks that state was restored (`core:run_soak_restart_e2e`)                       |

### Media Demos and Production

Media demo/production flows moved to `knowledge/product/pipeline-templates/` (`media-produce-and-review`, `media-*-roundtrip`, `music-video-from-brief*`, `narrated-*`); `generate-design-system-demo`, `generate-masterclass-pptx` and `kyberion-product-intro` were removed. `scripts/kyberion_product_intro_render.ts` still renders the product intro directly.

### Op Entry Points

Minimal runnable pipelines that make an actuator op reachable (OW-05); run them with
`pnpm pipeline --input pipelines/<id>.json`.

| Pipeline                   | Description                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `browser-failure-evidence` | Capture the redacted browser action trail and export a failure-evidence bundle         |
| `incident-review`          | List recorded incident notes and run the SRE root-cause analysis over a failure signal |

| `mission-team-prewarm` | Queue a team prewarm request so a mission's agent runtimes are ready before work starts |
| `mission-team-staff` | Staff a mission's team runtimes through the agent-runtime supervisor and return the plan |
| `open-active-surfaces` | Open one browser tab per running UI surface |
| `terraform-topology-ir` | Parse a Terraform directory into a topology IR for diagramming or review |
| `terraform-asset-inventory` | Classify a Terraform directory into an external asset inventory IR (exposure/services/DNS hints) |
| `external-asset-ledger` | Map an asset inventory onto the external-asset ledger schema (review-pending draft, Phase 2) |
| `exposure-check` | Probe ledger endpoints for external reachability → checks JSON for `security:ledger --record-checks` (Phase 3) |

| `test-inventory-device-pipeline` | Compile a test inventory and app profile into an Android/iOS device pipeline (proposal; run approved) |

---

### Promoted (pipeline:promote)

Pipelines promoted from successful one-off runs (LC-02). Provenance is recorded in each file under `promotion`. Tenant-scoped promotions (`pnpm pipeline:promote --tenant <slug>`) go to `knowledge/confidential/<slug>/pipelines/` with their own README and are never listed here; scratch builders are kept with `pnpm scratch:promote` — see [scratch-tool-promotion-playbook](../knowledge/product/orchestration/scratch-tool-promotion-playbook.md).

Catalog promotion requires `--run <engine-run-id>` and verifies the protected successful run journal, exact source digest and scope. `--draft` instead writes an inert proposal into scoped scratch without publishing a catalog entry. Abstracted pipelines record `verified_source` separately from their later execution outcomes; template installation remains `unverified_template` until verified by a real run.

| Pipeline | pnpm shortcut | Description |
| -------- | ------------- | ----------- |

### Scratch / simulation pipelines

| Pipeline                         | pnpm shortcut                                                                                      | Description                                                                                                                                                                                                                               |
| -------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scratch-repro-mdref`            | `pnpm pipeline --input pipelines/_scratch-repro-mdref.json`                                        | SCRATCH repro: `document_digest` envelope → `write_file` (used to verify the `total_steps` envelope fix). Remove when obsolete.                                                                                                           |
| `scratch-aoi-profile`            | `pnpm pipeline --input pipelines/_scratch-aoi-profile.json`                                        | SCRATCH bizsim: lands the aoi-dynamics organization profile via governed write ops.                                                                                                                                                       |
| `scratch-aoi-tenant-assets`      | `pnpm pipeline --input pipelines/_scratch-aoi-tenant-assets.json`                                  | SCRATCH bizsim: lands aoi-dynamics decision-rights + financial model into tenant scope.                                                                                                                                                   |
| `scratch-aoi-decisions`          | `pnpm pipeline --input pipelines/_scratch-aoi-decisions.json`                                      | SCRATCH bizsim: decision-rights evaluation chain against the aoi-dynamics tenant matrix.                                                                                                                                                  |
| `scratch-bizsim-decisions`       | `pnpm pipeline --input pipelines/_scratch-bizsim-decisions.json`                                   | SCRATCH bizsim: decision-rights evaluation chain (famao-lab, default matrix).                                                                                                                                                             |
| `scratch-bizsim-contract-wisdom` | `pnpm pipeline --input pipelines/_scratch-bizsim-contract-wisdom.json`                             | SCRATCH bizsim: contract digest → wisdom perspective fanout / cross critique.                                                                                                                                                             |
| `scratch-bizsim2-doc-lifecycle`  | `KYBERION_BASE_ROLE=sovereign pnpm pipeline --input pipelines/_scratch-bizsim2-doc-lifecycle.json` | SCRATCH bizsim2: data-model-driven document lifecycle — invoice brief → layout-rendered PDF (standard + compact) → `register_artifact` → `pdf_extract` → `pdf_text_edit` → re-render → decision gate → evidence (aoi-dynamics org scope). |
| `scratch-bizsim2-idempotency`    | `KYBERION_BASE_ROLE=sovereign pnpm pipeline --input pipelines/_scratch-bizsim2-idempotency.json`   | SCRATCH bizsim2: `register_artifact` `if_exists: reuse` idempotency probe (stable source registered twice, second is reused without a new index entry).                                                                                   |

## Fragments (`pipelines/fragments/`)

Step-group building blocks consumed via `core:include`. Fragments contain no personal data and are safe to compose into any pipeline or template.

```json
{ "op": "core:include", "params": { "fragment": "fragments/provider-preflight.json" } }
```

See `pipelines/fragments/` for the full catalog and [`fragments/README.md`](./fragments/README.md) for composition rules.

`fragments/app-screenshot.json` accepts `application` and `window_title`
for window-scoped evidence on Windows and macOS. Its `screenshot_path`
channel supplies the redacted image to the next verification step.

`fragments/mission-bootstrap.json` requires a caller-supplied `mission_id`.
For confidential work, supply a registered `tenant_slug` or run in a bound
tenant scope. Organization and managed project IDs can be supplied through the
fragment's execution context.

---

## Pipeline Templates (`knowledge/product/pipeline-templates/`)

Canonical user-facing pipeline patterns. These are parameterized (use `{{params.*}}` placeholders) and contain no hardcoded personal data.

**Instantiate a template for your tenant:**

1. Copy the template to `knowledge/confidential/{tenant}/pipelines/{name}.json`
2. Fill in tenant-specific params (endpoints, persona, credentials via `secret:`)
3. Run from the tenant path

Templates cover: voice setup, meeting facilitation, sales workflows, content generation, code review, deployment, analysis, and more. See `knowledge/product/pipeline-templates/` for the full list.

For cross-tool office work, use `productivity-task-orchestration.json` after creating a plan with `pnpm kyberion task plan`. The template is dry-run only: it creates a review package and receipt but performs no calendar write, meeting participation, email send, browser action, payment, or network request.

---

## Op Syntax Reference

Every step `op` uses **`domain:action`** format:

```json
{ "op": "media:pptx_render" }       // media-actuator
{ "op": "wisdom:knowledge_search" } // wisdom-actuator
{ "op": "system:shell" }            // built-in runner
{ "op": "core:if" }                 // built-in control flow
{ "op": "reasoning:analyze" }       // reasoning backend
```

### Pipeline ID Resolution

In `intent-routing-map.json`:

- **Bare ID** (e.g. `"baseline-check"`) → runner prepends `pipelines/`
- **Path ID** (e.g. `"knowledge/product/pipeline-templates/speak-with-my-voice"`) → runner appends `.json` and uses the path as-is

### service-actuator: preset calls

```json
{
  "op": "service:preset",
  "params": {
    "service_id": "backlog",
    "operation": "get_issues",
    "auth": "secret-guard",
    "params": { "space": "your-space", "query": { "projectId[]": [12345], "count": 50 } }
  }
}
```

---

## Path Security

Output paths must be within the project root. Use `active/shared/tmp/` or `active/shared/exports/` as staging areas.

`[ROLE_VIOLATION]` errors mean the active persona/role does not have access to the requested path. Check `knowledge/product/governance/security-policy.json`.

---

## Path Conventions — write portable, machine-independent paths

**Default: write paths as repo-relative.** A relative path like `active/shared/tmp/run.json` or `knowledge/product/x.md` is already portable across machines — it is resolved against the project root at runtime (actuator ops relativize against root, and `system:exec` / `system:shell` run with `cwd` = project root). You almost never need an absolute path in a pipeline.

**Never do:**

- **Machine-absolute paths** — `/Users/<name>/...`, `/home/<user>/...`, `C:\Users\...`. These break the moment the pipeline runs on another machine. The governance lint (`pnpm check -- --only governance-rules`) fails the build on these in committed `knowledge/`, `libs/`, `scripts/`.
- **Leading-slash "repo" paths** — `/knowledge/personal/x.md` is an _absolute_ path pointing at the filesystem root (`/knowledge/...`), **not** the repo. Drop the leading slash: `knowledge/personal/x.md`. (This was a real bug fixed in `system-upgrade-check.json`.)

**When you genuinely need an absolute path at runtime** (e.g. a value handed to an external tool that does not inherit `cwd` = root), resolve it at runtime instead of hardcoding it — keep the source portable:

- **Inline path tokens** in any `{{...}}`-templated field: `{{@root}}`, `{{@knowledge:product/x.md}}`, `{{@shared:tmp/run.json}}`, `{{@active:missions}}`, `{{@tmp:run.json}}`, `{{@vault:...}}`. Each expands to a machine-local absolute path at run time. Unknown domains are left literal.
- **`system:resolve_path` op** (pure, no I/O) — `mode`: `resolve` | `shared` | `knowledge` | `active` | `tmp` | `vault` to expand, and `to_relative` | `normalize` to collapse back.

**Never persist a resolved absolute path.** Tokens / `resolve_path` expand to a machine-local absolute path — fine for transient use this run, but if you write it into a context file, registry, or artifact you have re-introduced a machine-specific path. Before storing a path, collapse it with `system:resolve_path` (`mode: to_relative` or `normalize`) — or `pathResolver.toRepoRelative()` in code — so what lands on disk stays repo-relative.

`KYBERION_ROOT` overrides project-root detection when a pipeline runs from a non-standard working directory.

`continuous-managed-work.json` is the immutable admission marker for human-approved project / mission-group work. The mission owner executes the governed lifecycle; ordinary dot workers reject this binding.

`continuous-operations-report.json` publishes scoped organization metric evidence through a verified dot WorkItem claim. Continuous cadence and recovery: [playbook](../knowledge/product/orchestration/continuous-operations-playbook.md).

## Apple native capabilities

| Pipeline                         | Purpose                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| `apple-native-capabilities.json` | Read local Apple capability flags; no screen capture or PCC request.                          |
| `apple-screen-question.json`     | Operator-invoked screen question through screenshot redaction and local multimodal inference. |

| `apple-shortcuts-readiness.json` | Operator-invoked shortcut inventory; names remain in caller context. |
| `apple-shortcut-approved-run.json` | Tenant-bound, one-shot exact-content human approval before running a named shortcut. |
