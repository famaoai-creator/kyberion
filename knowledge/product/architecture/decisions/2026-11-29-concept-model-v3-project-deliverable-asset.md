---
title: 'Concept Model v3: a time-boxed Project, Deliverable as the scope promise, Asset as what outlives it, one work graph, and Software Factory as a capability'
category: Architecture
tags:
  [
    adr,
    concepts,
    project,
    deliverable,
    artifact,
    asset,
    track,
    work-item,
    dependency,
    grant,
    software-factory,
    decision,
  ]
importance: 9
author: Ecosystem Architect
last_updated: 2026-11-29
concepts:
  [
    project,
    work-item,
    mission,
    work-shape,
    execution-shape,
    outcome,
    artifact,
    evidence,
    delivery,
    grant,
    organization-work-loop,
  ]
---

# Concept Model v3

## Status

The owner approved implementation of D1 and D4 on 2026-11-29 and D2, D3, and D5 through D8
on 2026-11-30. The [migration plan](../../../../docs/developer/improvement-plans-2026-11/CONCEPT_MODEL_V3_MIGRATION_PLAN_2026-11-29.ja.md)
records the cutover rules, compatibility paths and verification. The
[concept registry](../../governance/concept-registry.json) and the
[GLOSSARY](../../../../docs/GLOSSARY.md) describe the current contracts and legacy names.
The questions listed below still require their own decisions.

This record extends [Concept Model v2](./2026-11-10-concept-model-v2.md) and the
[Outcome Result model](./2026-11-12-outcome-result-model.md). It does not replace them.

## The model in one paragraph

This paragraph is the explanation for users. Anything a user must understand fits in it.

> An organization has **Objectives**. To advance them it runs time-boxed **Projects**. A
> project decides **what it will hand over (Deliverables), by when, for how much and with
> whom**. The work is split into **WorkItems** that are ordered and executed (by missions,
> pipelines and so on). The concrete **Artifacts** that work produces are accepted as
> deliverables when they meet the acceptance criteria, and are then taken into an **Asset**.
> When the project ends, the asset remains and is maintained by ongoing operations.

| User term   | PM / PMO term                            | Kyberion today                                            |
| ----------- | ---------------------------------------- | --------------------------------------------------------- |
| Objective   | Benefit, strategic objective             | `objective_ids` (organization purpose objectives)         |
| Project     | Project (temporary endeavor)             | `ProjectRecord`, but only its long-lived half (see below) |
| Deliverable | Deliverable (verifiable, accepted)       | Not registered; scattered across four usages              |
| WorkItem    | WBS work package / task                  | WorkItem (Concept Model v2 D1)                            |
| Artifact    | Work product                             | Artifact                                                  |
| Asset       | The result in operation after transition | Half of `ProjectRecord` plus the information asset model  |

Everything else is either an advanced term or an internal name. Phase (today's Track),
Grant, Mission / Pipeline / Task Session, ContinuousWorkPlan, Factory Delivery Envelope and
Software Factory are each defined as a mapping onto these six terms.

## Context

A review of the Software Factory code (pilot 1–8) and the units of work around it found the
following.

- **Factory opt-in sits at the wrong level and is not connected.** The tenant opt-in is
  `factory-autonomy-policy.json` (zero tenants by default, plus per-tenant confidential
  overlays). The per-mission opt-in is `MissionBrief.factoryDelivery`. Only the mission
  brief's opt-in carries delegation. `createFactoryEnvelopeFromAlignedBrief` and
  `createFactoryEnvelopeFromMandateBrief`
  (`libs/core/governance/factory-delivery-envelope.ts`) have no production caller, and nothing
  sets `MissionDevelopmentSpec.factory_envelope`. Parallel delivery
  (`max_parallel_missions`) therefore needs one approval per mission.
- **Dependencies exist in four shapes.** These are mission `relationships.prerequisites`
  (enforced on create and resume), `ContinuousWorkPlan.missions[].depends_on` (compiled into
  those prerequisites by the continuous work owner), task-level control and data edges
  (`mission-graph-handoff.ts`) and the organization model's `depends_on` relation. Only the task
  edges carry data. A mission edge only means "predecessor completed", not "predecessor
  merged and converged with main".
- **Several units bundle missions.** Project, Track, `ContinuousWorkPlan` (`project` /
  `mission` / `mission_group`) and mission `relationships.track` each group missions. Track is
  not in the concept registry. `ProjectTrackRecord.active_missions` is a stored list with no
  reconciliation against `relationships.track`. The mission-side `track_type` allows
  `governance` but `ProjectTrackRecord` does not. `mission_group` is unregistered.
- **Project is two concepts and implements one.** The registry defines Project as "the
  long-lived container… that owns repositories, artifacts and service bindings".
  `ProjectRecord` has repositories, `service_bindings` and `vault_refs`, but no start or end,
  milestones, budget or resource allocation. The time-boxed part of a project leaks into
  Track.
- **"Deliverable" is used but undefined.** It appears in `MissionBrief.deliverables`, the
  `NEXT_TASKS.json` task `deliverable`, Track `required_artifacts` (which counts promises, not
  outputs) and `mission-artifact-promotion.ts` ("Mission → project deliverable promotion").
- **Outcome diverges from PM vocabulary.** In Kyberion, Outcome is the intended result plus
  success criteria (Outcome Result model). In PM, an outcome is closer to a benefit.
- **Standing Mandate duplicates Grant.** A mandate (paths, risk ceiling, budget, expiry,
  tenant) is a principal × scope × operation × lifetime grant (v2 D6) under another name.

## Decisions

### D1 — Six user terms; everything else maps onto them

Users see Objective, Project, Deliverable, WorkItem, Artifact and Asset. GLOSSARY gains a
user chapter that contains only these six terms. Every other term is listed in an internal
chapter as a mapping onto them. A new user-facing noun needs an owner decision.

### D2 — Project is a time-boxed endeavor and the root of a work graph

A Project is temporary. It declares **scope** (its set of Deliverables), **schedule** (start,
end, milestones), **budget** and **resources** (members, NHIs, parallelism). It is the root
WorkItem of its work graph and references the Assets it changes. A project without an end is
not allowed. Unbounded work is `service_operation` (Work Shape) acting directly on an Asset.

### D3 — Asset is what outlives the project

An Asset is a durable, governed body of value: a repository, a service, a dataset or a
knowledge collection. Its governance is the existing information asset scope model (custody,
disclosure, processing, with derivatives inheriting). No parallel rule set is defined. An Asset
is the unit that carries custody, and it can nest (a repository holds files). Repositories,
`service_bindings` and `vault_refs` move from `ProjectRecord` to Assets. The registry entry
must name the existing loose uses of "asset" (design assets, the `asset_promotion` memory
kind) in `not_to_confuse_with`.

### D4 — Deliverable is the scope promise; Artifact is the thing; acceptance joins them

```
Objective (benefit)
  ▲ advanced by
Project ── scope = set of Deliverables (WBS)
             │ each Deliverable carries acceptance criteria (OutcomeContract format)
             ▼
WorkItems produce Artifacts ──accepted with Evidence──▶ Deliverable met
                                                      │ Delivery (handover)
                                                      ▼
                                                    taken into an Asset
```

A Deliverable is a committed, verifiable result inside a Project's scope, with acceptance
criteria and an accepting party. Artifacts fulfill it. Evidence supports acceptance (the
Outcome Result model's rules on `reported_passed` and on delivery not implying acceptance
still hold). Delivery hands it over, and the accepted result is taken into an Asset as a
version or change.

The four existing usages are folded into references to a Deliverable: `MissionBrief.deliverables`,
the task `deliverable`, Track `required_artifacts` and the mission → project promotion.

Outcome keeps its meaning from the Outcome Result model: the format of a result's acceptance
criteria, used both by Deliverables and by one-off requests. The PM sense of outcome or
benefit belongs to Objective. Renaming Outcome is a separate later decision.

### D5 — One work graph: WorkItem nodes, two edge kinds

The work graph has WorkItem nodes (v2 D1) and exactly two edge kinds.

- `part_of` is the existing `parent_item_id`.
- `depends_on` is new on WorkItem. An edge carries a control condition and a **handoff**:
  - the control condition: the predecessor is accepted, and for code, merged and converged
    with main
  - the handoff: the merge commit, evidence refs and accepted artifact refs

Projections:

- Mission `relationships.prerequisites` is derived from `depends_on` and is not written
  independently. `successors` and `blockers` are display projections of the same edges.
- `mission-graph-handoff.ts` is the same edge kind at task depth, so mission DAGs and task
  DAGs share one type.
- `ContinuousWorkPlan` is an authoring format that compiles into a project subgraph. It is
  not a stored unit. `mission_group` is retired.
- A reverted predecessor propagates along `depends_on`: dependants pause or stop.

The organization operating model's `depends_on` relation is a different axis
(organization entities) and is not merged into this graph.

### D6 — Phase (today's Track) is a subdivision of a Project with a gate profile

A Track becomes a child node of a Project that carries a **gate profile**
(`lifecycle_model`, `gate_profile_id`). Its required items are Deliverables (D4). Schedule
belongs to the Project, so the Phase only orders gates. The user-facing name is Phase (フェーズ).
`track` remains the code name during migration. `active_missions` becomes a derived value
reconciled like the Project's (`project-management.ts`). `track_type` is unified in one type.
`buildTrackNextWorkProposal` becomes a proposal to add nodes to the project subgraph, so it
no longer competes with authored plans.

### D7 — Authority is Grant; a Standing Mandate is a standing Grant on a Project node

Delegation uses the v2 D6 Grant shape. A Standing Mandate is a standing Grant bound to a
Project node. Its scope is narrowed, never widened, by Phase and WorkItem nodes below. Its
budget is aggregated across the project's executions. Revocation and expiry are re-checked on
every advance and turn, not only when an envelope is created.

### D8 — Software Factory is a capability, not a concept

Software Factory is the capability to execute a Project's child nodes autonomously within the
Project's Grant and Resources.

- The tenant graduation policy (`factory-autonomy-policy.json` and its overlays) remains the
  switch for which actions may run autonomously.
- A Factory Delivery Envelope is the Grant materialized for one mission. It is issued when the
  owner advances the mission (`advanceMission`), after the D5 edge conditions hold, with
  `allowedPaths` derived from the mission's Deliverables and bounded by the Grant.
- Phase kind may cap the merge mode. The candidate defaults are: delivery / change may
  auto-merge, release defaults to `veto_window`, incident / compliance are `human_only`.
  These still need an owner decision.
- `MissionBrief.factoryDelivery` stays as the single-mission path until the project path ships.
  Then it is deprecated.

## Design axes (for implementers)

Users never need this table. Each concept has a home on exactly one axis, and a Project is
the node where all axes are declared for a bounded time.

| Axis      | Question                    | Single home                                                     |
| --------- | --------------------------- | --------------------------------------------------------------- |
| Scope     | Where, whose?               | entity scope chain; Asset custody                               |
| Work      | What, in which order?       | WorkItem graph (`part_of`, `depends_on`); Project is the root   |
| Execution | How is a node run?          | Execution Shape (mission, task_session, pipeline, dot run)      |
| Lifecycle | When is it done or allowed? | Project schedule; Phase gate profile; Deliverable acceptance    |
| Authority | Who allowed what?           | Grant (Standing Mandate is a standing Grant)                    |
| Resource  | With what capacity?         | Project resources: budget, parallelism, member / NHI allocation |

Today resources are scattered across three places: `max_parallel_missions` (Factory policy),
`max_cost` (mandate) and per-mission team composition. They move to the Project. Child nodes
only narrow them.

## Consequences and migration order

Dependency order:

1. **Register terms.** Add Deliverable, Asset, Phase/Track and Objective to the concept
   registry with `lifecycle.state: transitioning` pointing at this record. Add the GLOSSARY
   user chapter (D1).
2. **Unify Deliverable (D4).** Fold the four existing usages into Deliverable references.
   Track gates count accepted Deliverables.
3. **Split Project and Asset (D2, D3).** Add schedule, budget and resources to Project. Move
   repositories, service bindings and vault references to Assets. Classify existing projects:
   most are mostly asset-side today.
4. **Work graph edges (D5).** Add `depends_on` with handoff to WorkItem. Derive mission
   prerequisites from it. Compile ContinuousWorkPlan into it.
5. **Phase (D6).** Turn the Track record into a gate profile, derive `active_missions` and
   unify `track_type`.
6. **Factory wiring (D7, D8).** Bind standing Grants to Projects, issue envelopes on
   advance, re-check revocation and budget per turn, and wire the envelope builders.

Each step ends by dropping the `lifecycle` mark on its terms, as in v2.

## Open questions

- Asset granularity: confirm "the custody-bearing unit, nestable" against the information
  asset scope implementation.
- Whether the user-facing name for Track is Phase, Workstream or both. A release lane and a
  work stream may need different words.
- Phase-kind merge-mode caps (D8): owner decision.
- How Resource is represented (fields on Project, or a Resource Grant).
- Whether Outcome is later renamed toward Deliverable vocabulary.

## Out of scope

This record changes no code, no schemas and no registry entries. It also changes nothing in
Lease, intent resolution or the memory loop. The tenant-scope invariants
(`knowledge/confidential/{tenant-slug}/`, deny-unless-brokered) are unchanged. A tenant's
Assets and Projects stay inside its scope.
