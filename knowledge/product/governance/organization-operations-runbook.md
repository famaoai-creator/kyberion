---
title: Organization Operations Runbook
tags: [organization, operation, incident, decision, governance]
last_updated: 2026-12-04
---

# Organization operations

Use `pnpm organization` for organization state changes. Select a tenant and organization scope first, and include `--tier confidential --tenant-slug <slug>` for confidential operations. Writes require an explicit `--apply` and either the sovereign persona or the least-privilege `MISSION_ROLE=organization_operator` with `KYBERION_TENANT=<slug>` (own tenant's confidential/public organization state only); inspect the same command with `--dry-run` first.

Shared-scope organizations (`active/organizations/<tier>/shared/…`) are not tenant-owned, so a tenant-bound `organization_operator` cannot write them from an interactive CLI call — use `KYBERION_BASE_ROLE=sovereign` there. The role does cover shared orgs when a delegated execution scope binds the organization (`scope.organization_id`, e.g. a resident-dot cadence), via the `…/shared/${KYBERION_ORGANIZATION_ID}/` grant. An organization with records but no `organization-state.json` reports `organization_state:missing` in reconcile; repair it with `pnpm organization state ensure --organization-id <id> --tier <tier> --apply` (idempotent).

Setting up an organization for the first time? Follow the [Organization Lifecycle Verification Playbook](./organization-lifecycle-verification-playbook.md) end to end first (formation, domain and service, operation, cadence and decision, project, run, incident and learning, reconcile), then use this runbook for routine operation.

Inspect a reviewed loop with `pnpm organization continuous status --config <governed-config.json>` after selecting its exact tier, tenant, organization, and project. The command reads the cadence checkpoint. Its due time is the earliest scheduled opportunity and remains subject to supervisor health, authority, and budget. See the [continuous operations playbook](../orchestration/continuous-operations-playbook.md).

When a tenant-confidential organization becomes active through `organization init`, `state ensure`, or `resume` with `--apply`, the organization facade reconciles its default operations cadence. The supervisor inspects organization scopes it can read every 15 minutes and reports persistent setup drift once per finding. For existing organizations created through other entry points, run the governed `state ensure --apply` in the matching scope to reconcile the charter. The default runs governed operation ticks, standups and retrospectives and grants no model wakes or proposal execution. Pause and archive hold the generated cadence while preserving its records. An existing exact-scope cadence takes precedence over the default.

## Routine operations

Register a scheduled Operation with a five-field cron expression and an IANA timezone. When `--timezone` is omitted, due calculations use UTC. `operation run execute` runs an active Operation whose execution target is an existing governed file under `pipelines/`. It records a started Run, executes the validated pipeline, then records a completed Run and State with a trace reference. A failed pipeline also opens an Incident with the Run ID. Completing every step is not the same as a healthy result: a pipeline that declares a top-level `outcome` block (`from` context path, `attention` / `failed` value lists, optional `summary_from`) is judged by that value — a `failed` value fails the Run, an `attention` value records the Run as succeeded with `metadata.outcome: attention` and opens one medium Incident per Operation; it stays open until someone resolves it (a later `ok` run does not close it). `summary_from` is copied into the Run, State and Incident at the organization's tier, so never point it at a channel marked `sensitive`. `pipelines/baseline-check.json` declares one, so a `needs_attention` baseline is no longer recorded as a plain success.

```bash
pnpm organization operation tick --organization-id ORG --tier confidential --tenant-slug TENANT --dry-run --json
pnpm organization operation tick --organization-id ORG --tier confidential --tenant-slug TENANT --apply --json
```

`tick` performs one catch-up run for each due Operation. The occurrence determines a stable Run ID, and execution holds an operation lock to prevent overlapping ticks from running it twice. If a process stops after recording `started`, the next applied tick marks that Run blocked and opens an Incident for operator review. Operations needing additional approval or another execution target are reported as blocked for a separate governed execution path. Arrange repeated `tick` calls through the operator's scheduler; creating an Operation record alone does not install a scheduler job.

### Scheduled cadences (tick, standup, retro)

Prefer the per-tenant resident-dot cadence: give the organization's dot charter an `operations_cadence` block (`tick_every_minutes`, `standup.cron`, `retro.cron`; requires `scope.organization_id` and `authority_role: organization_operator`). The agent-runtime supervisor then ticks due operations, files the standup and the weekly retro for that organization only, as `organization_operator` bound to the organization's tenant; a run whose bound tenant differs is refused and nothing needs `KYBERION_BASE_ROLE=sovereign`. Each cadence is audited as `tick:scoped` / `standup:scoped` / `retro:scoped`, skipped while the organization budget is at the hard limit, and caught up at most once after downtime. The reference charter is the tenant-free template `knowledge/product/orchestration/dot-team-templates/org-operations.json`; instantiate it for the tenant organization with `pnpm kyberion dot create --file <draft.json> --apply` (it lands in `knowledge/confidential/<tenant>/dots/`). See `dots/README.md`.

Use the sovereign Chronos schedules (the ids in `knowledge/product/governance/chronos-sovereign-schedules.json` — the organization cadence family plus `organization-improvement-scan`) only for a single operator who needs the cross-tenant view; they aggregate every tenant and refuse any persona other than `sovereign`. Adding an id to that catalog is the privilege decision — no daemon code change needed. Do not enable both paths for the same organization, or its standup and retro are filed twice.

For a blocked Run, inspect its Incident and pipeline Trace, decide whether external effects already occurred, and resolve the Incident through the governed transition commands. A subsequent attempt needs a new explicit Run ID; the same scheduled occurrence ID is never replayed automatically. Correct the underlying failure before triggering another run.

When recording a completed Run for a mission-backed Operation, `--execution-ref` may be either a scoped path or the bare mission id (resolved to that mission's `mission-state.json` under the tenant mission tree). Evidence refs must still be existing files inside the operation scope.

## Deadlines and the daily digest

An Operation may carry a `deadline` (`--deadline-business-day <n> --deadline-time <HH:MM>`), evaluated in the trigger timezone on the Japanese bank calendar: weekends, national holidays (including substitute and citizen's holidays) and December 31 – January 3 are closed. A business day past the month's count is clamped to the month's last business day. A period is met only by a succeeded Run completed inside the period and at or before the deadline; a later success stays missed and is marked `completed_late`. The builder stamps `deadline.deadline_effective_from` when a deadline is added or its day/time changes and carries it forward otherwise, so a period whose deadline passed before that moment is `untracked` rather than missed. Editing other fields does not hide a missed period. Records without the field fall back to `updated_at`.

`pipelines/organization-daily-digest.json` (08:30 Asia/Tokyo) aggregates every organization across tenants for the sovereign operator: overdue and due Operations, business-day deadlines, pending Decisions, service observations that are stale or expire within seven days, and open Incidents. It runs only as `KYBERION_BASE_ROLE=sovereign`, records one audit entry naming the tenants read, and skips a tenant it cannot read, listing it in the digest and the audit entry. Delivery goes to Slack through Chronos `deliver_to` with `channel: env:KYBERION_OPERATOR_SLACK_DM`; an unset value fails closed. On a host, `KYBERION_CHRONOS_SCHEDULES` (comma-separated schedule ids) limits which schedules Chronos runs; a value that lists no ids runs nothing. Install the daemon with `pnpm kyberion scheduler install --apply --forward-env KYBERION_BASE_ROLE --forward-env KYBERION_CHRONOS_SCHEDULES --forward-env KYBERION_OPERATOR_SLACK_DM`.

## Writes without organization authority (approval-mediated)

An `--apply` write (e.g. `init`, `operation add`, `operation run record`) from a caller without organization write authority (no `KYBERION_BASE_ROLE=sovereign`, no `MISSION_ROLE=organization_operator` for the tenant — typically an agent session) can be approved for one run instead of granting a role:

1. Add `--request-approval` to the `--apply` command. It opens a human-only approval bound to that exact command, its arguments and the organization scope; nothing is written.
2. A human approves it: `pnpm kyberion approvals --approve <id>`. From an agent CLI without a TTY (e.g. Claude Code `!`), add `--new-window`: the OS opens a terminal window where the typed-code challenge runs. A terminal attestation (A2) is accepted for these writes; organization decisions keep their stronger rule below.
3. Re-run the exact command with `--approval-request-id <id>` instead of `--request-approval`. The approval is checked against the recomputed arguments and scope, used up once, and only that write runs as `organization_operator` bound to the tenant. A changed argument, another tenant or command, a reused approval or a decision below A2 is refused.

Shared-scope organizations (no tenant) still need `KYBERION_BASE_ROLE=sovereign`, and the approval path needs an explicit `--tenant-slug` (the current scope selection is not used). A caller that already has write authority is refused with `--request-approval` / `--approval-request-id` instead of writing silently. The approval is verified, the command runs once as a dry run (so an argument mistake does not use the approval up), then it is verified again, marked used and only then written, inside the approval's record lock, so it can never write twice; a write that fails after that leaves it used. The challenge shows the request details (the exact arguments) before the code.

Limits: arguments that name a file (e.g. `--execution-ref`, `--post-incident-review-ref`) are bound by path, not by content. A2 terminal attestation is best effort (`scripts/lib/approval-cli-decision.ts` header): anything that gives an agent a pseudo-terminal can read and type a code, and `--new-window` makes an OS-opened terminal the normal path, so A2 stops mistaken or casual agent-driven approvals, not a determined compromised agent session. Use a signed-in Concierge session (A2 surface session) or passkey (A3) where that matters. Implementation: `scripts/organization/organization_write_approval.ts`.

## Dot approvals and measured outcomes

When a Dot parks a proposal for a human decision, the approval card and action status show the conditions that require it. For recurring work governed by the Charter default, review the work's allowed scope and decision settings once. Operation policy and mandatory safeguards still apply to every action. A delegated action can complete without a new human decision. Measured improvements and regressions inform the next Dot wake. Regressions enter the same scoped improvement review queue with measurement provenance, and an operator can optionally rate usefulness separately.

## Incidents and decisions

Create an Incident with `incident add`, then advance it with `incident transition`: `detected → triaging → mitigating → resolved → closed` (triaging may resolve directly). Closing requires an existing post-incident review in the same knowledge tier and tenant. Write it at `knowledge/<tier>/<tenant>/incidents/<incident-id>-review.md` (what happened, impact, cause, follow-ups) and pass it as `--post-incident-review-ref`; `status` names the path once an incident is resolved.

Create a Decision as `proposed`, then advance it with `decision transition`. Move it to `pending_approval` with `--request-approval --chosen-option <option>` to open the human approval request; the command prints the request id and the `--approval-ref` to use. A human decides the request on an authenticated surface (Chronos / concierge approvals; `pnpm kyberion approvals --approve` uses a weaker method and is not accepted here). Then run `decision transition --record-status approved --chosen-option <same option> --rationale <text> --approval-ref <ref>`, or `--record-status rejected` with the same ref when the human denied it. Approval or rejection requires a `channel:id` approval reference whose record has a strongly authenticated human decision, `human_only` accountability, the same organization and tenant scope, and an effect binding of `organization:decision:<id>:approved` or `organization:decision:<id>:rejected`. An approved Decision needs a chosen option; `implemented` needs a follow-up reference.

A `prioritization` or `review` Decision can be approved without a per-decision human approval when the tenant's accountability charter names it (`organization_prioritization` / `organization_review`): `decision transition --record-status approved --chosen-option <option> --rationale <text> --tenant-slug <tenant> --under-charter --apply`. The charter's signer answers for the decision; the Decision records `charter:<charter_id>` as its approval reference, and the charter is the authority for that one write. Every other decision type (`approval`, `policy_change`, `slo_change`, `automation_boundary`, or none) keeps the human flow above; if the charter does not name the type or its gate does not allow, nothing is written and the error names the `--request-approval` path.

Chronos shows tenant-scoped CLI commands beside organization intervention points. The HTTP view remains read-only; the commands enter through the governed organization facade.

## Learning candidates

For autonomous operation, separate event intake, work admission and actual tool
authority as described in [delegated-autonomous-loop](./delegated-autonomous-loop.md).
An admitted WorkItem or started mission does not grant its planned effects.
Keep human intervention focused on the concrete missing authority and retain
the original attempt when an external outcome is unknown.

Incidents, routine exceptions, project closures and governance decisions become learning candidates with `learning enqueue`. Triage them with `learning transition`: `proposed → approved → promoted`, or `→ rejected` with `--reason`. Promote only after the learning is written into `knowledge/` in the same tier and tenant, and pass that document as `--promoted-ref`. `status` lists candidates still waiting.

A learning candidate is a row on the one memory candidate queue (`kind: organization_learning`, scope = the organization's tier, tenant and organization id — an organization id needs a tenant in the scope chain, so a tenant-free personal row is scoped `{tier, owner_nhi}`, a public row `{tier}`, and the organization id travels in `origin.attributes.organization_id`), so `learning enqueue` and `learning transition` read and decide that row, and the generic memory promotion never promotes it. The old per-organization `learning/<id>/candidate.json` files are read-only history. For one release, `learning migrate --dry-run|--apply` imports their pending (proposed / approved) items onto the queue with the scope the record itself declares; an item whose scope the record does not determine (a personal-tier learning has no owner) is listed under `unresolved` and left alone. A transition on a learning that is only in the old store fails with `ORGANIZATION_LEARNING_NOT_ON_QUEUE` until it is migrated. Owner-partitioned personal rows (e.g. operational learning signals a standalone harvest queues under the installed owner) are reviewed on the owner-scoped memory surfaces; `learning list` does not read owner partitions yet.

## Objectives and key results

Choose the starting point by the decision you need to make.

| I want to                                     | Start with                                                                                           | Continue to                                                                          |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Decide what to improve and how to measure it  | `organization status` and the `objectives` guide                                                     | Objective, KR, and contributing projects                                             |
| Review several change projects together       | `organization status` and `organization lineage` in the `portfolio` guide                            | The organization's `solution_projects`, their objectives, and the project to inspect |
| Plan or unblock a release                     | `project show` and `control chronos tracks` in the `track` guide                                     | The track's next gate, required artifact, and mission to produce it                  |
| Keep a service running                        | `organization service list --health` and `organization operation run list` in the `operations` guide | Run evidence, incident, and cadence decision as applicable                           |
| Find what was produced and confirm the result | Concierge Deliverables or the `artifact` guide                                                       | Artifact, review verdict, and delivery receipt                                       |

Use `pnpm kyberion setup report --lifecycle --domain <id>` for the related
guides and exact inspection commands. Organizations own the projects shown in
the Solution Portfolio view. Each Track belongs to a project. WorkItem
dependencies record prerequisites between work items.

Attach key results to an objective with `objective add` and `objective kr add`. A KR measures itself (`--metric-json` source `org_metric`, `file`, `probe` or `signal_ratio`) or takes values recorded by people (`manual`); `pnpm organization help` lists the shapes. KRs are measured automatically only while an active dot charter references the objective, so an organization run by hand measures on demand. For a tenanted organization, `kr measure` and `kr record` write the ledger as the organization's own cadence dot (the same scope the supervisor uses), so the tenant-bound `organization_operator` (`KYBERION_TENANT` must equal `--tenant-slug`) needs no grant on dot state such as autonomy levels; a ledger write that still fails makes `kr measure` exit non-zero instead of reporting an empty success, and `--json` lists every unmeasured KR with its reason under `not_measured`. Each KR is measured at most once per interval (`kr add --every <seconds>`, default 900); add `--force` to re-measure now, for example right after opening an incident. Objective lines show how old the oldest measurement is:

```bash
pnpm organization objective kr measure --organization-id ORG --tier confidential --tenant-slug TENANT --apply
pnpm organization objective kr record --organization-id ORG --tier confidential --tenant-slug TENANT \
  --objective-id OBJ --kr-id KR --value 30 --apply
```

`status` shows each objective's progress and the projects that point at it through `--objective-ids`. The walkthrough from objective to project is Step 11 of the [onboarding flow](./onboarding-flow.md).

For day-to-day review, open `pnpm kyberion setup report --lifecycle --domain objectives`
to find the relevant inspection commands and follow the project, mission, or
WorkItem guide. After delivery, measure the KR again and review the objective
in `organization status` using the same organization and tenant scope.

## Members and roles

Link a chat or IdP identity to an existing member so team channels resolve the speaker: `pnpm organization member link-identity <member-id> --slack <user-id>` (or `--issuer <iss> --subject <sub>`; `unlink-identity` reverses it). Author roles with `pnpm organization role create --name <name> --domain <domain>` and grant authority with `role promote --role <role-id> --authority <authority-role-id>`. Both write the Org Role card's `default_grant` (`knowledge/product/roles/<role>/role.json`) and regenerate its projection `role-authority-map.json` under the same approval; to change a default grant by hand, edit the card and run `pnpm kyberion sync org-role-grants` (`--check` is the drift gate).

### People, responsibilities and identities

The local sovereign is the existing `user:owner` human member. Its `is_local_owner` marker joins the people directory to the installation's owner; it does not create a second person. `my-identity.json` remains the personal onboarding profile. Human member display names are managed in the shared member facade.

| Record                              | Meaning                                                                         | Governed operation                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Human member and tenant access role | One `owner`, `approver`, `operator` or `viewer` role per tenant                 | `organization member` and Settings → Organization and members                     |
| Organization participant            | A human/NHI assigned to an organization, with zero or more responsibility roles | `organization participant` and the selected organization's Management page        |
| Agent/service NHI                   | Stable identity, accountable human, immutable home organization and lifecycle   | `organization agent`; existing runtime staffing remains responsible for execution |

An identity can participate in multiple organizations in its tenant. Assigning responsibility roles does not alter the member's tenant access or the agent's execution authority. Role identifiers come from `organization participant roles` (the existing team-role catalog). Tenant-scoped participant records live under the organization's existing `active/organizations/confidential/<tenant>/<organization>/participants/` floor. Removed assignments retain a tombstone and revision, so an old draft cannot overwrite a remove/reassign cycle. Cross-tenant assignments are refused.

People management requires a fresh, active registered human owner for the affected tenant and the caller's verified scope. Global member edits (name, status, external identity) require owner access to every tenant the member belongs to. Tenant role edits and membership removal affect only the named tenant. Self suspension, removing one's own owner access, and removing the last active owner are refused. CLI commands do not accept an acting-member parameter.

```bash
# Human access operations use the same core service as the existing member HTTP routes.
pnpm organization member list --tenant acme --json
pnpm organization member create carol --name "Carol" --tenant acme --role viewer --apply
pnpm organization member update carol --name "Carol Human" --tenant acme --expected-version <member-version> --apply
pnpm organization member grant carol --tenant acme --role approver --apply
pnpm organization member revoke carol --tenant acme --apply
pnpm organization member suspend carol --tenant acme --apply
pnpm organization member resume carol --tenant acme --apply

# Responsibilities are plural and scoped to each organization.
pnpm organization participant roles --json
pnpm organization participant list --tenant acme --organization-id org-a --json
pnpm organization participant assign --tenant acme --organization-id org-a --actor user:carol --role reviewer --role implementer --apply
pnpm organization participant set-roles --tenant acme --organization-id org-a --actor user:carol --role reviewer --expected-version <assignment-version> --apply
pnpm organization participant unassign --tenant acme --organization-id org-a --actor user:carol --expected-version <assignment-version> --apply

# Issue before activation, then use the current version from list/show for every edit.
pnpm organization agent issue --tenant acme --organization-id org-a --slug helper --accountable-human user:owner --apply
pnpm organization agent list --tenant acme --organization-id org-a --json
pnpm organization agent activate --tenant acme --organization-id org-a --nhi-id kyberion://agent/org-a/helper --expected-version <agent-version> --apply
pnpm organization agent reassign-accountable --tenant acme --organization-id org-a --nhi-id kyberion://agent/org-a/helper --accountable-human user:carol --reason "Owner handover" --expected-version <agent-version> --apply
pnpm organization agent suspend --tenant acme --organization-id org-a --nhi-id kyberion://agent/org-a/helper --reason "Paused" --expected-version <agent-version> --apply
pnpm organization agent retire --tenant acme --organization-id org-a --nhi-id kyberion://agent/org-a/helper --reason "Offboarded" --expected-version <agent-version> --apply
```

New mutation commands show a dry-run unless `--apply` is supplied. For an existing assignment, always pass the exact version returned by `participant list`, including when reactivating a removed assignment. Agent lifecycle/accountability edits require the exact `agent list` / `show` version. Activation also checks the current accountable human and home organization. Suspension and retirement remain available for offboarding. Retirement is terminal; use a new identity slug for a replacement.

Member mutation output identifies the change scope and whether the caller supplied an expected version. Agent change previews show the current identity version and lifecycle state. The agent write result reports the identity update. Runtime status requires a separate check.

When ownership, scope, context or version changes, refresh and review again. The member HTTP list returns a context hash bound to the full authenticated viewer and a version per member; the management UI binds drafts to both. A member PATCH returns only success/version, then the UI refreshes the scoped list. It never returns another tenant's membership data as a mutation receipt. A saved assignment is evidence of organizational responsibility; runtime startup and external action approval continue through their existing facades.

## Subsidiaries

A subsidiary that does not warrant its own tenant is created under its parent's tenant and linked with `parent_organization_id`. The parent must exist in the same tier and tenant; a parent link is never a cross-tenant reference, and cycles are refused. Each organization keeps its own records, and `status` shows the parent and subsidiaries without merging them.

```bash
pnpm organization init --organization-id CHILD --name "<name>" --tier confidential --tenant-slug TENANT --parent-organization-id PARENT --dry-run
pnpm organization parent set --organization-id CHILD --tier confidential --tenant-slug TENANT --parent-organization-id PARENT --apply
pnpm organization parent set --organization-id CHILD --tier confidential --tenant-slug TENANT --clear --apply
```

## Requirements governance tailoring (opt-in)

Keep live organizational records (`WorkItem`, Decision Ledger, `mission-state.json`, `audit-chain`, and governed `knowledge/`) as the single source of truth rather than maintaining duplicate specification documents alongside them (generate readable specs as views). Organizations may progressively opt into stricter requirements framing, AI uncertainty contracts, automated re-evaluation triggers, and three-layer legal traceability according to maturity level as described in [ai-requirements-governance-playbook.md](../orchestration/ai-requirements-governance-playbook.md); all added requirements constraints remain opt-in and advisory by default.
