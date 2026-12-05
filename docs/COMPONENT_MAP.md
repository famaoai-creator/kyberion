# Kyberion Component Map

Kyberion is a sovereign-agent ecosystem organized around a small number of high-leverage layers. This document is the practical "where do I start?" map for the current repository.

For a layer-oriented view of the concepts themselves, read:

- `knowledge/product/architecture/organization-work-loop.md` (parent model) and `knowledge/product/governance/concept-registry.json` (one definition per high-confusion term)
- `docs/USER_EXPERIENCE_CONTRACT.md`
- `docs/OPERATOR_UX_GUIDE.md`
- `knowledge/product/architecture/kyberion-concept-map.md`
- `knowledge/product/architecture/llm-execution-boundary.md`
- `knowledge/product/architecture/actuator-contract-map.md`
- `knowledge/product/architecture/agent-communication-layer-model.md`
- `knowledge/product/architecture/enterprise-operating-kernel.md`
- `knowledge/product/architecture/ceo-ux.md`
- `knowledge/product/architecture/management-control-plane.md`
- `knowledge/product/architecture/corporate-memory-loop.md`
- `knowledge/product/architecture/project-mission-artifact-service-model.md`
- `knowledge/product/architecture/project-operational-state-store.md`

The [tenant domain ontology](../knowledge/product/architecture/decisions/2026-12-01-tenant-domain-ontology.md) is a read-only knowledge projection that resolves product concept IDs and tenant records under the existing context visibility rules. The candidate evaluator checks JSON bundles, competency questions and relationship constraints against owner-provided fragments. Draft versions use the existing scoped artifact store. Ingest and knowledge search share typed card subject and relation metadata.

## System at a glance

The OS driver in `libs/core/platform.ts` handles native desktop operations.
On Windows, `libs/core/virtual/windows-desktop-media.ts` provides still
capture, speech synthesis and WAV playback. The virtual audio output playback
bridge uses the same native WAV runner.
Named screenshots resolve the native window by process and title before
rendering. `libs/core/virtual/desktop-observation-readiness.ts` reports the
available desktop observation sources to doctor and baseline diagnostics.

The Mission CLI binds the selected tenant for lifecycle commands and their cleanup. The shared authorization registry and operation preflight resolve operations, resources, and egress before execution — `libs/core/governance/egress-policy.ts` decides whether a host may be reached (deny/warn/allow); a `tenant_slug`-scoped call additionally enforces declared destinations under `scoped_modes.tenant: "enforce"`. The approval store records decisions from the terminal and Concierge, and the Grant store verifies and consumes the decision when issuing a Grant. Policy denial and warning audit records across the governed enforcement sites (secure-io, egress, shell-command hooks, operation-policy gate, subagent-capability enforcement) share one validated envelope and normalized verdict vocabulary (`allow`/`deny`/`require_approval`/`defer`/`inform`) from `libs/core/governance/policy-decision.ts`. The [scope governance design](../knowledge/product/architecture/scope-governance-plane.md) describes where each check runs.

`libs/core/governance/charter-processor-scope.ts` decides whether the organization charter in force for a tenant admits one inference processor (`information_flow.processor_ids`, tripwires, purpose and categories); the reasoning send and prompt-time memory recall both call it.

`libs/core/governance/charter-proposal.ts` stores a pending charter draft per scope (personal tier for the personal scope, the tenant's confidential tier otherwise) from an approver or an agent (`pnpm kyberion charter propose`); a draft carries no authority. Because the drafting agent can write that store, its ledger is hash-chained, binds each draft's digest and records every submit / dismiss / accept on the audit chain; `verifyCharterProposalStore` checks both, and a draft that fails is never offered or accepted (`[CHARTER_PROPOSAL_TAMPERED]`, or `[CHARTER_PROPOSAL_UNVERIFIABLE]` for a draft with no ledger proof or an audit record past retention); Concierge (`draft_issue`) and `kyberion now` show the reason. `libs/core/governance/relayed-charter.ts` records a personal charter the human agreed to in chat in a remote session (`pnpm kyberion charter propose --relayed` → `accept-relayed`), marked `agent-relayed:` (weakest assurance) and limited to personal scope, reversible class-A decisions, no money or external operations, and one day; it never replaces a charter signed on a surface. `libs/core/governance/approval-host-prompt.ts` lets a person decide an approval in the agent host's own permission dialog: the Claude Code PreToolUse hook (`libs/core/provider/approval-decision-prompt.ts`) records a ticket and shows the approval card, and the CLI and the approval store accept the decision as `host_permission_prompt` (A2) only against a fresh matching ticket. Passkey-only (A3) requests still need Concierge. `libs/core/mission/mission-acceptance.ts` records the requester's acceptance condition (`pnpm kyberion goal`) and verdicts (`pnpm kyberion done`) on the mission, never replacing an agreed condition. Inside an agent session, `--decided-by` names the human only when the person allowed that exact statement in the host's permission dialog (`libs/core/governance/acceptance-host-prompt.ts`, hook card `libs/core/provider/acceptance-decision-prompt.ts`); otherwise the CLI refuses it. When the person states a condition or a verdict in an ordinary prompt, the UserPromptSubmit hook (`libs/core/provider/acceptance-candidate-capture.ts`) keeps it as an unconfirmed candidate. Detection uses `libs/core/governance/acceptance-candidate.ts`, a pure detector over `acceptance-candidate-policy.json`, and the audit records go through `acceptance-candidate-store.ts`. `kyberion now` asks the person to confirm it, and `goal|done --confirm-candidate <id>` makes it official through the writers above. `libs/core/governance/operator-account.ts` builds `pnpm kyberion explain` (what was asked, decided and done, and what is open) from the audit chain and mission state, and the audit record `pnpm kyberion why` appends; it adds no store. `libs/core/governance/operator-now.ts` builds the `pnpm kyberion now` projection: the responsible human, the charter mode (`chartered` / `safe` / `halted`), the work lane, the work in progress with its acceptance condition, and the next thing to ask the human for. `libs/core/governance/work-lane.ts` decides the lane: `light` only for public-tier work under a narrow, surface-signed person charter with no escalation in the audit chain, and `full` otherwise or when the facts cannot be read. `scripts/lib/work-lane-facts.ts` reads its facts. In the light lane, `work-scope-policy.json` does not promote on accumulation triggers alone, and with no active mission `goal` / `done` record session-scoped audit records, which `explain` lists. `libs/core/governance/autonomous-loop-readiness.ts` reports operational blockers and learning warnings with a prioritized diagnostic. Within one process, callers can opt into a reasoning data-use restriction in `libs/core/reasoning/reasoning-egress-scope.ts`. The endpoint gate applies it across nested calls, and `libs/core/mission/mission-llm.ts` refuses direct profiles while that restriction is active.

The CLI lifecycle guidance in `scripts/setup/setup-ask-guidance.ts` connects
ambiguous requests to domain guides. `setup-ask-judgment.ts` can highlight
a candidate using scoped operator feedback or calibrated Judgment.

Task dispatch and team composition use `libs/core/reasoning/task-model-feedback.ts`
to select eligible models from role outcomes in `model-performance-index.ts`.
The attempt and coverage report lives in `libs/core/daemon/task-model-routing-report.ts`.
`report-ops.ts` resolves the active scope and streams the relevant task and supervisor
journals for `pnpm kyberion reasoning stats`. The routing resolver and resident agent
compare registered model IDs with the model names advertised by the provider.
`libs/core/knowledge/execution-feedback.ts` stores the private feedback,
and `libs/core/intent/conversation-signals.ts` counts public CLI
guidance follow-ups by topic. Ordinary work evaluations enter through the
conversation runtime or the operator feedback command. Dot outcomes and
Judgment evidence can enter the same scoped review intake, while Dot
approvals are stored in `libs/core/dot/dot-feedback.ts` under the charter's
state partition. [Judgment backend](../knowledge/product/architecture/judgment-backend-seam.md)

```text
Sovereign intent
  -> AGENTS.md governance and 5-phase lifecycle
  -> scripts/ and pipelines/ orchestration
  -> mission controller and coordination contracts
  -> libs/core shared runtime and secure I/O
  -> libs/actuators/* execution capabilities
  -> knowledge/* tiered memory and procedures
  -> active/ and presence/ runtime state and signals
  -> satellites/* external channels and edge integrations
```

## Layer model

Kyberion is easier to understand when concepts are separated into five layers:

- `Intent`
  - human requests, clarification, operator packets, next actions
- `Control`
  - missions, projects, phases, gates, ledgers
- `Knowledge`
  - procedures, schemas, templates, policies, catalogs
- `Execution`
  - actuators, pipelines, generated pipelines, delivery packs
- `Memory`
  - evidence, run reports, status reports, distillation, wisdom

Within those layers, the main durable containers are:

- `Project`
  - long-lived meaning, repositories, service bindings, artifacts, vault refs
- `Mission`
  - durable execution and audit trail
- `Task Session`
  - conversational bounded work
- `Artifact`
  - the concrete outcome
- `Service Binding`
  - the governed contract to an external system

This repo map focuses on the physical layout.
The concept map explains how those ideas fit together logically.

## Top-level directories

### Tracked (shipped in the repository)

| Path                                                            | Role                                                                                                                                                                                                                                                                                               | Start here when you want to...                                                                      |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `AGENTS.md` (`CLAUDE.md`, `CODEX.md`, `GEMINI.md` are symlinks) | Sovereign charter and operating rules                                                                                                                                                                                                                                                              | Understand the philosophy, constraints, and lifecycle                                               |
| `docs/`                                                         | Human-facing guides                                                                                                                                                                                                                                                                                | Learn setup, terminology, and architecture                                                          |
| `libs/core/`                                                    | Shared kernel utilities                                                                                                                                                                                                                                                                            | Inspect secure I/O, path resolution, locks, CLI helpers                                             |
| `libs/actuators/`                                               | Execution "spinal cord"                                                                                                                                                                                                                                                                            | See what the system can physically do                                                               |
| `knowledge/`                                                    | Tiered memory and procedures (`public/`, `product/`, `confidential/`, `personal/`); JSON schemas live in `knowledge/product/schemas/`                                                                                                                                                              | Add guidance, playbooks, governance, schemas, and private context                                   |
| `scripts/`                                                      | Entry-point commands (CLI, mission controller, doctor, pad servers)                                                                                                                                                                                                                                | Run onboarding, missions, dashboards, and discovery tools                                           |
| `pipelines/`                                                    | Declarative system workflows                                                                                                                                                                                                                                                                       | Review system diagnostics and repeatable flows (catalog: `pipelines/README.md`)                     |
| `dots/`                                                         | Resident-agent charters: standing responsibilities (goal, attention triggers, authority role, notification routing) for always-on agents (catalog: `dots/README.md`, model: `knowledge/product/architecture/resident-dot-model.md`)                                                                | Declare or inspect resident agents                                                                  |
| `plugins/`                                                      | Runtime guardrails and telemetry; skill plugins install via `pnpm plugin:install`                                                                                                                                                                                                                  | Inspect policy enforcement and instrumentation                                                      |
| `satellites/`                                                   | External bridges and native helpers: chat bridges (`slack-bridge`, `telegram-bridge`, `discord-bridge`, `imessage-bridge`), `voice-hub`, `fluid-audio-cli` (Swift FluidAudio STT bridge), `macos-camera` (Swift camera-capture helper), `shared/` (bridge poll loop and child supervision helpers) | Connect Kyberion to Slack, Telegram, Discord, iMessage, voice, or macOS hardware                    |
| `presence/`                                                     | Background sensing and control surfaces: `bridge/` (nexus daemon, channel registry), `sensors/`, `displays/` (concierge, presence-studio, operator-surface, computer-surface, customer-room, a2ui-host, terminal-hud, and the chronos-mirror-v2 redirect app)                                      | Inspect pulse, sensors, bridges, and the UI surfaces (map: `docs/SURFACES.md`)                      |
| `customer/`                                                     | Stance overlay (historical name)                                                                                                                                                                                                                                                                   | Layer one stance's identity/config over `knowledge/personal/` — not where a tenant's customers live |
| `templates/`                                                    | Reusable scaffolds and document templates                                                                                                                                                                                                                                                          | Start a new skill, pipeline, onboarding profile, or document from a template                        |
| `tests/`                                                        | Cross-cutting tests (unit tests are colocated with their source)                                                                                                                                                                                                                                   | Run smoke and integration coverage                                                                  |
| `tests_ai/`                                                     | AI-audit test layer (KC-05): one markdown file per semantic invariant, judged by the reasoning backend                                                                                                                                                                                             | Add an invariant that lint and types cannot express (`pnpm ai-test`)                                |
| `eval/`                                                         | Evaluation harness definitions and scenarios (`harnesses.json`, `facets/`, `scenarios/`)                                                                                                                                                                                                           | Compare reasoning facets / backends on deterministic scenarios                                      |
| `evidence/`                                                     | Tracked evidence fixtures (e.g. `evidence/browser/`); mission evidence itself lives under `active/missions/`                                                                                                                                                                                       | Find checked-in proof artifacts                                                                     |
| `vision/`                                                       | Sovereign vision documents (`_default.md`, `_template.md`) that frame top-level decision principles                                                                                                                                                                                                | Read or author the corporate purpose / golden rules                                                 |
| `migration/`                                                    | One-shot scripts run once per upgrade when a release changes a state schema (see `migration/README.md`)                                                                                                                                                                                            | Upgrade existing user state after a breaking release                                                |
| `retired/`                                                      | Archived code removed from the active build (`actuators/`, `libs/`, `pipelines/`) kept for reference                                                                                                                                                                                               | Check how a retired component worked; never wire it back in                                         |
| `vault/`                                                        | Mount points (`vault/mounts/`) for externally mounted secret/data volumes; contents are not tracked                                                                                                                                                                                                | Attach a governed external data mount                                                               |
| `tools/`                                                        | Standalone helper projects outside the pnpm build: `adf-replay-extension` (browser bridge), `apple-intelligence-bridge`, `meet-copilot-extension`, `windows-native-image-generator`                                                                                                                | Build or install a native / browser helper                                                          |
| `changelog.d/`                                                  | Changelog fragments — one file per user-visible PR; never edit `CHANGELOG.md` directly (see `changelog.d/README.md`)                                                                                                                                                                               | Add release-note text for your PR                                                                   |
| `.github/`, `.husky/`, `.vscode/`                               | CI workflows, issue templates, git hooks, editor settings                                                                                                                                                                                                                                          | Change CI or contributor tooling                                                                    |
| `.agents/`, `.cursor/`, `.devin/`, `.kiro/`, `.antigravitycli/` | Generated provider agent definitions / state for other agent CLIs (`.claude/` and `.codex/` track only their agent definitions, hooks and settings; the rest is gitignored and regenerated)                                                                                                        | Do not hand-edit; regenerate via `pnpm agents:generate`                                             |

### Runtime and generated (gitignored — created locally)

The [Sandbox model](../knowledge/product/architecture/sandbox-model.md) connects the core scope and execution policy to governed I/O, the workspace ledger, the artifact store, and mission settlement. External operation admission uses the same execution policy for the resolved HTTP destination.

| Path            | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active/`       | Mission/runtime workspace and operational state: missions (`active/missions/`), organization state (`active/organizations/`), shared floors and runtime (`active/shared/`: `tmp/` scratch, `staging/` inbound, `cache/`, `artifacts/`, `runtime/` state, `logs/`). Placement by purpose: [runtime-storage-layout](../knowledge/product/architecture/runtime-storage-layout.md). Never edit organization state directly; use `pnpm organization` / `pnpm project`. |
| `dist/`         | Compiled output of `pnpm build` (`libs`, `scripts`, `presence`, `satellites`, `knowledge`); CLI entry points run from here                                                                                                                                                                                                                                                                                                                                        |
| `work/`         | Local working data, e.g. `work/metrics/` (default metrics directory of `libs/core/analysis/metrics.ts`)                                                                                                                                                                                                                                                                                                                                                           |
| `outputs/`      | Legacy: generated deliverables from media/report pipelines (decks, videos, verification renders). New deliverables go to scoped artifacts (`writeScopedArtifact`)                                                                                                                                                                                                                                                                                                 |
| `node_modules/` | pnpm-installed dependencies                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Core execution paths

### 1. Human onboarding

- `docs/INITIALIZATION.md`
- `docs/QUICKSTART.md`
- `scripts/onboarding/onboarding_wizard.ts`

This path establishes identity files under `knowledge/personal/` and prepares the environment for mission work.

For the local company path, `company-onboarding.ts` in `libs/core/organization/` provisions the tenant via `tenant-registry.ts` and writes the bound stance. In the opt-in internal-only path, `tenant-activation.ts` creates the initial activation receipt only after `tenant-activation-probe.ts` verifies the fresh company without calling external services. The ordinary activation and suspension routes keep their human acceptance gates.

### 2. Mission orchestration

- `scripts/mission_controller.ts`
- `scripts/mission/mission_journal.ts`
- `scripts/run_mission_orchestration_event_worker.ts`
- `scripts/run_agent_runtime_supervisor.ts`
- `scripts/refactor/mission-controller-args.ts` resolves startup scope and projects before lifecycle commands.
- `libs/core/mission/mission-creation.ts` and `mission-state.ts` enforce prerequisites at activation.
- `libs/core/mission/mission-controller-start-input.ts` carries approved scope into child controllers and provides the shared launcher for Surface, MCP and orchestration.
- `scripts/mission/mission_admission_continuation.ts` checks readiness before claiming a WorkItem approval.
- `scripts/continuous/continuous_work_owner.ts` provisions Project OS before a linked Mission.
- `scripts/project/project_outer_loop_preview.ts` projects improvement candidates from the managed Project view within the selected scope. The preview supports standalone Projects and resolves the responsible party (Project `responsible_party_id`, then the organization profile's `accountable_human_resource_id`; it must be a `user:<member_id>` active member of the project's tenant); without one, filing admission stays held. Execution admission stays held.
- `scripts/project/project_outer_loop_filing.ts` (`pnpm project outer-loop <ID> --file`) files each candidate as one backlog WorkItem assigned to that party, with typed context and one open item per rule; it never claims or starts work.
- `libs/core/organization/organization-operation-outcome.ts` reads a pipeline's declared `outcome` block and classifies a completed operation run as ok / attention / failed (re-exported through `organization-operation-runtime`); the operation executor records it and opens the attention incident.
- `libs/core/organization/continuous-operations.ts` owns observation-to-admission episodes. The resident cadence and organization CLI share the same checkpoint interpretation in `scripts/continuous/continuous_operations_cadence.ts`.
- `libs/core/mission/mission-orchestration-events.ts`
- `libs/core/mission/mission-orchestration-worker.ts`
- `libs/core/pipeline/accepted-pipeline-bindings.ts` (scope-bound pipeline acceptance, receipt inspection and recovery)
- `libs/core/mission/gate-ai-assessment.ts` (AI gate evaluation contract + convening policy; enforced via `scripts/check/check_gate_ai_assessment.ts` on `gate-review-session` — human decision stays authoritative)
- `libs/core/agent/agent-runtime-supervisor.ts`
- `libs/core/mesh/a2a-bridge.ts`
- `docs/developer/AGENT_COMMS.md`
- `pipelines/vital-check.json`
- `active/missions/`
- `knowledge/product/architecture/agent-mission-control-model.md`
- `knowledge/product/architecture/mission-orchestration-control-plane.md`

This path manages mission lifecycle, mission ownership, task delegation, evidence, and journal/history views.
The current shape is:

- `mission_controller`
  - durable mission authority
- `mission-orchestration-worker`
  - event-driven deterministic orchestration
- `agent-runtime-supervisor`
  - runtime spawn/reuse/stop authority
- `a2a-bridge`
  - work delegation to agent runtimes

Mission orchestration should now be read together with the higher-order context model:

- project gives work its long-lived meaning
- mission gives work durable execution structure
- task session gives work conversational entry and bounded progress
- artifact records the outcome
- service binding governs external system interaction

For prompt assembly and operator-facing summaries, use the context
precedence protocol:

- `AGENTS.md` first
- mission / project governance second
- capability bundle and playbook summaries third
- live run context last

Local boot sequence:

```bash
pnpm agent-runtime:supervisor
pnpm mission:orchestrator
```

Operational entrypoints should stay at the top level of `scripts/`.
Ad hoc demos and one-off verification utilities should not live in the tracked operational script tree.
If temporary artifacts are needed, place them by purpose per [runtime-storage-layout](../knowledge/product/architecture/runtime-storage-layout.md) rather than adding disposable scripts to the repo.

### 3. Capability discovery and execution

- `scripts/capability/capability_discovery.ts`
- `scripts/cli.ts`
- `scripts/check/check_esm_integrity.ts`
- `libs/actuators/*/manifest.json`
- `knowledge/product/governance/authority-roles/` (compatibility snapshot: `knowledge/product/governance/authority-role-index.json`)
- `knowledge/product/orchestration/team-roles/` (compatibility snapshot: `knowledge/product/orchestration/team-role-index.json`)
- `knowledge/product/orchestration/global_actuator_index.json` (compatibility snapshot)
- `libs/actuators/*`

This path tells users what is available and lets them run an actuator.

Runtime/package hygiene for this layer is enforced by `pnpm run check -- --scope pr --only esm`.

Running a project-local (tenant) pipeline goes through the Run Manifest path
([pipeline-run-manifest-model](../knowledge/product/architecture/pipeline-run-manifest-model.md)):

- `libs/core/pipeline/run-scope.ts` (run tenant derived from the file location), `run-principal.ts` (attended / unattended)
- `libs/core/pipeline/run-manifest.ts` (static compiler: model need, secret refs, external effects; `pipeline-template.ts` scans `{{…}}`)
- `libs/core/pipeline/run-manifest-session.ts` (compile the exact file, open the v2 trust request, decide the run's binding at run start)
- `libs/core/pipeline/pipeline-readiness.ts` (`pnpm pipeline check`: every gate before the run; extends `pipeline-dry-run.ts`)
- `libs/core/project/project-trust.ts` + `project-trust-binding.ts` (v1 file / v2 manifest approvals)
- `libs/core/governance/run-manifest-charter.ts`, `run-manifest-grant.ts`, `run-manifest-binding.ts` (charter from the approval; per-step admission at the external-operation gate)
- `libs/core/reasoning/pipeline-bootstrap-needs.ts` (whether a run needs a model / credential binding at all; `model` is decided over every step, `MODEL_OPS` lists model-calling ops outside the model domains)
- Public entry points: `@agent/core/pipeline/run-manifest` (`run-manifest-api.ts` re-exports compiler, session, scope, principal, readiness) and `@agent/core/governance/external-operation-runtime` (binding and grant API)
- Runner wiring: `scripts/pipeline/pipeline-execution-part-manifest.ts` (run scope envelope, model bootstrap, manifest binding, `pipeline check`) and `pipeline-execution-part-validated.ts` (typed-flow validated step execution)

### 4. Channel ingress and interactive control

- `satellites/slack-bridge/`
- `satellites/imessage-bridge/`
- `satellites/telegram-bridge/`
- `satellites/discord-bridge/`
- `satellites/voice-hub/`
- `presence/bridge/nexus-daemon.ts`
- `presence/bridge/terminal/` (terminal bridge)
- `presence/displays/concierge/` (CEO secretary and shared shell, port 3050; hosts the operations console at `/ops` + `/api/ops`)
- `presence/displays/chronos-mirror-v2/` (compatibility redirects to Concierge `/ops` and `/api/ops`, port 3000; no screens of its own)
- `presence/displays/presence-studio/` (companion workbench, port 3031)
- `presence/displays/computer-surface/` (local mirror, port 3040)
- `presence/displays/operator-surface/` (audit monitor, port 3331). Its read-only `/peer-tasks`
  view projects incoming peer tasks, related WorkItem status, and artifact references.
- `presence/displays/customer-room/` (customer-facing decision room opened through an invite link, port 3046, operator-launched)
- `presence/displays/a2ui-host/` (developer A2UI viewer, loopback port 3036, operator-launched)
- `presence/displays/terminal-hud/` (Ink TUI, `pnpm tui`)
- `presence/displays/mission-deck/` (conversation-centric multi-agent Ink TUI, `pnpm deck`)
- `knowledge/product/architecture/slack-chronos-control-model.md`
- `docs/SURFACES.md` (role map for all of the above)

This path covers how external channels are normalized, routed, observed, and answered.
It also defines channel ports and Surface Agents that sit between human-facing surfaces and the durable mission/execution layer.

Current delivery model:

- mission/control-plane workers write deterministic updates to `active/shared/coordination/channels/<surface>/outbox/`
- channel bridges or control surfaces deliver/render those updates
- delivery observability lives under `active/shared/observability/channels/`
- per-channel feature coverage is declared in `libs/core/surface/channel-capabilities.ts` and rendered as `docs/developer/CHANNEL_CAPABILITY_MATRIX.md` (`pnpm kyberion generate channel-capability-matrix`); per-seam purposes/tiers/policies render as `docs/developer/SEAM_INDEX.md` (`pnpm kyberion generate capability-seams`)

Operations console access modes (Concierge `/ops` + `/api/ops`; the role type is still named `ChronosAccessRole`):

- `readonly`
  - observer mode for health, missions, runtimes, outbox, and diagnostics
- `localadmin`
  - operator mode for deterministic mission/runtime/surface control actions

Every `/api/ops` route except `/api/ops/healthz` resolves the Concierge `ViewerContext` fail-closed (viewer role + allowed tenant set; `presence/displays/concierge/src/lib/viewer-context.ts` + `src/lib/ops/ops-request-guard.ts`; `src/proxy.ts` only bounces unauthenticated page navigations to `/login` and is not an authorization decision). Headless operation manifests also declare `required_permissions` and are evaluated through the shared `SurfaceAuthorizationContext`; client-supplied `tenant` parameters can only narrow the viewer's allowed set. `KYBERION_VIEWER_SCOPE=off|warn|enforce` is retained for migration telemetry, but unregistered tenant expansion is denied in every mode(`warn` audits before denial); see `docs/developer/CHRONOS_VIEWER_SCOPE_OPERATIONS.ja.md`. A credential-less loopback request is the local operator (`localadmin`) only while first-run bootstrap is open (or with the default-off `KYBERION_CONCIERGE_ALLOW_ANONYMOUS_LOOPBACK`); after an owner is bound, loopback requests sign in or present a token like any other. `KYBERION_LOCALHOST_AUTOADMIN` is read by computer-surface, not by Concierge. This is a self-hosted/FDE internal authorization boundary, not hosted SaaS account management.

Local boot:

```bash
pnpm surfaces reconcile   # starts the enabled surfaces, including Concierge (3050) and the redirect app (3000)
pnpm chronos:dev          # dev server of the chronos-mirror-v2 redirect app only; the console itself is Concierge /ops
```

The operations console does not directly own mission state. It delegates to:

- `mission_controller`
- `agent-runtime-supervisor`
- `surface_runtime`

### 5. Service binding and channel delivery

- `libs/core/information-assets/catalog.ts` and `catalog-management.ts` manage scoped collecting locations and inventory entries. `information-classes.ts` resolves product and tenant classes and projects the operator report. The [information assets runbook](../knowledge/product/governance/information-assets-runbook.md) covers the CLI.
- `libs/core/information-assets/collector.ts` (typed read-only collectors: `provider-gmail.ts`, `provider-calendar.ts` for Google Calendar meeting prep / follow-up windows, `provider-code-work.ts`; capture admission in `libs/core/service/service-capture-admission.ts`)
- `libs/core/information-assets/work-preparation.ts` + `work-types.ts` (recipe preparation; provider-derived matter and source facts on every intake artifact)
- `libs/core/information-assets/commitments.ts` (Commitment Loop: read-only projection of completed intake artifacts into owed / waiting commitments and the morning digest, `pnpm organization information-assets commitments`)
- `libs/core/service/service-binding.ts`
- `libs/core/service/service-binding-reader.ts` (governed connection reads; no execution authorization)
- `libs/core/service/service-binding-registry.ts` (writes and tenant/project/action authorization)
- `libs/core/secret/account-introduction.ts` (owner-approved account registration and generation status)
- `libs/core/organization/nhi-session-admission.ts` (tenant-scoped session admission and binding release verification)
- `libs/core/secret/account-broker.ts` (explicit organization account provisioning and receipt validation)
- `libs/core/secret/personal-task-credential-claim.ts` (read-only installed personal owner/NHI, runtime envelope and current WorkItem run/lease proof)
- `libs/core/governance/personal-credential-grant.ts` (authenticated owner consent in the canonical standing-grant store)
- `libs/core/secret/personal-service-credential-broker.ts` (current-claim, exact-consent personal token reads; operation-scoped service credentials only)
- `libs/core/foundation/personal-credential-use-capability.ts` (synchronous exact-file person-custody proof/material reads without envelope elevation)
- `libs/core/secret/personal-service-credential-admission.ts` (broker-only opaque callback admission; service consumers only resolve live proof)
- `libs/core/service/personal-service-engine-admission.ts` (header-only, fixed-path HTTPS GET/HEAD service admission)
- `libs/core/secret/gws-session-store.ts` (encrypted inactive staging and generation-CAS registration commit)
- `libs/core/foundation/gws-session-registration-admission.ts` (exact operator registration ceremony, separate from runtime)
- `libs/core/secret/gws-session-registration-contract.ts` (strict portable GWS material validation; structural preflight alone grants no registration authority)
- `libs/core/organization/personal-runtime-identity.ts` (canonical installed person identity reader, shared with onboarding without importing organization session admission)
- `libs/core/secret/task-credential-dispatch.ts` and `libs/core/foundation/credential-binding.ts` (tenant broker composition and empty-only tenantless personal bindings; no operator fallback or credential grants)
- `libs/core/secret/credential-allocations.ts` (local task broker: reasoning grants and explicit owner-approved personal service allocations into tenant work)
- `libs/core/secret/credential-custody.ts` (credential custody / kind / lending terms, `credential_ref`, eligibility matrix, isolated claude HOME path) with `credential-eligibility-deps.ts` (tenant `personal_owner`, installation person, attestation lookups); `credential-lending-broker.ts` (registered records, value fingerprints, brokered `credential.lent_read`, custody store writes) and `credential-custody-approval.ts` (owner approvals of `personal_owner` and credential replacement); `organization/tenant-personal-owner.ts` (`pnpm tenant personal-owner`)
- `libs/core/secret/credential-usage-ledger.ts` and `credential-usage-report.ts` (per-run `credential_ref` stamp on execution-metrics rows, monthly usage, 80% / 100% budget; Chronos `credential-usage-monthly`)
- `libs/core/provider/codex-cli-hosted-tools.ts` exposes Codex MCP discovery and one direct read through `libs/core/agent/agent-codex-app-server-adapter.ts`. The reasoning backend binds those operations to the operator's profile, and the dispatch wrapper preserves the optional hosted-tool contract.
- `libs/core/provider/claude-cli-tenant-isolation.ts` (bound claude CLI launch: closed settings/MCP/hooks argv, tenant scratch cwd, kind-selected credential via the binding's `credentialKind`; fail closed before spawn) and `libs/core/provider/claude-tenant-isolation-canary.ts` (doctor check `claude-tenant-isolation`: credential-free isolated `claude auth status` must report not logged in)
- `libs/core/provider/custody-provider-attestation-store.ts` + `custody-provider-attestation-governance.ts` (tenantless provider attestations for system/person custody — approval-bound `training_use: none` and `--egress local-only` claims; person records are consent, not installation evidence) feeding `provider-egress-gate.ts` `evaluateProviderEgress` (`basis: local-only` when the provider never leaves the machine)
- `libs/core/provider/provider-managed-install.ts` + `provider-managed-install-governance.ts` (approval-bound third-party provider declarations — egress facts only — in `active/shared/runtime/provider-installs/system/providers.json`; `pnpm provider:install` requests/applies the installation-owner approval; `loadProviderEgressPolicy` overlays valid declarations on the shipped `provider-egress-policy.json`, which can never be shadowed; `training_use` stays with the custody attestation path)
- `libs/core/foundation/credential-material-capability.ts` (internal exact-file read ceilings for allocated connection documents and account generations)
- `libs/core/foundation/account-provision-admission.ts` (internal, bounded apply/write admission; issuer imports are checked by a boundary test)
- `scripts/personal_credential_consent.ts` (signed-agent personal consent request/apply, separate local-owner withdrawal; no token issuance or human approval decision)
- `libs/core/authn/authn-agent-token.ts` (internal workload token contract and verifier; bounded lifetime, ledger owner/tenant/revision fencing, no acquisition endpoint)
- `scripts/account_introduction.ts` (installed-owner account preview, review-bound request, status and apply through the shared facade)
- `scripts/lib/tty/hidden-token-input.ts` (bounded hidden TTY token collector with terminal restoration; no file, argv or environment input)
- `scripts/lib/tty/private-token-pipe.ts` (bounded inherited-pipe collection of an existing workload token; no issuance or launcher authentication)
- `libs/core/governance/service-credential-allocation.ts` (fail-closed allocation port)
- `libs/core/governance/service-credential-allocation-verifier.ts` (owner-approved grant verification, installed by grant-aware bootstrap)
- `libs/core/service/service-preset-registry.ts`
- `libs/core/service/operator-service-connection.ts` (local operator credential probes; admit-one read-only op)
- `libs/core/service/operator-service-connection-admission.ts` (internal one-shot probe admission; ALS-scoped secret allowlist, single-consume engine capability)

Tenantless personal dispatch retains an empty generic credential binding. A local broker
may overlay one explicitly selected, owner-consented token for a fixed-path, header-authenticated
HTTPS GET/HEAD PRESET operation. Generic secret/provider/session lookup remains denied.
The owner/NHI, exact WorkItem run/lease, consent, binding and account generation are rechecked
on every selected getter; a cached getter cannot outlive the operation. GWS registration is
operator-only and does not enable session execution. See the
[personal execution roadmap](../knowledge/product/architecture/api-credential-proof-boundary.md#tenantless-personal-execution-dependency-roadmap)
for legacy dispatch migration and the separate selected-account/session admission stages.

- `libs/core/service/operator-service-connection-catalog.ts` (governed probe catalog)
- `libs/actuators/service-actuator/`
- `libs/actuators/presence-actuator/`
- `libs/actuators/system-actuator/`
- `knowledge/product/orchestration/service-endpoints/` (compatibility snapshot: `service-endpoints.json`)
- `knowledge/product/orchestration/service-presets/`
- `knowledge/product/architecture/service-runtime-abstraction.md`

This path defines how authenticated external service access is separated from channel delivery and from local OS execution.
It is the practical boundary between "how we authenticate to a service", "how we deliver to a channel", and "how we run local commands".

Service naming is declarative and split across two catalogs:

- `service-endpoints`
  - canonical service identity, aliases, intent aliases, and endpoint-level metadata
- `service-presets`
  - operation templates for API / CLI / MCP / OAuth / reconcile flows

Execution is then split by runtime class:

- `tool-runtime`
  - CLI and executable lifecycle management
- `service-runtime`
  - long-lived local service lifecycle management
- `service-actuator`
  - auth, routing, binding, and reconciliation across the named service catalogs

Service binding should be treated as a first-class architecture concept.
Bindings connect projects, missions, task sessions, and artifacts to external systems without collapsing secrets into channel gateways or actuator-local config.

## Key library groups

### `libs/core/`

The kernel of the ecosystem. Important responsibilities:

- secure file/process helpers
- path resolution for tiered directories
- resource locks, leases, and concurrency guards: one lease primitive in `lease/` — `lease-backend.ts` (exclusion, fenced records, `resource_kind`), `lease-terms.ts` (holder, expiry, fence), `resource-lease.ts` / `device-lease.ts` (held leases on the backend), `lease-audit.ts` (one audit shape); WorkItem claims (`workforce/work-item-lease.ts`), Co-Session path leases, Mission Lease and device leases are adapters
- CLI utilities and common runtime helpers
- runtime supervision for agent, PTY, and service ownership
- live-state write provenance for the Vitest leak guard: `provider/session-hook-provenance.ts` (agent-session hook rows) and `provider/live-runtime-attribution.ts` (hosted-daemon rows and re-saved runtime stores, pid-liveness and delivery-correlation checked)
- control-plane helpers for channel routing, feedback, and session-scoped artifacts
- promoted-memory reach: `knowledge/promoted-knowledge-retrieval.ts` ranks the product/public promoted lane for context packs and operator surfaces; `knowledge/host-session-recall.ts` is the prompt-time recall the Claude Code / Devin (`scripts/claude/claude_code_hook.ts`) and Codex (`scripts/codex/codex_cli_hook.ts`) UserPromptSubmit hooks call (skip rules, word-boundary gate, `host_session` receipts, session ledger; the bound tenant's promoted lane only for a positively identified host with a verifiable, unredirected endpoint — never Codex — behind the provider egress gate, the tenant charter and the `host_session_recall_reader` store grant); `knowledge/host-session-lessons.ts` records what happens to those lessons — _opened_ from the Claude Code Read hook (`PostToolUseRead`, early return before `dist/` for non-knowledge reads) and Codex shell reads, _used_ only when a person confirms `kyberion done --lessons-used` in the host dialog (`scripts/cli/cli-acceptance.ts`); `knowledge/memory-loop-health.ts` reports `promoted → reachable → retrieved → opened → used` plus the direct-session channel
- mission orchestration worker and event contracts
- agent collaboration observability: worker-event + mission-control JSONL projected into a nodes/edges/attention graph (`agent/agent-collaboration-projection.ts`, `agent/agent-collaboration-events.ts`) and folded into a `mission -> task -> agent -> child agent` wait-tree (`agent/agent-collaboration-tree.ts`, `composeCollaborationTree`)
- generic surface outbox and delivery helpers
- scoped operator delivery: `surface/operator-notifications.ts` retains source custody through receipts, quiet-hours fallback and `task/deliverable-inbox.ts`; personal inbox lanes require the authenticated owner instead of inheriting system custody
- resident work continuity: `dot/dot-dispatch.ts` revalidates approved work, `dot/dot-executor.ts` binds the original scope and authority, and `dot/dot-runtime.ts` restores retained follow-up schedules without replaying effects; `dot/dot-memory.ts` captures lessons in their original scope
- proactive resident notices use `dot/dot-feedback.ts` for scoped observations and `dot/dot-signal-alert.ts` for expiry, source recheck, and scoped inbox publication
- resident tenant credentials: `dot/dot-standing-binding.ts` runs each tenant dot wake / executor item as one claimed step of the dot's standing Issue so the claimed-task dispatch mints its credential binding (`dot/dot-wake-orchestration.ts` composes it for wakes and executor items); `governance/grant-store.ts` extends a standing grant only as the same grant under an owner approval
- coordination acts: `foundation/coordination-act.ts` (the eight canonical acts) and `mesh/coordination-act-map.ts` (each communication layer's kinds → act, gated by `tests/coordination-act-boundary.test.ts`; see [agent-communication-layer-model §11](../knowledge/product/architecture/agent-communication-layer-model.md#11-coordination-acts))
- project delivery: `project/project-registry.ts` stores scope commitments, `project/project-deliverable.ts` checks acceptance criteria, and `project/project-deliverable-submission.ts` resolves scoped artifact references before submitting them to `task/deliverable-inbox.ts` for human acceptance.
- organization and tenancy: `organization/organization-operating-model.ts`, `project/project-management.ts`, `workforce/work-coordination.ts` + `workforce/work-visibility.ts` (work-item context chain and visibility projections) + `workforce/work-item-hierarchy.ts` / `workforce/work-item-parent-status.ts` (Issue and step links, parent status from steps) + `workforce/work-item-schedule.ts` (WorkItem `start_date` / `due_date` calendar-day rules) + `surface/workspace-calendar.ts` (`workspace.calendar`: dated work items, organization operation runs/deadlines and meeting action items, visibility inherited from the viewer-filtered graph) + `surface/workspace-agent-sessions.ts` (provider × time session blocks from co-session events and delegation records, scoped by the viewer's tenant list), `organization/tenant-registry.ts`, `organization/tenant-knowledge-retrieval.ts`, `mesh/peer-messaging.ts` (tenant peer mesh)
- process review rehearsal: `workforce/monthly-close-review-prototype.ts` derives a review handoff from the Mission catalog, and `workforce/process-improvement-replay.ts` compares revisions against recorded cases. `workforce/work-loop-feedback.ts` binds the original observation to a Dot response, rule proposal and later measurement. `knowledge/work-loop-feedback-ontology.ts` projects the scoped records. See [Organization Work Loop](../knowledge/product/architecture/organization-work-loop.md#21-one-model-several-projections).
- identity and authorization: `agent/agent-identity.ts` (NHI), `authority.ts`, `tier-guard.ts`, `mission/delegation-chain.ts`
- governance gates: `governance/approval-policy.ts` (intent-rule resolution + assurance floors), `governance/approval-gate.ts` (blocking and veto-window approval requests), `governance/autonomous-ops-gate.ts` (auto/notify/approve scoring), `governance/autonomy-tier-profile.ts` (pre-configurable auto/notify/approve tier overlay selected per deployment — `knowledge/product/governance/autonomy-tier-policy.json`)
- history search: `history-search-index.ts` (SQLite FTS5, tier-isolated)

If you are changing shared behavior or trying to follow AGENTS.md's secure-I/O rule, start here.

### `libs/actuators/*`

Actuators are the execution layer. Current major groups include:

- `file-actuator`: file operations and search
- `code-actuator`: code analysis/refactoring helpers
- `network-actuator`: secure API and A2A transport
- `wisdom-actuator`: knowledge distillation and evolution
- `media-actuator`: document and diagram generation
- `browser-actuator`: browser automation
- `system-actuator`: OS-level operations
  - local ephemeral shell/OS control only
- `modeling-actuator`: modeling and strategic reasoning support
- `service-actuator`: authenticated service binding and service-aware access
- `artifact-actuator`: governed coordination and observability artifact management
- `approval-actuator`: human approval request state transitions and decision handling
- `orchestrator-actuator`: mission/control-plane execution
- `process-actuator`: managed long-lived process ownership
- `presence-actuator`: channel delivery and in-session message dispatch
- `ingest-actuator`: unstructured internal documents into governed knowledge cards (incremental `sync_source`, parse/normalize/dedup, `ingest:commit` ceremony)
- `vcs-actuator`: governed git and GitHub PR operations
- `data-actuator`: offline deterministic tabular ops (query, filter, join, aggregate) over local JSON/CSV
- `scheduler-actuator`: declaration-only cron schedule store (no daemonization)
- `meeting-actuator` / `voice-actuator` / `media-generation-actuator`: online-meeting bridge, local voice generation, generative image/video/music and screen capture
- `working-memory-actuator`: volatile knowledge layer (journal, TODO, weekly review) CRUD, GC and index

This list is the major groups only — the full, generated catalog of all actuators and their ops is [`CAPABILITIES_GUIDE.md`](../CAPABILITIES_GUIDE.md) (generated from the actuator manifests and op discovery by `pnpm kyberion sync component-inventory`; the op catalog itself is checked by `pnpm check -- --only op-registry`). Specialist personas live in `knowledge/product/orchestration/specialists/` (snapshot: `specialist-catalog.json`); surface lifecycle control is `scripts/surface/surface_runtime.ts`.

### `libs/shared-*`

Workspace packages shared across actuators and surfaces: `libs/shared-media` (media primitives), `libs/shared-nerve` (reflex engine and nerve-system helpers), `libs/shared-network` (network primitives), `libs/shared-vision` (vision helpers), `libs/shared-ui` (Kyberion UI kit: React components and A2UI renderer for the `kyberion-base` catalog, plus a vanilla renderer).

The DOCX distiller in `libs/core/media/docx-utils.ts` builds the editable protocol.
The native writer in `libs/shared-media/src/native-docx-engine/` rebuilds the DOCX
package with preserved source parts. Text-only document reads use a smaller projection
of the same protocol for body text, diagram labels, and image markers.

### Channel and service boundary

Kyberion uses four separate concepts here:

- `gateway`
  - receives external events
  - examples: `satellites/slack-bridge`, `satellites/imessage-bridge`, `satellites/telegram-bridge`, the operations-console API routes (`presence/displays/concierge/src/app/api/ops/`, formerly the `chronos-mirror-v2` API)
- `service binding`
  - resolves authenticated service access from governed secrets
  - examples: `libs/core/service/service-binding.ts`, `service-actuator`
- `delivery actuator`
  - sends approved responses or UI events back to a channel
  - example: `presence-actuator`
- `system actuator`
  - performs local short-lived shell/OS/file control
  - example: `system-actuator`

This means Slack and the operations console (formerly Chronos) are not part of `system-actuator`.
They are human-facing gateways. Delivery belongs to `presence-actuator`, and authentication belongs to service binding.

Background surfaces and bridges are not started ad hoc. Their canonical startup manifests are `knowledge/product/governance/surfaces/*.json`, with `knowledge/product/governance/active-surfaces.json` as the generated compatibility snapshot. Lifecycle coordination runs through `scripts/surface/surface_runtime.ts` plus `runtime-supervisor`.

## Mission control model

Kyberion uses a `single-owner, multi-worker` mission model. Missions sit inside a project, which sits inside an organization, which sits inside a tenant: every work item carries the canonical context chain `tenant_slug → organization_id → project_id → mission_id → task_id` (+ `work_shape`), declared once in `libs/core/entity-scope.ts` and explained in [entity-scope-hierarchy](../knowledge/product/architecture/entity-scope-hierarchy.md). Non-mission operating work (services, routine operations, incidents, cadences) is tracked by the organization operating model (`pnpm organization`).

- The mission is the durable control contract.
- One owner agent holds mission write authority.
- Worker agents collaborate through task contracts and scoped leases.
- Mission-local collaboration artifacts live under `active/missions/<tier>/<mission_id>/coordination/`.
- Global discovery, mailboxes, runtime locks, and observability summaries live under `active/shared/`.
- Channel-specific coordination and observability artifacts live under `active/shared/coordination/channels/` and `active/shared/observability/channels/`.
- Generic surface outbox artifacts live under `active/shared/coordination/channels/<surface>/outbox/`.

The authoritative architecture reference is:

- `knowledge/product/architecture/agent-mission-control-model.md`
- `knowledge/product/architecture/mission-orchestration-control-plane.md`

## Knowledge tiers

| Tier         | Path                                | Purpose                                                                                                                                                                                                  |
| ------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Personal     | `knowledge/personal/`               | Identity, private preferences, private missions, tenant profiles (`tenants/`)                                                                                                                            |
| Confidential | `knowledge/confidential/`           | Sensitive organizational knowledge, scoped per tenant: `{tenant-slug}/` roots; tenant-group shares under `shared/{group}/` (members listed in `tenant-groups/{group}.json`); `common/` is sovereign-only |
| Public       | `knowledge/public/` and shared docs | Reusable governance, procedures, and shared knowledge                                                                                                                                                    |

The charter assumes strict isolation between these tiers. Within the confidential tier, tenant scope is a second isolation axis: cross-tenant access is deny-unless-brokered and audited (`knowledge/product/architecture/multi-tenant-operations.md`). Organization operating-model state follows the same tiers under `active/organizations/{tier}/{tenant}/{organization}/state/`.

## Supporting architecture docs

- `docs/developer/architecture/AUTONOMY_SYSTEM_GUIDE.md`: shared memory, reflexes, dynamic permission, cluster concepts
- `docs/developer/architecture/NERVE_SYSTEM_GUIDE.md`: background daemons, messaging bus, observability, and policies
- `docs/PACKAGING_CONTRACT.md`: workspace/package import rules and boundary expectations
  - runtime code uses package imports only
  - white-box source imports in tests must stay explicitly whitelisted
- `README.md`: product overview and quick start
- `knowledge/product/architecture/agent-mission-control-model.md`: mission ownership, leases, coordination store, and explainable observability
- `knowledge/product/architecture/multi-tenant-operations.md`: tenant isolation layers, brokered cross-tenant access, and tenant scope enforcement
- `knowledge/product/architecture/provider-managed-install.md`: approval-bound third-party provider declarations (egress facts), the store/gate overlay trust shape, and the `pnpm provider:install` flow
- `docs/developer/CHRONOS_VIEWER_SCOPE_OPERATIONS.ja.md`: viewer principal, scoped tokens, and `KYBERION_VIEWER_SCOPE` staging
- `docs/developer/improvement-plans-2026-08/README.ja.md`: the current implementation-status index; 2026-07 STATUS is historical
- `knowledge/product/architecture/slack-chronos-control-model.md`: Slack ingress, Chronos control surfaces, channel outboxes, and observability boundaries; also defines gateway, service binding, delivery actuator, and system actuator boundaries
- `knowledge/product/architecture/channel-port-surface-model.md`: channels, ports, Surface Agents, and transport/directionality taxonomy
- `knowledge/product/architecture/browser-actuator-v3.md`: Playwright engine, `snapshot + ref` interaction model, browser session leases, and test-export direction
- `docs/developer/architecture/dependency-graph.mmd`: workspace package dependency graph, generated from package manifests by `scripts/generate/generate_package_dependency_graph.ts` (CI gate `package-dependency-graph`)

## Recommended reading order for new contributors

1. `docs/QUICKSTART.md` — the single front door and first win
2. `docs/CORE_CONCEPTS.md` — the five ideas
3. `AGENTS.md` — the binding rules
4. `docs/GLOSSARY.md` — precise definitions and the disambiguation maps
5. This file, then `docs/SURFACES.md` and `CAPABILITIES_GUIDE.md` — the concrete places to work

This is the same order every entry document states, so a newcomer meets each concept before the rules that use it.
