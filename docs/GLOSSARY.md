# Kyberion Glossary

This glossary translates Kyberion's ecosystem language into practical terms for contributors and operators.

## Project vocabulary

An organization pursues an **Objective** through a time-boxed **Project**. The
project commits to **Deliverables** and organizes **WorkItems** to produce
**Artifacts**. The accepting party checks the artifacts and evidence against
the deliverable criteria. The accepted result can then be handed over and
incorporated into an **Asset** that operations maintain after the project ends.

| Term                        | Meaning                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| [Objective](#objective)     | The organizational goal the project advances.                                               |
| [Project](#project)         | The time-boxed body of work with agreed scope, schedule, budget and resources.              |
| [Deliverable](#deliverable) | A result the project commits to hand over, with acceptance criteria and an accepting party. |
| [WorkItem](#workitem)       | A unit of work tracked within the project.                                                  |
| [Artifact](#artifact)       | A concrete output produced by the work.                                                     |
| [Asset](#asset)             | A durable, governed resource that can incorporate accepted results.                         |

The table describes the [Concept Model v3 migration target](../knowledge/product/architecture/decisions/2026-11-29-concept-model-v3-project-deliverable-asset.md).
The contributor reference below describes the current runtime and existing records.

## How to use this glossary

- **First-win vocabulary**: the words you will see in CLI output during the first run.
- **Contributor vocabulary**: the canonical terms most contributors encounter while changing the repository.
- **Disambiguation maps**: one place each for the words that carry several meanings — units of work, roles, scope, and grants.
- **FDE full glossary**: the complete reference below, including governance, tenancy, runtime, and delivery terms.

Entries added for the surface layer are tagged **(first-win)** — meet them in the first hour — or **(advanced)** — needed only when you operate or change surfaces.

Reading order for newcomers: [QUICKSTART](./QUICKSTART.md) → [CORE_CONCEPTS](./CORE_CONCEPTS.md) (the five ideas, canonical first read) → [AGENTS.md](../AGENTS.md) (binding rules) → this glossary (precise definitions).

### First-win vocabulary

Intent, Plan, Result, Mission, Task Session, and Artifact are the words the first run prints. They are vocabulary, not a second concept list: the ideas behind them are the five in [CORE_CONCEPTS](./CORE_CONCEPTS.md).

### Contributor vocabulary

| Term                 | Canonical definition                                                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Intent               | The human request expressed in natural language.                                                                                                                                      |
| Resolution           | The structured interpretation of an intent.                                                                                                                                           |
| Plan                 | A human-readable execution summary.                                                                                                                                                   |
| Result               | The user-facing account of an outcome, outputs, verification evidence, delivery state and remaining work.                                                                             |
| Mission              | A governed execution mode for a WorkItem with a bounded lifecycle, evidence and history.                                                                                              |
| Task Session         | A lightweight execution record for conversational work that can start without a WorkItem and can carry out tracked work where the workflow supports linking.                          |
| Artifact             | The concrete output of work.                                                                                                                                                          |
| Work Shape           | The kind of work a top-level WorkItem is (solution_project, service_operation, …).                                                                                                    |
| Execution Shape      | The selected execution rung for an intent; the only execution vocabulary, of which route families and resolution shapes are projections.                                              |
| WorkItem             | The trackable unit of work (an Issue). Tracked work can run through a Mission, Task Session, Pipeline or dot run. Steps that need ownership are child WorkItems that carry the lease. |
| WorkItem Context     | The typed identity chain on a work item.                                                                                                                                              |
| Mission Context Pack | The bounded context delivered to a mission task.                                                                                                                                      |
| Handoff Packet       | The explicit transfer record between workers or phases.                                                                                                                               |
| Knowledge Slice      | A task-profile-driven knowledge placement rule.                                                                                                                                       |
| Knowledge Card       | A concise, frontmatter-backed knowledge artifact.                                                                                                                                     |
| Semantic Brief       | A content brief that leaves presentation choices to the design layer.                                                                                                                 |
| Design Cascade       | The ordered resolution of creative design defaults.                                                                                                                                   |
| Actuator             | A concrete execution component.                                                                                                                                                       |
| Procedure            | Distilled operational knowledge or a reusable method.                                                                                                                                 |
| Pipeline             | A declarative, validated ADF execution graph that Kyberion runs under governance; a parameterized variant for user workflows is a Pipeline Template.                                  |
| ADF                  | A human-readable structured execution contract.                                                                                                                                       |
| Tenant               | The contract and isolation boundary, identified by a tenant slug; it contains one or more Organizations (Company is an alias).                                                        |
| Viewer Context       | The server-resolved principal and allowed tenant scope.                                                                                                                               |
| Approval Contract    | The human-approval boundary for consequential actions.                                                                                                                                |
| Gateway              | The generic delivery contract shared by surfaces.                                                                                                                                     |
| Trace                | The root observability record for an execution.                                                                                                                                       |
| Span                 | A timed operation within a trace.                                                                                                                                                     |
| Event                | A point-in-time occurrence within a span.                                                                                                                                             |
| Lease                | Time-bounded, fenced exclusive control of one named resource by one holder; the single primitive behind WorkItem claims, Mission Lease, path and device leases.                       |
| Mission Controller   | The governed mission lifecycle entry point.                                                                                                                                           |

## Disambiguation maps

### Units of work

Five words name work at different grains. They are not alternatives; each answers a different question.

```text
Intent ──resolves to an Execution Shape──┬─ direct_reply / actuator_action   (no record)
                                         ├─ task_session                     (Task Session record)
                                         ├─ pipeline                         (pipeline run journal)
                                         └─ mission

WorkItem (Issue) ── executed through a Mission, Task Session, Pipeline or dot run
  └─ child WorkItem for a step that needs ownership, with its own claim / lease
     └─ for a mission step: Task in NEXT_TASKS.json, assigned via a Task Contract
```

| Term          | Answers                                              | Canonical source                                            |
| ------------- | ---------------------------------------------------- | ----------------------------------------------------------- |
| Mission       | Which lifecycle, evidence and git history?           | `libs/core/mission/mission-status.ts`, `mission_controller` |
| Task          | Which step inside a mission?                         | the mission's `NEXT_TASKS.json`                             |
| Task Contract | What exactly is one worker allowed to do?            | objective, write scope, outputs, acceptance criteria        |
| Task Session  | Lighter durable work that is not a mission           | task-session records                                        |
| WorkItem      | What is the work, in which scope, and in what state? | `libs/core/workforce/work-coordination.ts`                  |

A top-level WorkItem is the Issue: the trackable unit. For tracked work, a Mission, Task Session, Pipeline or dot run can carry out the Issue. Task Sessions and Pipelines can also run standalone where their entry point and policy allow it. A step that needs ownership (a dispatched mission task, a dot action) is a child WorkItem and carries the [Lease](#lease). ([Concept Model v2 D1](../knowledge/product/architecture/decisions/2026-11-10-concept-model-v2.md)): a mission owns one WorkItem (`deriveMissionOwnershipItemId`), its Issue, and each dispatched task is a child WorkItem linked by `parent_item_id`. Boards list Issues with their step progress and open steps inside the card, and a parent's status follows its steps by the rule table below. A claim is a `work_item` [Lease](#lease) (`libs/core/workforce/work-item-lease.ts`); see the [WorkItem and Lease plan](./developer/improvement-plans-2026-11/WORKITEM_ISSUE_LEASE_CONSOLIDATION_PLAN_2026-11-10.ja.md) for how it landed. "Operation" is unrelated to this ladder — it means an actuator op (`domain:action`); `routine_operation` and `service_operation` are Work Shape values.

### Actor identity and responsibility

- **Conversational persona**: the human-facing name and conversational window,
  such as Haru. It is not a credential or execution authority.
- **Durable NHI**: a ledger-backed non-human identity with an accountable human,
  lifecycle, and affiliation. Personal work and each tenant use separate identities.
- **Organization participation**: durable membership and responsibility assignments
  within a tenant, distinct from access grants and per-task roles.
- **Expertise / capability profile**: worker suitability, distinct from identity,
  authority, and the task's implementer or reviewer assignment.
- **Independent reviewer**: a genuinely separate, traceable reviewer; another
  alias, session, or profile for the implementer does not establish independence.

The [actor identity and responsibility model](../knowledge/product/architecture/actor-identity-and-responsibility-model.md)
defines the persona-to-NHI mapping, governed commands, compatibility boundaries,
and remaining runtime migration. Delegation stays bounded by existing authority;
it does not confer approval or permission to share across tenants.

### Role terms

Role words sit on separate axes, one type each ([Concept Model v2 D5–D6](../knowledge/product/architecture/decisions/2026-11-10-concept-model-v2.md)). Use the qualified name; never write a bare "role" or "persona" in new docs.

| Axis                       | Term                                                | Values / source                                                                                                              |
| -------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Who                        | NHI, Member                                         | [NHI](#nhi-non-human-identity) (`libs/core/agent/agent-identity.ts`); members in `libs/core/organization/member-registry.ts` |
| Membership standing        | [Member Role](#member-role)                         | `owner`, `approver`, `operator`, `viewer`                                                                                    |
| What may be done           | [Authority Role](#authority-role) → [Grant](#grant) | a named operation bundle; scope decides which information it touches                                                         |
| Place in the org chart     | Org Role                                            | a role directory under `knowledge/product/roles/`; see [Team Role vs. Org Role](#team-role-vs-org-role)                      |
| Role in this piece of work | Team Role                                           | `owner`, `planner`, `implementer`, `reviewer`, …; see [Team Role vs. Org Role](#team-role-vs-org-role)                       |

**Execution Persona** (legacy API `Persona` — now the type `BaseRole` and `IdentityContext.baseRole` —, env `KYBERION_PERSONA` — now `KYBERION_BASE_ROLE`, the base Authority Role the process runs on; the old name is read for one release with a warning only when the new one is absent: `sovereign`, `ecosystem_architect`, `mission_owner`, `worker`, `analyst`, `unknown` in `libs/core/types.ts` / `libs/core/authority.ts`) is **deprecated**. It began as prompt framing and accreted authority. Its authority purpose moves to Authority Role / Grant, and its framing moves to the Team Role addendum. Do not add new uses. `mission_controller start` and `compose_mission_team` select an **Org Role** with `--org-role`. Both accept the legacy `--persona` alias. The mission-state and team-plan field is `org_role` (renamed from `assigned_persona`, which is still read for one release). Stored records and inputs name the base role directly: pipeline run journals store `execution_authority.base_role` / `library_execution.identity.base_role` and the authn agent-context input is `executionContext.baseRole` (the old `persona` names are read for one release); the helpers are `inferBaseRoleFromRole`, `resolveExecutionBaseRole` and `executionBaseRoleText` ([Scope, identity and Grant plan](./developer/improvement-plans-2026-11/SCOPE_IDENTITY_GRANT_CONSOLIDATION_PLAN_2026-11-10.ja.md)).

### Member Role

A human member's standing in a tenant or organization: `owner`, `approver`, `operator` or `viewer`. The shared Member Role type describes standing. [Grants](#grant) describe permitted operations and their scope. During the [D5 migration](./developer/improvement-plans-2026-11/SCOPE_IDENTITY_GRANT_CONSOLIDATION_PLAN_2026-11-10.ja.md), Concierge uses Member Role for menu visibility and still evaluates `readonly` / `localadmin` viewer access in its [operations API](#chronos-gateway) with the applicable mutation gate.

### Authority Role

A named bundle of operations; which information it may touch is decided by the Grant's scope, never by the role name. There is one registry: one card per role in `knowledge/product/governance/authority-roles/` (90 roles). A card holds the role's catalog profile and its path `permissions`; `authority-role-index.json` (the assignable roles) and `security-policy.json` `authority_role_permissions` are generated from the cards by `pnpm kyberion sync authority-roles`, and the `governance-rules` gate fails on drift. A process role (`assignable: false`) is assumed by a script or service only and is never offered to teams, organizations or dots. About 30 roles still exist only to name one store; they become store grants ([STORE_CATALOG_GRANT_GUARD_DESIGN](./developer/improvement-plans-2026-11/STORE_CATALOG_GRANT_GUARD_DESIGN_2026-11-05.ja.md)).

### Grant

Permission for a principal (Member or NHI) to perform an operation set within a scope for a lifetime; standing, task-scoped and store grants are instances. Scope is the information-asset scope model (custody, disclosure, processing) over tier / tenant → organization → project. Org Role and Team Role carry no permissions; they map to default Grants (an Org Role declares its default Grant on its card, see [Team Role vs. Org Role](#team-role-vs-org-role)). The lifetimes are listed in [Grants and approvals](#grants-and-approvals).

### Scope terms

"Scope" carries seven meanings. Name the one you mean.

| Term                     | Meaning                                                                                                                                                                                                                                  | Entry                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Entity scope chain       | Containment: `tenant_slug → organization_id → project_id → mission_id → task_id → session`                                                                                                                                               | [WorkItem Context](#workitem-context), `libs/core/entity-scope.ts` |
| Scope Envelope           | An attenuation record minted at delegation; a child can only narrow it                                                                                                                                                                   | [Scope Envelope](#scope-envelope)                                  |
| Viewer Scope             | The tenants an HTTP viewer may see, resolved server-side                                                                                                                                                                                 | [ViewerContext / Viewer Scope](#viewercontext--viewer-scope)       |
| Work Visibility Scope    | Which of six projections over WorkItems a view shows                                                                                                                                                                                     | [Work Visibility Scope](#work-visibility-scope)                    |
| Binding Scope (volatile) | What a working-memory face is bound to (`session` … `global`)                                                                                                                                                                            | [Scope (Volatile)](#scope-volatile)                                |
| Resource Access Scope    | A server-created, deny-only path ceiling (`ResourceAccessScope`); its `custody` names the custodian it binds — `tenant` (with `tenantSlug`), `system`, or `person`                                                                       | `libs/core/foundation/resource-access-scope.ts`                    |
| Viewer Record Custody    | Which custodian a displayed record belongs to (`ViewerRecordCustody`); row admission is `admitsCustody` — tenant via membership/`'all'`, system via `'all'`/server `includeUntenanted`, person only via an exact `viewerPersonIds` match | `libs/core/surface/surface-authorization.ts`                       |

Tier (`personal` / `confidential` / `public`) and Stance are not levels of the entity scope chain: tier is a classification axis, and a [Stance](#stance) selects which tenant scope applies.

When the question is "what may be done with this information asset", use the **information asset scope model**: _custody_ (whose asset: `system` / `tenant` / `person`), _disclosure_ (who may see it: internal viewers → other custodians → external processors → external recipients → public), and _processing_ (what may be derived from it, and what derivatives inherit). Create / edit / delete / execute are operations judged by the existing authority layer, and tier is the classification label that caps disclosure and processing. G3/G4/P3/P4 phases implemented (stacked PRs #1438/#1439/#1442/#1443); viewer disclosure in particular is `admitsCustody` + `custodyOfScope` + `admitsScopeAudience` in `libs/core/surface/surface-authorization.ts`. → [INFORMATION_ASSET_SCOPE_MODEL_DESIGN](./developer/improvement-plans-2026-11/INFORMATION_ASSET_SCOPE_MODEL_DESIGN_2026-11-05.ja.md)

### Grants and approvals

| Term               | Lifetime                | What it permits                                                      | Source                                       |
| ------------------ | ----------------------- | -------------------------------------------------------------------- | -------------------------------------------- |
| Approval Contract  | One decision            | A human decides one consequential action                             | approval store, `pnpm kyberion approvals`    |
| Approval assurance | Per approval            | How strongly the approver was verified (A0–A3)                       | `libs/core/governance/approval-assurance.ts` |
| Standing grant     | Bounded, until expiry   | A capability decided in advance (recording consent, provider egress) | `libs/core/governance/grant-resolver.ts`     |
| Task-scoped grant  | One task, ≤ 24 h        | One NHI acting inside one mission/task                               | `libs/core/task/task-scoped-grants.ts`       |
| Mission Lease      | Until expiry or release | Who currently controls a mission, task, bridge, or resource          | [Mission Lease](#mission-lease)              |

A standing grant that itself needs human approval references the approval as its basis (`basis.approval_request_id`).

An authenticated human approves an external-I/O standing Grant. Kyberion consumes that decision once and records the human as grantor. The local Owner member can directly issue eligible standing Grants for capabilities without external I/O. Mission dispatch issues task-scoped Grants to the assigned NHI within the task's authority and lifetime. See the [operator checklist](./OPERATOR_UX_GUIDE.md#authorization-and-disclosure-checks).

Same-tenant `credential.use` Grant approvals require the tenant Owner on both the terminal and Concierge (`APPROVAL_TENANT_OWNER_REQUIRED`). One stored approval is the continuity point; the CLI resumes Grant issuance from that decision.

### Policy Category

**(advanced)** The kind of effect an actuator operation may attempt; evaluated to allow, ask, or deny with a stable reason code before Grant and approval-store decisions. Also actuator policy category. Orthogonal to [Grant](#grant) (who may act in which scope) and to approval assurance (how strongly a human was verified). Ask always binds an approval-store request. → [pibot-absorption-model](../knowledge/product/architecture/pibot-absorption-model.md)

### Workflow Disposition

**(advanced)** The fixed human choice on a blocked child WorkItem after acceptance or execution failure: retry, skip, reassign, or accept. Also blocked-step disposition. Surfaces may render the four actions; the durable decision is not UI-only state. Not a [Grant](#grant) and not a [RoutingDecision](#routingdecision). → [pibot-absorption-model](../knowledge/product/architecture/pibot-absorption-model.md)

### Execution definitions

| Term              | Meaning                                                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADF               | The contract format: a validated JSON document of steps and params.                                                                                                                                                           |
| Pipeline          | An ADF document under `pipelines/` that Kyberion runs for its own operation (often scheduled).                                                                                                                                |
| Pipeline Template | A parameterized ADF under `knowledge/product/pipeline-templates/` for user workflows. Run one with `pnpm pipeline --input <path>`; a few named presets in `scripts/run_pipeline.ts` (e.g. `voice-health-check`) resolve here. |
| Process Template  | A mission process (phases and tasks) that `mission create` expands into `NEXT_TASKS.json` — not an ADF.                                                                                                                       |
| Fragment          | A reusable ADF piece included by pipelines, never run on its own.                                                                                                                                                             |

### Concierge names

"Concierge" alone means the app. Five other identifiers carry the word; they are different things and none of them is renamed.

| Identifier                                                 | What it is                                                                                                                                                                                                                           | Where it lives                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| **Concierge** (秘書室; "Kyberion server" in code comments) | The surface and shared shell on port 3050, including the operations console at `/ops`                                                                                                                                                | `presence/displays/concierge/` — see [Concierge](#concierge)                                                            |
| "conversational concierge surface"                         | A description of Presence Studio (the companion surface), not the Concierge app                                                                                                                                                      | [surface-responsibility-model](../knowledge/product/architecture/surface-responsibility-model.md) §3.1                  |
| `mcp-server-cowork`                                        | The MCP server facade for Claude Cowork and other MCP clients; older docs called it "the concierge for Claude"                                                                                                                       | `scripts/mcp/mcp_server.ts`, `knowledge/product/governance/surfaces/mcp-server-cowork.json`                             |
| `sovereign_concierge`                                      | An [Authority Role](#authority-role) ("personal onboarding and identity synchronization authority") that surface code assumes for governed reads and writes on the sovereign's behalf; it has an Org Role directory of the same name | `knowledge/product/governance/authority-roles/sovereign_concierge.json`, `knowledge/product/roles/sovereign_concierge/` |
| `surface-concierge`                                        | A specialist in the specialist catalog: receives natural-language requests, fills missing slots and keeps the conversation smooth on any surface                                                                                     | `knowledge/product/orchestration/specialists/surface-concierge.json`                                                    |
| `starter-concierge`                                        | A dot team starter template (a draft dot charter that owns one conversation and tracks its commitments)                                                                                                                              | `knowledge/product/orchestration/dot-team-templates/starter-concierge.json`                                             |

### Coordination Act

One of the eight speech acts agents and runtimes exchange (request, propose, accept, reject, inform, query, result, handoff); each layer's own message kinds map onto them, and no act carries execution authority. The acts are declared once in `libs/core/foundation/coordination-act.ts`. Each layer keeps its own wire words: A2A `performative`, peer `PeerMessageType`, peer conversation kinds, Mesh Hub records and request kinds, Co-Session handoff kinds, the mission coordination record channel, the agent execution port and discussion performatives. `libs/core/mesh/coordination-act-map.ts` maps those words to one act, or to "not an act" with a reason (states, carriers, words a layer refuses, session control, categories of stored record).

Two rules pick the act. **Rule A:** `propose` is work that stays pending until the recipient's own decision is recorded as a separate state (typed peer task, Mesh Hub recipient proposal); `request` is an ask for which the layer records no separate acceptance. **Rule B:** the innermost typed layer names the act, and outer envelope types are carriers. For example, every peer conversation message travels as peer envelope `request`, and a conversation `handoff` only carries a proposal. `accept` / `reject` are the recipient's own decision (stage 4 of the [communication model](../knowledge/product/architecture/agent-communication-layer-model.md#5-identity-authentication-authorization-and-acceptance)). Across runtimes, work runs only under the recipient's WorkItem claim. Inside one runtime (A2A bridge, agent execution port) an ask runs on receipt and no recipient decision exists, so the bridge delivers only `request` / `query` / `inform` (all three as a prompt the agent runs; `query` and `inform` are not guaranteed free of side effects there) and refuses `propose` / `accept` / `reject` / `result` (`[A2A_PERFORMATIVE_NOT_ROUTABLE]`); on the port, a task binding comes from the WorkItem claim, never from the envelope, and a task without a claim runs read-only. A `result` act answers a request; it is not the user-facing [Result](#result). Not to be confused with `CollaborationKind` (`libs/core/agent/agent-collaboration-events.ts`), which classifies observed events (dispatch, claim, handoff, review, …) for the collaboration view rather than messages. `tests/coordination-act-boundary.test.ts` and `tsc` check the tables; coverage is partial (runtime for layers with an exported array, `tsc` only for type unions, none for two hand-written key sets) and is listed in the model's §11.2.

"A2A" names three unrelated mechanisms. Say which one you mean:

| Name                                               | What it is                                                                       | Traffic           |
| -------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------- |
| A2A bridge (`libs/core/mesh/a2a-bridge.ts`)        | In-runtime envelopes between the orchestrator and the provider agents it spawns  | yes, the only one |
| `network:a2a_send` / `a2a_poll` (network-actuator) | A file-drop seam under `active/shared/runtime/a2a/{inbox,outbox}`                | none (no caller)  |
| `a2a-message` in a Mesh Hub recipient proposal     | A record stored with the proposal. Nothing executes it or sends it to the bridge | stored only       |

"A2A" alone means the bridge. → [agent-communication-layer-model §11](../knowledge/product/architecture/agent-communication-layer-model.md#11-coordination-acts)

### FDE full glossary

## Core concepts

### Sovereign

The human owner/operator whose intent the ecosystem serves.

### Sovereign Entity

The acting identity of the system as a whole — the agent organization operating under the rules of `AGENTS.md` (the Kyberion Operating Guide), not just a collection of scripts.

### Charter

The binding rules in `AGENTS.md` (the Kyberion Operating Guide). These rules define safety invariants, lifecycle, tier/tenant isolation, and execution constraints. Not to be confused with a **dot charter** (see [Dot](#dot-resident-dot)) or an **accountability charter** (see [Accountability Charter](#accountability-charter)).

### Actuator

A concrete execution component under `libs/actuators/` that performs physical work such as file I/O, browser automation, network access, or orchestration.

### Procedure

Distilled operational knowledge or reusable method stored in the knowledge tier, often used to guide actuator behavior.

### Process Template

A declarative, per-mission-class process definition in the mission workflow catalog (`knowledge/product/governance/mission-workflow-catalog.json`): an ordered phase list where each phase may declare default tasks, entry/exit gates, and the pipeline that executes it. At mission creation (or via `mission_controller plan-tasks`), phases expand deterministically into `NEXT_TASKS.json` tasks and gate definitions, so the process (e.g. audience → story → content → design → review → production for presentation decks) is executable rather than a label. See MO-01.

### Mission Process Registry

The manifest at `knowledge/product/governance/mission-process-registry.json` declares the boundary between **Runtime (R)** definitions, **Verification (V)** golden/controlled-failure packs, and **Knowledge (K)** human-facing playbooks and lifecycle runbooks. R is consumed by runtime code, V executes R to detect drift, and K is retrieved for people/context packs without being parsed as executable workflow logic.

### ADF (Agentic Data Format)

A human-readable structured contract between reasoning and execution layers. In Kyberion, ADF is preferred over opaque script fragments.

### Intent

The human request expressed in natural language. In the intended UX, the user starts here rather than with actuator names or raw pipeline JSON.

### Resolution

Kyberion's structured interpretation of the user's intent. Resolution decides whether the request should become a direct reply, a browser operation, a task session, or a durable mission.

### Plan

A short human-readable execution summary such as `PDF を解析 -> レイアウトを復元 -> PPTX を生成`. Plans are what surfaces should show to users instead of raw ADF internals.

### Result

The user-facing account of an outcome, outputs, verification evidence, delivery state and remaining work. A Result can be an answer, an incomplete report or a request for a decision; it does not itself claim successful completion. Per the [harness accountability kernel](../knowledge/product/architecture/decisions/2026-12-02-harness-accountability-kernel.md), a Result also carries the rationale recorded when decisions were made and the requester's acceptance verdict (`accepted`, `accepted_with_edits`, `reworked`, `rejected` or `silent`; silence is not acceptance), and `kyberion explain` renders Results over a time window or work item. See the [outcome model](../knowledge/product/architecture/organization-work-loop.md#92-outcome-artifact-evidence-delivery-and-result).

### Operator Interaction Packet

A human-facing interaction contract that carries clarification prompts, status summaries, delivery summaries, and recommended next actions without exposing raw internal execution details.

### Mission

A governed execution mode for a WorkItem with a bounded lifecycle, evidence and history. Mission operations are managed through `scripts/mission_controller.ts`.

### Mission Context Pack

The bounded, role-scoped context assembled for a mission task: governed instructions, typed scope, relevant knowledge, and task-specific evidence. It is an input pack, not a replacement for the mission record.

### Task Session

A lightweight execution record for conversational work, such as document generation, service inspection, capture flows, and interactive browser assistance. A Task Session can start on its own. Use a WorkItem when the work needs follow-up, reassignment, or board visibility. A workflow that supports linking should reuse the existing WorkItem when one exists and associate the current session when tracking becomes necessary during the conversation. The WorkItem tracks progress while the session keeps the conversation and execution history. Mission promotion follows the work-scope policy independently.

The optional `project_context` associates a session with a project. A mission Task has its own lifecycle and [Task Contract](#task-contract). The scope chain's `session` key records execution lineage.

### Project

The long-lived container of meaning around a body of work. A project can own repositories, missions, task sessions, artifacts, service bindings, and vault references.

### Track

A lane within a [Project](#project) for a release or change. Use a track to
coordinate [Missions](#mission) against a lifecycle model or gate profile and
identify the [Artifacts](#artifact) required to advance. A mission can carry a
track ID when it contributes to that lane.

### Objective

An organizational goal or benefit advanced by one or more projects.

### Deliverable

A committed, verifiable project result with acceptance criteria and an accepting party.
Artifacts and evidence support acceptance. Delivery hands over the accepted result.

### Asset

A durable, governed resource, such as a repository, service, dataset or knowledge collection.
See the [information asset scope model](./developer/improvement-plans-2026-11/INFORMATION_ASSET_SCOPE_MODEL_DESIGN_2026-11-05.ja.md) for custody, disclosure and processing.

### Information Class

What a piece of information is — an invoice, meeting minutes, customer personal data — with its default importance (1–4), tier ceiling, personal-data presence and whether it may be ingested. Product base classes live in `knowledge/product/orchestration/information-classes.json`; a tenant narrows them in its organization information-asset catalog with a `broader` link. Importance is an input to risk judgement and prioritization, never to authorization. An information asset type (`customer.request`, ...) is different: it names the business recipe run on a class. See [information asset classification](./developer/improvement-plans-2026-12/INFORMATION_ASSET_CLASSIFICATION_LOCATION_PLAN_2026-12-02.ja.md).

### Outcome

The intended result of work, expressed as a requested result and success criteria. `outcome-catalog.json` names reusable output patterns; `OutcomeContract` specializes a pattern for a request. An output kind such as `pptx` is not the success criterion. At least one criterion is stated in the requester's own words and verified with the `human_acceptance` method ([harness accountability kernel](../knowledge/product/architecture/decisions/2026-12-02-harness-accountability-kernel.md)).

### Acceptance candidate

A condition or verdict that the prompt hook noticed in the person's own prompt ("done when …", "LGTM", "やり直して") and kept, unconfirmed, in the audit chain (`acceptance_candidate`; `libs/core/governance/acceptance-candidate.ts`). It is not a record and grants or decides nothing. `kyberion now` asks the person once to confirm it, and only `kyberion goal|done --confirm-candidate <id>` turns it into the [Outcome](#outcome) criterion or the verdict on the [Result](#result). An unconfirmed candidate expires; silence is never acceptance. Only the candidate's words are kept, and none when the work is not public. A verdict is captured only when the work is waiting for one and no other candidate waits for confirmation.

### Artifact

The concrete output of work. It can be a file, structured object or external reference. Its role can be primary output, specification or evidence: a screenshot is an Artifact and may support an Evidence claim. Having an artifact reference alone proves neither verification nor delivery.

A [Track](#track) can require an artifact for a gate. Review the artifact against
the gate's criteria and use the [delivery record](#delivery) when distribution
is part of the outcome.

### Delivery

The transport of an artifact or response to a named destination, with a separately recorded delivery state. A Delivery Pack groups material for delivery; creating the pack is not a delivery receipt. A successful send does not prove human readership or acceptance.

### Project Operating System

A document/control model that treats project artifacts as an operating system for decision-making, delivery, validation, and transfer rather than as a loose bundle of documents.

### Organization Work Loop

The parent model of Kyberion: organizational intent becomes governed execution, evidence, and reusable memory. The Intent Loop, Company OS, and Enterprise Operating Kernel framings are projections of this one model, not competing definitions. Canonical: [organization-work-loop](../knowledge/product/architecture/organization-work-loop.md); registered terms and their single definitions: [`concept-registry.json`](../knowledge/product/governance/concept-registry.json).

### Enterprise Operating Kernel

The leadership-facing projection of the [Organization Work Loop](#organization-work-loop): leadership provides intent and approval while the platform resolves, executes, accounts for, and learns from work.

### Lease

Time-bounded, fenced exclusive control of one named resource by one holder; the single primitive behind WorkItem claims, Mission Lease, path and device leases. Implemented by `libs/core/lease/`: `LeaseBackend` (exclusion and fenced records), `lease-terms.ts` (the only code that picks a holder, computes an expiry or advances a fence), `resource-lease.ts` (acquire-now, release-later leases on the backend) and `lease-audit.ts` (one audit shape, `lease.acquire|renew|release|expire`, for every kind). Every lease has a `resource_kind` — `work_item`, `mission`, `path`, `device` or `dot_slot` — and a resource name; WorkItem claims, Mission Lease, Co-Session path leases and video/audio device leases are adapters that pass those and copy the returned terms into their own records. Dot arbitration holds no lease of its own; it reads WorkItem claims. `tests/lease-bookkeeping-boundary.test.ts` fails when code outside `libs/core/lease/` computes a lease expiry, holder or fence. A Lease answers "who holds this right now"; a [Grant](#grant) answers "who may do this at all".

### Human Actuation

A first-class pause where an operator must act outside the agent (CAPTCHA, MFA, OS permission, consent) before work resumes; not a failure. Shared shape: `HumanActuationPause` in `libs/core/contracts/human-actuation.ts`. → [muse-operator-phases-roadmap](../knowledge/product/orchestration/muse-operator-phases-roadmap.md)

### Operator Readiness Report

Shared `ok|warn|fail` doctor projection for operator surfaces (browser bridge, permissions, voice, terminal, Slack/iMessage) with remediating next steps. → [muse-operator-phases-roadmap](../knowledge/product/orchestration/muse-operator-phases-roadmap.md)

### Sealed Handle

An opaque reference (`SMAT-*`) to secret material opened only inside an `onMaterial` sink; plaintext never returns to the caller. → [muse-operator-phases-roadmap](../knowledge/product/orchestration/muse-operator-phases-roadmap.md)

### Mission Lease

A [Lease](#lease) of kind `mission` over a mission, task, bridge, or resource (`libs/core/mission/mission-lease.ts`, on `libs/core/lease/`). It defines who currently holds control of the mission and when that control expires.

### Handoff Packet

The explicit transfer record used when responsibility moves between workers or phases. It carries the current state, evidence, open risks, and the next owner's acceptance boundary.

### Task Contract

A structured unit of delegated work inside a mission. Task contracts define objective, write scope, expected outputs, and acceptance criteria.

### Semantic Brief

A content and intent brief for a visual or other designed artifact. It states meaning, audience, and constraints while leaving presentation choices to the governed design layer. Not to be confused with a [Mission Brief](#mission-brief) (mission admission) or a discussion-room decision brief.

### Mission Brief

A structured admission brief for a mission (`mission-brief.json`, schema `knowledge/product/schemas/mission-brief.schema.json`) that the mission alignment gate evaluates before admission. An **Alignment Brief** is the same artifact once its alignment approval is recorded, and a [Factory Delivery Envelope](#factory-delivery-envelope) may bind to it as its delivery authority. Not to be confused with a [Semantic Brief](#semantic-brief) or a discussion-room decision brief.

### Factory Delivery Envelope

The signed record (SHA-256 over the payload hash) that binds a factory mission's delivery authority — a `standing_mandate` id from `standing-mandates.json` or an approved `alignment_brief` — to its path scope (`allowed_paths`, `scope_out`), merge mode (`auto_low_risk` / `veto_window` / `human_only`) and CI repair bounds. `libs/core/governance/factory-delivery-envelope.ts` issues it and the factory merge gate evaluates it before any automated merge. Not to be confused with [Delivery](#delivery) — transport of an artifact to a destination — nor with a charter's authority envelope.

### Workspace Calendar

The `workspace.calendar` surface op (`libs/core/surface/workspace-calendar.ts`): dated WorkItems, organization operation runs/deadlines and meeting action items projected through the viewer-filtered workspace graph. The Concierge component lives under `work-calendar/` (`WorkCalendar.tsx`) — the shorter directory name refers to the same feature.

### Existing Work Reconciliation

An explicit Mission owner operation that adopts work completed outside normal WorkItem dispatch. It validates a source commit, Evidence hashes, acceptance-criterion mappings, verification records, dependencies, and actor identity before updating `NEXT_TASKS.json`; `record-evidence` alone never completes a task.

### KSMC (Kyberion Sovereign Mission Controller)

The mission lifecycle controller referenced in the charter. It handles mission start, checkpoints, finish, and transactional safeguards.

### OrchestratorSession

A durable, journaled binding between a conversation thread (`surface`/`channel`/`thread`) and the mission it owns (SO-02, `libs/core/mission/orchestrator-session.ts`). At most one active session exists per mission at a time, enforced across processes by claiming a `mission-ownership:<MISSION_ID>` work-item lease alongside the journal entry (SO-03) — not just an in-process check. Creating a session is the explicit ceremony that promotes a conversation thread from "issued this mission" to "owns and may steer this mission"; releasing it (handoff / finish / explicit) ends that authority. See [SURFACE_ORCHESTRATOR_PLAN](./developer/improvement-plans-archive/2026-07/SURFACE_ORCHESTRATOR_PLAN_2026-07-25.ja.md) and the [multi-provider co-execution contract](../knowledge/product/governance/multi-provider-coexecution-contract.md#surface-orchestrator-sessions).

### Surface Orchestrator

A conversation thread (Slack / Telegram / Discord / iMessage / terminal / web) that has been promoted, via an active OrchestratorSession, to mission-owner authority equal to a CLI orchestrator process — able to steer mission lifecycle verbs (checkpoint, gate approval, pause/resume, finish) through the same governed SO-01 facade the CLI uses. This authority is never projected into worker/provider delegations spawned from that process (KD-05 capability tiers, XP-02 env minimization) — see [SO-03 in SURFACE_ORCHESTRATOR_PLAN](./developer/improvement-plans-archive/2026-07/SURFACE_ORCHESTRATOR_PLAN_2026-07-25.ja.md).

### NHI (Non-Human Identity)

An agent or service acting in the system as a first-class, durable identity rather than an ad-hoc string. Kyberion's canonical record is `AgentIdentityRecord` (NI-01, `libs/core/agent/agent-identity.ts`): a journal-backed `nhi_id` (`kyberion://agent/<tenant>/<org|_>/<slug>`, [Concept Model v2 D3](../knowledge/product/architecture/decisions/2026-11-10-concept-model-v2.md): the tenant is required, `_` means no organization inside the tenant, and there is no `default` organization fallback) with an accountable human owner, a scope affiliation (tenant / organization / project / mission / task), and a lifecycle state. An identity that belongs to no tenant at all (person-scope onboarding agents, runtimes started with no tenant in scope) is written `kyberion://agent/_/_/<slug>`: `_` in the tenant position formally means "no tenant" (owner decision 2026-11-10), just as `_` in the organization position means "no organization"; `_` is never a tenant slug. The pre-D3 `kyberion://agent/<org>/<slug>` ids resolve as aliases for one release after `pnpm nhi migrate-ids --apply`. The older representations — in-memory `agentId`, role strings, persona, `peer_id`, `resource_id`, provider — are attributes or projections of this record, never identities of their own (provider and model are hints, per AO-05). Retirement is terminal and enforced at use time: with `KYBERION_NHI_ACTOR=enforce`, a retired identity's claims and dispatches are refused. See [NHI_IDENTITY_MAPPING](./developer/NHI_IDENTITY_MAPPING.md).

### Delegation chain

The ordered record of who acted on whose behalf across a delegation (NI-03, `libs/core/mission/delegation-chain.ts`): `user:<id> → orchestrator → worker → sub-worker`, one element appended per hop, each carrying the scope granted at that hop. Attenuation is fail-closed — a child's `granted_scope` may never exceed its parent's — and the chain is stamped into the execution ledger, traces and audit chain so a full chain can be reconstructed from audit alone. Same shape as RFC 8693's nested `act` claim.

### ActorContext

The attribution projection carried through a call: actor reference, `ScopeContext`, and the effective authority (`role`, `persona`, `authorities`, `sudo`) (`libs/core/authn/actor-context.ts`). Its `provenance` is `claim` (the dispatch claim holder) or `explicit`; it is never authentication proof or an authorization grant.

### Task-scoped grant

A short-lived, audience-bound authority issued to one NHI for one task (NI-04, `libs/core/task/task-scoped-grants.ts`): `{grantee_nhi_id, scope, audience: {mission_id, task_id?}, expires_at}`. It is served only inside its declared mission/task, expires within 24h at the latest, and is revoked when the task finishes — so least privilege comes from grants that die, not from standing permissions. The internal analogue of RFC 8707 audience restriction.

### NHI offboarding

Retiring the identities that belonged to a scope when that scope closes (NI-05, `libs/core/agent/nhi-lifecycle-governance.ts`): mission finish/archive retires the mission's identities, tenant/project offboarding retires theirs. The inverse check — a non-retired identity whose scope no longer exists — is an _orphan NHI_, surfaced by baseline-check (layer L9 → `needs_attention`) and in the operator packet's NHI ledger. OWASP ranks improper offboarding as the #1 non-human identity risk, which is why this is a lifecycle hook rather than a periodic cleanup.

## Surfaces and channels

One canonical term per layer; the aliases are names you will meet in code, docs, or the UI, and all of them mean the canonical term. Surface roles are defined in `knowledge/product/governance/surface-roles.json`; the operator map is [SURFACES](./SURFACES.md).

| Layer                                           | Canonical term | Aliases you may see                                     | Level     |
| ----------------------------------------------- | -------------- | ------------------------------------------------------- | --------- |
| What a human meets                              | **Surface**    | entry point, 入口, screen                               | first-win |
| A web UI surface                                | **Display**    | UI surface, headless surface, `presence/displays/*` app | advanced  |
| The runtime that hosts surfaces                 | **Presence**   | `presence/` layer                                       | advanced  |
| An external-facing process outside core         | **Satellite**  | external bridge, `satellites/*`                         | advanced  |
| Chat-service connection                         | **Bridge**     | chat bridge, Slack/Telegram/Discord/iMessage bridge     | advanced  |
| The delivery/ingress contract bridges implement | **Gateway**    | surface gateway, channel gateway                        | advanced  |
| A named conversation/delivery route             | **Channel**    | surface channel, outbox channel                         | advanced  |
| A local capture screen                          | **Pad**        | capture pad, Capture desk                               | first-win |
| The CEO-secretary surface and shared shell      | **Concierge**  | 秘書室, Kyberion server                                 | first-win |
| The shared menu rail (seven destinations)       | **Front Desk** | フロントデスク, front-desk nav                          | first-win |

A **Stance** is not a surface layer; it is the acting-for selection — see [Stance](#stance).

### Surface

**(first-win)** A human-facing entrance to Kyberion, each with exactly one role: Concierge (decide; it also hosts the operations console that used to be the Chronos Mirror surface), Presence Studio (companion), Operator Surface (audit monitor), Computer Surface (hands-on mirror), Customer Room (a customer decides through an invite link), the terminal home / HUD, the chat bridges, and the local capture pads. Surfaces never own missions; they read and write through governed APIs and the Surface Outbox. Role badges and the map live in [SURFACES](./SURFACES.md).

### Display

**(advanced)** A surface that is a web UI served from `presence/displays/<name>/`: concierge, presence-studio, operator-surface, computer-surface, customer-room and the developer A2UI viewer a2ui-host. Two more directories live there without being a web UI of their own: chronos-mirror-v2 is now only a redirect app (pages → Concierge `/ops`, API → Concierge `/api/ops`), and terminal-hud is a terminal TUI. The role-bearing displays render through the shared `kyberion-base` A2UI catalog. "Display" names the implementation form; "surface" names the role it plays.

### Presence

**(advanced)** The `presence/` runtime layer: `displays/` (the UI surfaces above), `bridge/` (the nexus daemon and channel registry that route stimuli between surfaces and the core), and `sensors/`. It is where Kyberion is "present" to a human; it is not a user-visible product name.

### Satellite

**(advanced)** A component under `satellites/` that runs outside the core process and talks to an external system or native API: the chat bridges (`slack-bridge`, `telegram-bridge`, `discord-bridge`, `imessage-bridge`), `voice-hub`, and the native helpers `fluid-audio-cli` and `macos-camera`.

### Bridge

**(advanced)** A satellite that connects one external chat service to Kyberion. It normalizes inbound events into governed artifacts and renders outbound updates from the Surface Outbox. A bridge is the concrete process; the contract it implements is the **Gateway**, and the route a message travels on is a **Channel**.

### Channel (delivery route)

**(advanced)** A named delivery route for one surface or chat conversation, backed by a per-surface outbox under `active/shared/coordination/channels/<surface>/outbox/` and declared in `presence/bridge/channel-registry.json`. See [Channel Outbox](#channel-outbox) and [Gateway](#gateway).

### Pad

**(first-win)** A localhost-only (127.0.0.1) capture screen for something already on your desk — a sketch, meeting notes, a screenshot, a file, the clipboard, today's TODO. `pnpm pads` serves all of them from one **Capture desk** (port 8160); each record is stored in the server-derived tenant/tier partition and never starts a mission or sends anything on its own. The legacy per-pad ports (8147…) apply only when a single pad is started directly.

### Concierge

**(first-win)** The CEO-secretary surface (秘書室, `presence/displays/concierge`, port 3050) and the one shell a person works in. It answers "what do I need to decide now?" and hosts all seven [Front Desk](#front-desk) destinations: ホーム `/`, あなた待ち `/inbox` (approvals, decisions, reviews), 仕事 `/work` (missions, work items, requests), 組織 `/org`, 資料 `/library` (deliverables, knowledge, minutes, intake), 運用 `/ops` and 設定 `/settings`; plus `/first-job`, `/help`, first-run setup (`/setup/first-run`) and `/management`. A company switcher in the rail narrows what is shown to the selected tenant. 運用 (`/ops`, API under `/api/ops`) is the **operations console** — the screens and API that used to be the separate Chronos Mirror surface (agent operations, surface control, diagnostics, Discussion / Dialogue Room, automation). The rail enables it for an owner only; the API authorizes each request from the Concierge viewer: `readonly` to read, `localadmin` plus the mutation gate to intervene, except that `POST /api/ops/knowledge-feedback` and `POST /api/ops/plan-preview` accept a `readonly` viewer and `/api/ops/healthz` is unauthenticated. Code comments and changelog fragments call this Concierge-hosted shell the **Kyberion server** ("Kyberion server phase 2" names the move of Home, Progress, first-job, hearing and conversation from Presence Studio); it is the same thing, not a separate component. For the other uses of the word, see [Concierge names](#concierge-names).

### Front Desk

**(first-win)** The shared menu rail rendered by both Concierge and Presence Studio, built from `libs/core/surface/front-desk-nav.ts`: seven top-level destinations — ホーム (home), あなた待ち (needs you), 仕事 (work), 組織 (organization), 資料 (library), 運用 (operations), 設定 (settings) — each role-gated by Member Role, and all hosted by Concierge. Destinations that left the rail (頼む `/ask` and the Studio home on Presence Studio; first-job, help and progress on Concierge) are still resolved from the same file as links. One implementation, two rendering surfaces, so a person sees one menu.

## Lifecycle terms

### Onboarding

The phase where environment safety and identity are established, typically via `pnpm onboarding`.

### Alignment

The planning and intent-definition phase. Work should not begin physically until goals and strategy are clear.

### Recovery & Resilience

The automatic resume/self-healing phase entered when a stale `.kyberion.lock` or interrupted mission state is detected.

### Mission Execution

The phase where actual changes are made and validated.

### Review & Distillation

The cleanup and learning phase. A finished mission is _distilled_ into memory candidates, and approved candidates are _promoted_ into knowledge (see [Memory Candidate](#memory-candidate)).

## Architecture terms

### Sandbox

A principal-bound execution unit with an authority envelope, an execution substrate, and a governed promotion boundary. See the [Sandbox model](../knowledge/product/architecture/sandbox-model.md).

### Brain

The reasoning/planning layer that interprets intent, chooses procedures, and shapes execution.

### Intent Layer

The human-facing layer where requests, clarification, status explanations, and next actions are handled.

### Control Layer

The operational governance layer where missions, projects, phases, gates, leases, and ledgers are managed.

### Knowledge Layer

The reusable layer for procedures, schemas, templates, policies, catalogs, and profiles.

### KnowledgeHint

Structured hint stored in `knowledge/product/hints/`. Contains topic, hint text, source, confidence score, and tags. Queryable at runtime by actuators.

### Spinal Cord

The actuator layer that performs the physical work chosen by the reasoning layer.

### Execution Layer

The deterministic layer where actuators, pipelines, generated plans, and governed artifact output run.

### Feedback Loop

Automated mechanism that connects execution results (Traces) back into the knowledge layer (Hints) and schedule management. Implements closed-loop between Phase 4 (Execution) and Phase 5 (Review).

### Memory Layer

The layer where evidence, reports, distillation output, and accumulated operational history are retained.

### Nerve System

Kyberion's background messaging, daemon, and observability model. See `docs/developer/architecture/NERVE_SYSTEM_GUIDE.md`.

### Runtime Supervisor

The runtime ownership registry for PTY sessions, agent runtimes, and services. It tracks liveness, idle reaping, and resource snapshots.

### Packaging Contract

The repo-wide import boundary rule that keeps `pnpm` workspaces, Next, Node scripts, and tests aligned.

In practice this means:

- runtime code imports `@agent/core` through public package entrypoints
- `src/` and `dist/` are internal layout details
- `@agent/core` subpath imports are explicit and extensionless

Reference:

- `docs/PACKAGING_CONTRACT.md`

### Agent Runtime Supervisor

The operational front door for agent runtimes. It owns runtime ensure, ask, refresh, restart, stop, and prewarm flows so callers do not spawn providers independently.

### CLI Subagent Team Mode

An execution surface where a team of subagents runs entirely inside one CLI harness session (Claude Code Agent tool / Agent SDK `agents`) instead of the agent-runtime A2A bridge — a thin adapter over the same CLI-independent contracts used everywhere else (team roles, KD-05 capability profiles, task contracts, context packs), not a second connection mechanism. Hub-and-spoke: the main CLI session stays mission owner, subagents never message each other directly. Best suited to short-lived, read-mostly, in-session work; see [Execution surface selection](../knowledge/product/architecture/agent-mission-control-model.md#11-execution-surface-selection) for the deterministic routing rubric against agent-runtime, and [CLI_SUBAGENT_TEAM_PLAN](./developer/improvement-plans-archive/2026-07/CLI_SUBAGENT_TEAM_PLAN_2026-07-25.ja.md) (CT-01–04) for the implementation plan.

### Service Runtime

The governed lifecycle wrapper for long-lived services such as ComfyUI. It tracks probe availability, managed runtime paths, provisioning intent, and pinning separately from the service endpoint catalog.

### Capability Boundary

The canonical mapping from a user goal to the actuator that should own it; see [CAPABILITIES_GUIDE.md](../CAPABILITIES_GUIDE.md#capability-boundaries).

### Reflex

A predefined automatic response, often expressed declaratively in ADF instead of TypeScript.

### Pulse

A shared runtime health/state signal, surfaced through per-daemon heartbeat files under `active/shared/runtime/heartbeats/<daemon-id>.json`.

### Coordination Store

The mission-local and global storage model for task claims, handoffs, reviews, mailboxes, leases, and event streams. The mission-local `coordination/bus.jsonl` is the owner's append-only _record_ of the handoffs and review requests it sent to workers (`mission-coordination-record.ts`), not a delivery path: workers receive tasks through the agent execution port.

### Control Plane

The layer that decides which mission, agent, or session should handle an external request. It is distinct from raw channel ingestion and from channel feedback delivery.

### OnErrorConfig

Pipeline step error handling configuration. Supports `skip` (continue), `abort` (stop), and `fallback` (execute recovery steps) strategies.

### Orchestration Worker

The deterministic event worker that reacts to mission control-plane events, prewarms agent runtimes, emits A2A task requests, and reconciles mission artifacts back into durable state.

### Gateway

A channel-facing ingress component that receives external events and normalizes them into governed internal artifacts. Examples include the Slack bridge and the operations-console API (Concierge `/api/ops`, formerly the Chronos API).

### Channel Outbox

A surface-scoped delivery queue under `active/shared/coordination/channels/<surface>/outbox/` used to return deterministic approved updates to external systems such as Slack and Chronos.

### Service Binding

A governed authenticated access contract for an external service. Service binding resolves service-scoped credentials or session material without turning the channel gateway into the credential source of truth.

Service bindings should be read together with:

- `Project`
  - the long-lived context that owns the relationship
- `Artifact`
  - what may be delivered through the relationship
- `Vault`
  - where the secret material is actually governed

### MCP Facade

The governed inbound MCP server (`mcp-server-cowork`, `pnpm mcp:server`) that exposes `kyberion.*` tools to LLM clients. It is not a pass-through of the HTTP API or of every actuator op: the MCP tool catalog (`knowledge/product/governance/mcp-tool-catalog.json`) lists each tool with its band (discover / act / govern), allowed caller roles, allowed tiers and whether it needs human approval, and a tool without a catalog entry is refused. The HTTP `kyberion.request.*` tools belong to a separate, default-off server. Model: `knowledge/product/architecture/mcp-facade-model.md`.

### MCP Caller Identity

The tenant, principal, caller role and NHI an MCP server process runs as. It is resolved in one place (`resolveMcpServerIdentity` in `libs/shared-network/src/mcp-request-context.ts`) from the server's own environment, never from tool arguments; a tenant passed by a client can only match the bound tenant. The caller role (`operator` / `agent` / `cowork` / `service`) decides which MCP tools may be called. It is separate from the process's Authority Role, which decides what the process may read and write.

### MCP Client

Kyberion's one outbound client for external MCP servers: `executeMcp` (stdio) and `executeRemoteMcp` (HTTP) in `libs/core/service/service-engine-execution.ts`, reached through service-actuator `mode: mcp` and run as a governed external operation. The opposite direction is the MCP Facade.

### Credential Reference

A non-secret name resolving an API key, token, or session credential through the
governed secret plane. A model ID selects a model; it is not a credential identity.

### Credential Allocation

An explicit permission for a consumer tenant to use a credential reference under
defined restrictions. It is distinct from registration, scope selection, and
backend activation. Local management uses human-approved `credential.use` standing
grants. A configured external task resolver remains authoritative when present.

### Task Credential Binding

An in-memory supply of credentials bound to a verified tenant/mission/task identity
at trusted dispatch. Missing tenant credentials cannot fall back to operator keys.
The binding does not itself grant tool/service authority or external data egress.

Canonical lifecycle, implementation status, and evidence boundaries:
[Credential lifecycle, allocation, and execution](../knowledge/product/architecture/api-credential-proof-boundary.md).

### Specialist Team

The internal set of specialists Kyberion assigns to a request, such as a browser operator, document specialist, knowledge specialist, or mission lead. Users usually interact with one front-facing assistant while the specialist team works behind it.

### Team Role vs. Org Role

Two distinct, non-interchangeable role concepts that are easy to conflate (the other role words — Member Role, Authority Role and the deprecated Execution Persona — are in [Role terms](#role-terms)):

- **Team Role** (`teamRole`): the per-task execution role assigned by `mission-team-plan-composer.ts` from a mission's team template (`knowledge/product/orchestration/mission-team-templates.json`, e.g. `owner`/`planner`/`implementer`/`reviewer`/`tester`/`experience_designer`). It selects the working-principles addendum (`libs/core/workforce/working-principles.ts`) and gates artifact-review behavior in `mission-orchestration-worker.ts`. Team-template role names are not always the canonical addendum key (e.g. `tester` canonicalizes to `qa`, `experience_designer` to `designer`) — any code branching on team-role identity must compare `canonicalizeTeamRole(teamRole)`, never the raw string, or aliased roles silently miss the behavior their canonical role is supposed to get.
- **Org Role** (mission-state and team-plan field `org_role`, historically "Assigned Persona" / `assigned_persona`; selected with `--org-role` on `mission_controller start` and `compose_mission_team`): the one org-chart role assigned to a whole mission at activation (e.g. `product_manager`, `qa_lead`, `solution_architect` — the role directories under `knowledge/product/roles/{persona}/`). `syncRoleProcedure` mirrors that persona's `PROCEDURE.md` into the mission directory once at activation; it is then injected into the first task prompt as a one-shot dynamic injection (see `buildRolePersonaProcedureInjectionProvider` in `mission-orchestration-worker.ts`). A mission started without an explicit `--org-role` defaults to `worker`, which has no corresponding role directory — no procedure gets injected in that case. Each role directory holds the Org Role card `role.json`: its `role_class` (`system`, `mission`, `context`) and its `default_grant` — `authority_role` (an Authority Role card, or `null`), `base_role` (the base Authority Role short name) and `execution_mode`. The card only points at registry entries and grants nothing by itself; `knowledge/product/governance/role-authority-map.json` is generated from the cards by `pnpm kyberion sync org-role-grants`, and the `org-role-grants` gate fails on drift or on a pointer the registry does not have.

### Evidence

Recorded support for a claim about work, linked to its context, source and verification method. Verification evidence names the success criterion it supports; worker-reported checks remain reports until the existing verification/review gate accepts them. Evidence can refer to an Artifact, execution trace, review or approval record.

### Delivery Actuator

An actuator that sends approved responses or UI events back to external channels. In the current model, `presence-actuator` is the primary delivery actuator for Slack-style channel feedback.

### DocumentDesignProtocol

Generic base type for document format design protocols. Implements a dual-layer model: semantic (editable) + raw (lossless preservation). Parameterized by format-specific semantic type.

### Artifact Actuator

A governed actuator for reading, writing, listing, and appending coordination and observability artifacts under approved runtime paths such as `active/shared/coordination/` and `active/shared/observability/`.

### Approval Request

A governed request for a decision on a specific action or effect. The Approval Store owns its decision and apply history.

### Decision Record

A versioned entry in the Decision Ledger for a choice about an item and key within a case. Its basis identifies the sources and versions used by the decider.

### Approval Actuator

A narrow actuator for creating, loading, deciding, and listing human approval requests without mixing that state machine into gateways or generic file operations.

### Chronos Gateway

The authenticated interactive control API of the operations console. It is served by Concierge under `/api/ops` (pages under `/ops`); `presence/displays/chronos-mirror-v2` only redirects old URLs there and authorizes nothing. Every `/api/ops` route except `/api/ops/healthz` resolves the Concierge ViewerContext fail-closed before serving data (`presence/displays/concierge/src/lib/ops/ops-request-guard.ts`). It can manage runtime sessions and summarize delegations, but it is not the authoritative mission owner. The `chronos` names that remain (`chronos_gateway`, `chronos.*` operation ids, `ChronosAccessRole`) are historical identifiers of this console.

### Chronos Operator

The read-only operations-console access level mapped to `chronos_operator`. It can inspect mission state, recent control-plane activity, runtime leases, and delivery backlogs without mutating system state. At the HTTP layer this corresponds to the `readonly` viewer role.

### Chronos Local Admin

The bounded local control-plane access level mapped to `chronos_localadmin`. It can invoke deterministic backend actions such as mission control, runtime remediation, and surface control, but it still does not become the mission authority itself. At the HTTP layer this corresponds to the `localadmin` viewer role.

### ViewerContext / Viewer Scope

The request-scoped principal resolved server-side by a surface adapter: a viewer role (`readonly` | `localadmin`), operation permissions, and allowed tenant, organization, project, and tier sets (`tenant_slugs`, `organization_ids`, `project_ids`, `tier_access`). Headless operations declare `required_permissions` and are evaluated through the shared `SurfaceAuthorizationContext`; query parameters may only narrow the viewer's allowed set, never widen it. This is the internal authorization boundary for OSS/self-hosted/FDE surfaces, not hosted SaaS user management. The operations console (Concierge `/api/ops`, formerly Chronos) keeps `KYBERION_VIEWER_SCOPE=off|warn|enforce` as a migration/telemetry setting, but every mode denies an unregistered tenant; `warn` records the attempted expansion before denying it. The viewer role is one type, `SurfaceViewerRole` (`libs/core/foundation/surface-viewer-role.ts`, re-exported from `libs/core/surface/surface-authorization.ts`); `ChronosAccessRole`, `SurfaceAuthorizationRole`, `HeadlessViewerRole` and `PluginViewRole` are deprecated aliases of it (it is planned to fold into [Member Role](#member-role)). In Concierge, `src/lib/viewer-context.ts` owns the projection to `SurfaceAuthorizationContext` (personal tier masked), the tier resolution and the viewer error response for every route, the operations console (`/api/ops/*`, `src/lib/ops/ops-viewer.ts`) included; the authority role a request executes under differs per route family and is listed in `src/lib/viewer-execution-role.ts`. Operations guide: `docs/developer/CHRONOS_VIEWER_SCOPE_OPERATIONS.ja.md`.

### Channel (interaction context)

An external interaction context such as Slack or Chronos. A channel may have multiple concrete ports for ingress, egress, and streaming.

### Port

A concrete ingress or egress interface of a channel, described by role, directionality, transport, binding, durability, and approval mode.

### Surface Agent

A lightweight channel-local agent that improves interaction quality, context shaping, and handoff preparation without becoming the durable mission owner.

### Surface Outbox

The generic delivery contract shared by surfaces. Workers enqueue system updates there; bridges and control surfaces consume and render them asynchronously.

### Runtime Lease Doctor

The diagnostic view that inspects runtime lease metadata, finds stale/orphaned/error runtimes, and recommends or triggers remediation actions such as stop or restart.

### System Actuator

The actuator class for local short-lived shell, OS, and file-control operations. It is distinct from channel gateways and from authenticated service binding.

## Organization and tenancy terms

### Organization Operating Model

The control plane for running an organization beyond individual missions: purpose, operational state, domains, capabilities, services, routine operations, incidents, cadences, decisions, and learning candidates, stored under `active/organizations/{tier}/{tenant}/{organization}/state/` and mutated only via the `pnpm organization` facade (`libs/core/organization/organization-operating-model.ts`).

### Work Shape

The `work_shape` of a top-level WorkItem: what kind of work it is — `solution_project`, `service_operation`, `routine_operation`, `incident_response`, `governance_cadence`, or `improvement_experiment`. It distinguishes running the organization from building solutions.

### Dot (Resident Dot)

An always-on resident agent holding a standing responsibility across sessions, declared by a **dot charter** (`dots/*.json`, schema `knowledge/product/schemas/dot-charter.schema.json`): goal (with key results), attention triggers (`cron` / `watch` / `wake` / `probe` / `event`), an _existing_ authority role (a charter never grants authority), a decision floor over the autonomous-ops gate, and notification routing. Acts as `dot:<id>` on WorkItems, approvals and the audit chain; inspected via `pnpm kyberion dot list` and `dot status`. → [resident-dot-model](../knowledge/product/architecture/resident-dot-model.md) · [dots/README](../dots/README.md)

**Proactive preparation** uses `goal.signal_probes` for observations and
`notification.signal_alerts.mode` for triage. `shadow` records the proposed
route and keeps immediate inbox delivery. `prepare` applies the routing policy
and adds follow-up options. A routing preference from operator feedback
requires human approval before use. Run `pnpm kyberion dot status <dot-id> --json`
and inspect `signal_triage` for the latest proposed and applied routes. →
[Proactive signal alerts](../knowledge/product/architecture/resident-dot-model.md#proactive-signal-alerts)

### Accountability Charter

A standing declaration by an accountable human of the authority envelope and loss appetite the agent may act within; actions inside it run without per-action approval, actions outside it escalate, and work without one runs in safe mode.

_Transitioning_ ([harness accountability kernel](../knowledge/product/architecture/decisions/2026-12-02-harness-accountability-kernel.md)): today the charter is tenant-scoped (authority envelope with spend limits, deputies and validity, plus loss appetite; `libs/core/governance/accountability-charter*.ts`), is wired only to the call sites listed in its plan, and its absence falls back to per-action approval. The decided target makes it the default delegation boundary, adds person-scope charters, and replaces the fallback halt with safe mode. The charter bounds delegation of existing authority. An eligible action within an active charter may run with accountable-human attribution and no per-action approval. A delegation miss can fall back to individual approval when the policy and execution boundary allow it. A hard stop blocks execution. See the [external-operation decision table](../knowledge/product/architecture/scope-governance-plane.md#外部操作1件の認可). Owners sign it in Concierge Settings › Organization and members; `approval_inbox charter` reports what ran under it. A narrow person-scope charter signed on a surface (not agent-relayed) puts `kyberion now` in the light lane when the work is public tier and nothing has escalated. Narrow means no external effects or operations, zero spend, no irreversible action, public data only, and no decision-rights override. In that lane, accumulation triggers alone do not require a mission. Distinct from a dot charter and from the Charter (`AGENTS.md`).

### Run Manifest

The statically compiled answer to what one pipeline run may do (`libs/core/pipeline/run-manifest.ts`): the scope derived from where the pipeline file lives, the model and secret requirements, and the **Effect Manifest** — the external operations the run can perform, each with its target, allowed page origins, argument origins and occurrence bound. The project-trust approval card shows it in plain language; approving it issues a manifest-bound Accountability Charter (scope kind `run_manifest`) that admits exactly those effects at run time, still with a review artifact, once-only commit and audit per step. Any file edit changes the manifest hash and voids it. Not a [Plan](#plan) (a user-facing summary). → [pipeline-run-manifest-model](../knowledge/product/architecture/pipeline-run-manifest-model.md)

### Run Principal

Who a pipeline run executes as: `attended` (a TTY is present and it resolves to an active Member) or `unattended` (a dispatched worker or standing Dot). It decides whether out-of-manifest effects are asked interactively or suspended for approval. It is not a credential exception: model credentials still follow [Credential Custody](#credential-custody). → [pipeline-run-manifest-model](../knowledge/product/architecture/pipeline-run-manifest-model.md)

### Scope Envelope

The two-layer record (`identity` snapshot + attenuable `policy`) minted at dispatch boundaries so a delegation can only narrow, never enlarge, its parent's scope. → [scope-governance-plane](../knowledge/product/architecture/scope-governance-plane.md)

### Decision Card

The plain-language card on an approval request: the question, recommendation, why a human is needed, reversibility and what happens if nobody answers. The autonomous-ops gate assigns each decision one of four levels: `none` / `fyi` (run, appear in the digest), `veto` (proceeds unless the operator objects within a veto window), `decide` (waits). Chat surfaces accept `appr:<id>:approve|reject|changes|explain` replies.

### Discussion Room / Dialogue Room

A section of the operations console in Concierge (`/ops?section=discussion`; `/ops/discussion` redirects to it) where a goal is worked out with a facilitated team of agents drawn from the organization's agent pool (Discussion Room), or with a facilitator that keeps a live goal card with a readiness score (Dialogue Room). Conclusions become a decision brief; kept next steps become WorkItem proposals and mission-start requests only after a human approves. → [discussion-room](../knowledge/product/architecture/discussion-room.md) · Dialogue Room: `presence/displays/concierge/src/components/ops/DialogueRoom.tsx`

### Team Channel

A shared Slack channel declared `team` in `KYBERION_SURFACE_CHANNEL_MODES` (`tenant_slug`, `max_tier`, `approvers`). Kyberion answers only when @mentioned or inside joined threads, resolves speakers to organization members (`pnpm organization member link-identity`), runs each turn on a tool-less per-tenant/tier runtime, and routes real work through tenant-scoped mission proposals.

### Event Intake

The loopback, HMAC-authenticated `event-intake-surface` (`POST /events/<source>`) that turns external events (e.g. GitHub `workflow_run`) into resident-dot wakes. Sources are disabled in `event-intake-policy.json` until enabled per host with `KYBERION_EVENT_INTAKE_SOURCES`. Exposed publicly only through **public ingress** (`pnpm kyberion ingress up`, manifest `ingress.allowed` opt-in plus an approved `ingress:expose` request).

### Execution Shape

The `execution_shape` field in the intent-coverage matrix describing the selected execution rung: `direct_reply`, `actuator_action`/`browser_session`, `task_session`, `pipeline`, `mission`, or `project_bootstrap`. It selects how an intent runs and is the only execution vocabulary: route families and resolution shapes are projections of it (`libs/core/contracts/execution-shape.ts`), and the dot charter declares the shapes it may dispatch as `allowed_execution_shapes` (the old `allowed_work_shapes` key is a deprecated alias for one release); dot proposals, the dot action ledger and dot WorkItems name it `execution_shape` / `requested_execution_shape` (ledger rows written before the rename keep `work_shape` and are read through a versioned mapping, `libs/core/dot/dot-action-ledger-version.ts`). `work_shape` describes what kind of work a `WorkItem` is, so the two fields are not interchangeable.

These are orthogonal axes: changing the operating mode does not by itself choose the execution rung, and choosing a rung does not redefine the operating mode.

The legacy `resolution_shape: task_session` also represents `pipeline`, `browser_session` and `actuator_action`. It cannot be inverted into a specific Execution Shape or used as proof that a Task Session record exists. Display the canonical `execution_shape` when present; when it is absent, the legacy task classification means that the execution method was not recorded. Ask displays use this distinction without changing execution or approval decisions.

### RoutingDecision

The one decision the intent resolver emits per request: intent id, Execution Shape, authority level, delivery mode and promotion verdict. Only the intent resolver reads utterance text; surfaces are adapters that consume this decision, and the promotion verdict comes from `work-scope-policy.json` alone. The contract is `libs/core/contracts/routing-decision.ts`; `resolveRoutingDecision` (`libs/core/intent/routing-decision.ts`) resolves once and the intent gateway carries the decision downstream as `routing_decision`. Utterance text is read only through the resolver entry, `libs/core/intent/intent-resolver-entry.ts` (enforced by `tests/intent-resolver-entry-boundary.test.ts`); the shared surface conversation (Slack, voice, terminal), the front desk and discussion outcomes consume what it returns, and per-surface routing rules are resolver input facts. Resident dots are adapters too: a dot never reads utterances, so dispatch and the executor build the decision for its charter-bounded shape (`libs/core/dot/dot-routing-decision.ts`) and refuse work the policy would route to another shape.

### WorkItem

The trackable unit of work (an Issue). Tracked work can run through a Mission, Task Session, Pipeline or dot run. Steps that need ownership are child WorkItems that carry the lease. Every view (kanban, activity board, organization view) is a projection of the same records (`libs/core/workforce/work-coordination.ts`); boards show top-level WorkItems by default, each with its step progress, and a step opens inside its Issue.

**Parent status from steps** (`resolveParentStatusSync` in `libs/core/workforce/work-item-hierarchy.ts`, applied after every step write by `work-item-parent-status.ts`). The aggregate of the steps is: every step archived → archived; every step done or archived → review; any in progress or review → in progress; any blocked → blocked; some finished → in progress; any ready → ready; otherwise backlog. Whether the parent takes it, first match wins:

| Parent                                                | Result                                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| has no steps                                          | keeps its status                                                                                |
| is done or archived                                   | keeps it — a person closed the Issue                                                            |
| is claimed (active lease or held effect)              | keeps it — the holder owns it                                                                   |
| status was set directly while it had steps (`manual`) | keeps it until handed back (`statusFromChildren`)                                               |
| aggregate equals its status                           | no write (idempotent)                                                                           |
| aggregate is archived                                 | keeps it — withdrawn steps never close an Issue                                                 |
| was aggregated before (`status_origin: children`)     | takes the aggregate                                                                             |
| was never aggregated                                  | takes the aggregate only when it moves forward (backlog → ready → in progress/blocked → review) |

See [Units of work](#units-of-work) for the transition.

### WorkItem Context

The typed identity chain on a work item: applicable references from `tenant_slug → organization_id → project_id → mission_id → task_id`, plus `work_shape`. The fields are optional in `WorkItemContext`; `normalizeWorkItemContext` supplies the project bucket `default` and Work Shape `routine_operation` when absent. That bucket does not prove that a managed Project exists. `session` is the innermost key of `ENTITY_SCOPE_HIERARCHY`, but is not a field of `WorkItemContext`. This is the canonical containment order — the same one `ENTITY_SCOPE_HIERARCHY` declares and `normalizeWorkItemContext` serializes ([entity-scope-hierarchy](../knowledge/product/architecture/entity-scope-hierarchy.md)). Context is identity; `labels` are search facets only. Legacy items without typed context are resolved from metadata/labels with a `quality` warning until backfilled.

For the default-bearing WorkItem context fields, `context_origin` records `explicit` or `default` on new records. Unchanged values preserve their origin on update; changed values are explicit. A missing origin on an older record remains `unknown`, including after legacy migration. Visibility projections expose the distinction in `field_sources`; the existing aggregate `source` describes where the context was read, not whether each value was deliberately supplied. None of these fields proves a managed Project exists or grants authority.

### Work Visibility Scope

One of six projections over the same work items, each answering a different operator question: `organization`, `home`, `work_items`, `operations`, `missions`, `governance` (`libs/core/workforce/work-visibility.ts`). Combined with a view filter (`all` / `actionable` / `active` / `history`) and the viewer's allowed tenant set.

### Managed Project

A governed project record with lifecycle controls (create / update-status / archive / reconcile) behind the `pnpm project` facade, sitting between missions and the organization operating model.

### Tenant

The contract and isolation boundary identified by a `tenant_slug` (pattern `^[a-z][a-z0-9-]{1,30}$`), with its own confidential data, its own identity/approval flow, and its own audit posture. A tenant contains one or more [Organizations](#organization-and-tenancy-terms) (departments, business units); "Company" is an alias for tenant, not a third level (the Company OS framing of the [Organization Work Loop](#organization-work-loop) is a projection of the work model, not a tenant) — `resolveCompany` (`libs/core/organization/company.ts`) resolves the company as the tenant and has no store of its own. Each organization keeps its own profile at `knowledge/confidential/{tenant-slug}/organizations/{org}/organization-profile.json` (the tenant-root `organization-profile.json` is read as a fallback for one release; migration `0004-organization-profile-home` moves it). Each tenant has an isolated knowledge root (default `knowledge/confidential/{tenant-slug}/`); cross-tenant access is deny-unless-brokered and audited. Tier and partition are an orthogonal axis, so `public` / `confidential` / `personal` / `shared` can never be a tenant slug (`RESERVED_SCOPE_NAMES` in `libs/core/entity-scope.ts`).

### Tenant Registry

The single source of tenant definitions (`libs/core/organization/tenant-registry.ts`; profiles under `knowledge/personal/tenants/`). Unregistered tenants cannot be silently operated on; CI guards drift via the `tenant-registry` gate (`pnpm check --only tenant-registry`).

### Tenant Group

A named set of tenants sharing a `knowledge/confidential/tenant-groups/{group}/` prefix for deliberately shared knowledge, without weakening per-tenant isolation.

### Co-Session

The mission-optional coordination layer for provider CLI processes sharing one checkout: presence, cooperative path leases, blackboard notes and handoffs; never an authorization boundary. The participants are provider CLIs (`claude` / `codex` / `agy` / …) on one working tree, so no peer listener is involved. Choose it over Peer Messaging by participant type, shared state and trust boundary, not by `localhost`. Durable ownership stays with WorkItems and `mission_controller`. → [co-session-coordination](../knowledge/product/architecture/co-session-coordination.md) · [agent-communication-layer-model](../knowledge/product/architecture/agent-communication-layer-model.md)

### Peer Messaging

Signed, tenant-scoped message transport between distinct enrolled Kyberion runtimes; a transport receipt is not work acceptance. Also called the Tenant Peer Mesh. Envelopes are HMAC-signed; peers are registered via `pnpm peer:register` with exposure classes (`same_host` / `same_lan` / `private_network` / `public_network`); shared secrets live in the tenant's confidential connection catalog and never in public metadata. Peer conversations, opt-in auto replies, typed peer tasks and Mesh Hub recipient proposals all travel over it. → [agent-communication-layer-model](../knowledge/product/architecture/agent-communication-layer-model.md) · [peer-network](../knowledge/product/orchestration/peer-network.md)

### A2A

In-runtime agent-to-agent envelopes between an orchestrator and the provider agents it spawns, routed by the A2A bridge through the agent runtime supervisor. The bridge delivers only the performatives `request`, `query` and `inform` and refuses the others. It stays inside one Kyberion runtime; crossing to another runtime is Peer Messaging. The network actuator's `a2a_send` / `a2a_poll` ops are a separate file-drop transport and do not feed the bridge. → [agent-communication-layer-model](../knowledge/product/architecture/agent-communication-layer-model.md)

### Stance

**(advanced)** The acting-for selection: which permitted tenant an operator (human or agent) is acting for now, as which Organization and Org Role; switching it switches the data scope. Typical case: an FDE serving several customers says "right now I am acting for tenant A, as its delivery organization, in the solution_architect Org Role". A stance is chosen from the tenants the operator is permitted to serve and narrows the viewer scope accordingly; it is not a level of the `tenant → organization → project → mission → task` chain. Customer communication (tone, contact window, route) is not part of a stance: it belongs to [Tenant's Customers](#tenants-customers) and Channel. A stance declares its selection in `knowledge/personal/stances/{slug}/stance.json` (`acting_for`), is selected by `KYBERION_STANCE` (`pnpm stance:switch` also binds `KYBERION_TENANT` / `KYBERION_ORGANIZATION_ID`), and is checked by `libs/core/authn/stance-resolver.ts` ([Concept Model v2 D4](../knowledge/product/architecture/decisions/2026-11-10-concept-model-v2.md)). The legacy `KYBERION_CUSTOMER` and the name "customer overlay" are retired. → [stance-tenant-customer-model](../knowledge/product/architecture/stance-tenant-customer-model.md)

### Credential Custody

**(advanced)** Who holds a reasoning credential, separate from whose data a task touches (the tenant). Custody is a person (member `user:<id>`) or a tenant; a credential is named `credential_ref = <person|tenant>:<owner>:<service>[:<label>]` and has a **kind**: `api_key` (commercial terms) or `subscription_token` (`claude setup-token`; Pro/Max/Ultra are consumer terms). The owner may **lend** it to another tenant's work through the `credential.use` standing [Grant](#grant) (`credential_lending`: allowed backends, optional monthly budget); an API key may be lent to any attested tenant, a consumer token only to tenants explicitly marked as the holder's own (`personal_owner`, set by `pnpm tenant personal-owner`). Lending terms come from the registered credential record and are bound to the value's fingerprint. Eligibility is checked at approval and at every use; a tenant-custody value read for another tenant is brokered and audited (`credential.lent_read`). Example: a parent company lends its Console API key (`tenant:parent:anthropic`) to a subsidiary's resident Dot. → [stance-tenant-customer-model](../knowledge/product/architecture/stance-tenant-customer-model.md#credential-custody-whose-reasoning-credential-does-tenant-work-use)

### Tenant's Customers

The end customers a tenant delivers to, stored inside that tenant's own boundary at `knowledge/confidential/{tenant-slug}/customers/`. Deliberately not deduplicated across tenants: when two tenants serve the same end customer, each holds its own contract and obligations under its own compliance posture, and merging them would be exactly the leak the tenant boundary prevents. Distinct from both **Tenant** and **Stance** above, all three of which get called "customer" in conversation.

### Hearing

**(advanced)** A governed elicitation that pursues a tenant-set objective by collecting structured answers from a person into the decision ledger; its definition (template), presentation (form, conversation, avatar) and answer record are kept separate. Also ヒアリング. The definition is a hearing template: the product ones under `knowledge/product/orchestration/customer-decision-templates/`, or a tenant's own under `knowledge/confidential/{tenant-slug}/decisions/_templates/` (written with `pnpm kyberion customer-decision template put`, used before a product template of the same id), carrying an `objective` that is shown to the person answering and bound into the approved content hash. The customer-room web form is today's presentation for external customers; the Front Desk hearing sheet and the `requirements_hearing` channel mode are older entry points that the [plan](./developer/improvement-plans-2026-11/HEARING_UNIFICATION_PLAN_2026-11-12.ja.md) converges onto the same definition. Not a Front Desk destination and not a Tenant's Customer record. → [hearing-model](../knowledge/product/architecture/hearing-model.md)

### History Search

Zero-LLM full-text search over conversation, mission, and trace history on SQLite FTS5 (unicode61 + CJK trigram), tier-isolated with an explicit provenance gate before anything is indexed publicly (`libs/core/search/history-search-index.ts`, `pnpm history:search`).

## Governance and storage terms

### Knowledge Slice

A task-profile-driven placement rule declared in `knowledge/product/governance/knowledge-slices.json` (schema: `knowledge/product/schemas/knowledge-slices.schema.json`), matched on `team_role` x `phase` x `mission_type` (any field omitted or `'*'` matches anything). Resolved by `resolveKnowledgeSlice()` (`libs/core/knowledge/knowledge-slices.ts`) and consumed by `loadKnowledgeHintsIfPossible()` (`libs/core/mission/mission-context-pack.ts`) to decide, per dispatched task, which documents are always delivered (`pinned`, budget-reserved first), which subtrees to prioritize when searching (`search_roots`, most-specific-slice-wins), and which paths are never delivered (`exclude`, unioned across all matching slices). No matching slice, or a missing/invalid manifest, fails open to the pre-KP-03 behavior (flat top-N search, no pinning/filtering). See KP-03_SCHEMA_DESIGN_NOTE.ja.md for full precedence and merge rules.

### Knowledge Card

A concise, frontmatter-backed knowledge artifact stored in a governed knowledge tier. Its [Knowledge Taxonomy](#knowledge-taxonomy) fields classify the document. Its optional `about` field points to registered concepts that the document covers. Candidate `relations` cite a source revision. See the [knowledge card contract](../knowledge/product/schemas/knowledge-card.schema.json).

### Knowledge Taxonomy

The classification used for knowledge placement and retrieval. `kind` identifies the document category, `authority` describes the document's standing, and `scope` describes its applicability. Access is determined by the governed storage tier and scope policy. See the [taxonomy schema](../knowledge/product/schemas/knowledge-taxonomy.schema.json).

### Domain Ontology

A tenant's typed vocabulary and relations for a business domain. It can reference product concepts and cite scoped business records. Decision and Approval state comes from the owner records. See the [domain ontology decision](../knowledge/product/architecture/decisions/2026-12-01-tenant-domain-ontology.md).

### Competency Question

A question used to verify that an ontology can return the expected business answer and evidence for fixed inputs.

### Design Cascade

The ordered resolution of creative design defaults from explicit mission choices through theme, pattern, and engine defaults. It keeps semantic content separate from per-element style literals.

### Execution Trace

Unified observability model inspired by OpenTelemetry. A Trace contains a tree of Spans (timed operations), each with Events (point-in-time occurrences) and Artifacts (screenshots, files).

### TraceContext

Mutable context for building structured execution traces during pipeline execution. Produces Trace objects with spans, events, artifacts, and knowledge references.

### Tier Isolation

The rule that Personal, Confidential, and Public data must stay physically separated.

### Pipeline Composability

The ability to reference sub-pipelines from within a pipeline using `ref` ops, with variable binding via `bind` and error handling via `on_error`.

### PipelineRef

A reference to an external pipeline JSON file that can be loaded and executed as a sub-pipeline within a parent pipeline.

### Personal Tier

Private, user-specific data under `knowledge/personal/`, including identity and private context.

### Confidential Tier

Sensitive organizational or client-specific data stored separately from public knowledge.

### Public Tier

Reusable shared knowledge, governance, and procedures intended for broad reuse within the ecosystem.

### Micro-Repo

An independently managed Git-backed mission workspace used to reduce leakage and improve rollback safety.

### Single-Owner, Multi-Worker

Kyberion's mission execution model: one owner agent controls mission state, while worker agents collaborate through delegated task leases.

### Sovereign Shield

The combined protection model around tier isolation, operational governance, and safe execution boundaries.

### Sudo Gate

The requirement for explicit sovereign approval before riskier or architectural actions are taken.

## Promotion

_Promotion_ is a homonym — name the sense: [memory](#promotion-memory), [scratch](#promotion-scratch), or [pipeline](#promotion-pipeline).

### Promotion (Memory)

Turning an approved [Memory Candidate](#memory-candidate) into knowledge: _promote_ = candidate → knowledge (the record lands under `knowledge/` and the candidate receipt records `promoted_ref`). Capturing a candidate is not promotion: nominating a volatile face only enqueues a candidate (the face's sidecar records `promotion_candidate_id`; its legacy `status: promoted` value means "nominated"). _Distill_ = mission → candidate; _wisdom_ names only the `wisdom-actuator`.

### Promotion (Scratch)

Routing a file out of a scratch workspace into the governed artifact store via `withPromotedScratchFile`, under a minted same-tier [Scope Envelope](#scope-envelope) — a tenant-bound destination also needs the mission binding. A denied store write records a denied promotion; `discardScratchWorkspace` releases the workspace instead. → [Sandbox model](../knowledge/product/architecture/sandbox-model.md)

### Promotion (Pipeline)

`pipeline:promote` — advancing a validated ADF draft into a registered pipeline after the required trust approval and a verified engine run, as with the playground's `--emit-adf` → approval → promote path.

## Volatile Knowledge Layer

### Volatile Knowledge / Working Memory

The set of structured surfaces (`MEMORY.md`, `NOW.md`, daily journals, TODO, weekly reviews) that hold in-progress work context and decay over time. Distinguished from `knowledge/` (permanent, distilled) by their explicit lifetime and automatic GC. Physical root: `active/`. Schema: `knowledge/product/schemas/volatile-knowledge.schema.json`.

### Scope (Volatile)

Also called **Binding Scope**; not the entity scope chain (see [Scope terms](#scope-terms)). Axis-A of the volatile knowledge model. What a face is bound to: `session` / `mission` / `project` / `personal` / `tenant` / `global`. Determines the physical path and applicable tier restrictions.

### Cadence

Axis-B of the volatile knowledge model. The temporal cycle of a face: `resident` (no fixed period), `daily`, `weekly`, `adhoc-ttl`. Cadence drives the rollover/rollup schedule and the period key embedded in the filename.

### Lifetime

The eviction policy of a volatile face: `session` | `mission` | `daily` | `weekly` | `ttl` | `until-distilled` | `sticky`. Determines how GC and rollover treat the face at period-end.

### Rollover

Moving unfinished items (e.g. incomplete TODOs) from the current face to the next-period face (e.g. today → tomorrow). Recorded in the sidecar as `rollover_to`.

### Rollup

Aggregating a lower-cadence face into a higher-cadence face at period-end (daily × 7 → weekly, weekly → distill candidate). Recorded in the sidecar as `rollup_to`.

### Memory Candidate

A captured learning awaiting promotion, of one type with kind and lane, carrying tier and entity scope from the moment of capture. `MemoryCandidate` (`libs/core/knowledge/memory-promotion-queue.ts`) is the one candidate type: `kind` is `lesson`, `heuristic`, `process_improvement`, `hint`, `execution_feedback`, `organization_learning`, `advisory` or `asset_promotion`, and `lane` is the promotion lane resolved at capture. Registration rejects a non-public candidate without its scope envelope (`MEMORY_SCOPE_REQUIRED`: tenant for confidential, `owner_nhi` for personal); scope is never inferred at promotion or ingest. Rows written before `kind`/`lane` existed gain them on load. Organization learning candidates, process-improvement proposals, background-review patch proposals, execution-feedback proposals, learning-intake reuse plans, service procedure candidates and mission-seed reuse proposals are queue rows decided by their own facade (`origin`, whose `decided_via` names the command, or `concierge` for the Concierge reuse-proposal panel); the generic promotion workflow does not promote them, so each learning has one promotion path. A completed browser-extension run is a plain personal learning of the local owner. A `DistillCandidateRecord` is only the promotion receipt; older proposed records are read-only history (`tests/distill-candidate-receipt-boundary.test.ts` pins the writers) ([Memory loop plan](./developer/improvement-plans-2026-11/MEMORY_LOOP_CLOSURE_PLAN_2026-11-10.ja.md)). A _hint_ is a row of the one runtime hint store (`libs/core/knowledge/hint-store.ts`, partitioned `<tier>/<tenant|shared>/`); `HINTS.md` files are views generated from it. _distill_ makes a candidate from a mission; _promote_ turns a candidate into knowledge. Promoted records reach mission context packs and direct host sessions by relevance, filtered by the reader's tier and tenant: a host session's UserPromptSubmit hook adds matching product/public records as reference lines and records a `host_session` delivery receipt; reading one counts as _opened_, and it counts as _used_ only when a person confirms it in `kyberion done --lessons-used` ([Corporate Memory Loop §7.9](../knowledge/product/architecture/corporate-memory-loop.md#79-measure-reach-not-just-storage)).

### Sidecar (volatile)

A `*.volatile.json` file co-located with each volatile Markdown surface. Holds machine-readable metadata (scope, cadence, lifetime, expires_at, status, etc.) enabling GC and promotion without parsing the Markdown body.

## Practical entrypoints

### Onboarding Wizard

`scripts/onboarding/onboarding_wizard.ts`, the interactive setup for identity and initial user configuration.

### Capability Discovery

`scripts/capability/capability_discovery.ts`, which inspects actuator manifests and environment compatibility.

### Mission Journal

`scripts/mission/mission_journal.ts`, the human-readable view over recorded mission history.

### Global Actuator Index

`libs/actuators/*/manifest.json`, the canonical registry of runnable actuators. `knowledge/product/orchestration/global_actuator_index.json` is the generated compatibility snapshot used by older tooling.

### Legacy Component Index

`knowledge/product/orchestration/legacy_component_index.json`, the review queue for non-manifest-backed or compatibility-only components that should not be treated as the current runtime surface.
