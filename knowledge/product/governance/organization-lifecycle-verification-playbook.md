---
title: Organization Lifecycle Verification Playbook
tags: [organization, project, operation, verification, governance, onboarding]
last_updated: 2026-12-04
---

# Organization lifecycle verification playbook

How to take one organization from formation through project composition to routine
operations, verifying that Kyberion works as a sustainable operations platform.
This is the exact procedure used for the `org-verify-20260928` acceptance run
(tenant `default`, tier `confidential`).

Start here when setting up an organization for the first time. For day-to-day
operation afterwards (scheduled cadences, deadlines, the daily digest,
objectives and key results, members, roles, subsidiaries), use the
[Organization Operations Runbook](./organization-operations-runbook.md).

## Prerequisites

- Writes under `active/organizations/` are authority-gated; without an
  authorized principal you get a `POLICY_VIOLATION`. For your own tenant's
  confidential or public organization state, prefer the least-privilege
  `MISSION_ROLE=organization_operator` with `KYBERION_TENANT=<slug>`. It cannot
  write another tenant, the personal tier, or `knowledge/`.
- Reserve `KYBERION_BASE_ROLE=sovereign` for steps that need more: listing
  tenants, personal-tier organizations, cross-tenant views, and `project create`
  (step 5). The commands below use `sovereign` because the acceptance run did;
  for routine single-tenant work, substitute the operator role.
- Pick a **registered** tenant slug (`KYBERION_BASE_ROLE=sovereign pnpm tenant list`).
  `public`, `confidential`, `personal`, and `shared` are reserved
  tier/partition names and are never valid tenants.
- Always try `--dry-run` before `--apply` on every authoring command.

## Step-by-step flow

### 1. Form the organization

```bash
KYBERION_BASE_ROLE=sovereign pnpm organization init --organization-id <org> --name "<name>" \
  --tier confidential --tenant-slug <slug> --purpose "<purpose>" \
  --principle "<principle>" --owner-role ops_owner --dry-run --json
# then the same with --apply
```

### 2. Add domain, service, and service health

```bash
KYBERION_BASE_ROLE=sovereign pnpm organization domain add --organization-id <org> \
  --tier confidential --tenant-slug <slug> --domain-id <dom> --name "<name>" \
  --owner-role ops_owner --apply --json

KYBERION_BASE_ROLE=sovereign pnpm organization service add --organization-id <org> \
  --tier confidential --tenant-slug <slug> --service-id <svc> --domain-id <dom> \
  --name "<name>" --outcome "<outcome>" --owner-role ops_owner --consumer <team> --apply --json

# Declare runtime health (reconcile never infers health from absence).
KYBERION_BASE_ROLE=sovereign pnpm organization service state set --organization-id <org> \
  --tier confidential --tenant-slug <slug> --service-id <svc> --health-status healthy \
  --reconcile-status current --freshness-seconds 3600 --confidence 0.9 --apply --json
```

Note: `--freshness-seconds` starts decaying immediately; a stale service is
reported by `reconcile` as `stale_services` (expected governance signal, not a bug).

### 3. Register a scheduled operation

```bash
KYBERION_BASE_ROLE=sovereign pnpm organization operation add --organization-id <org> \
  --tier confidential --tenant-slug <slug> --operation-id <op> --name "<name>" \
  --operation-type scheduled --owner-role ops_owner --service-id <svc> \
  --trigger-kind schedule --trigger-expression "0 9 * * *" --timezone Asia/Tokyo \
  --execution-kind pipeline --execution-ref "pipelines/baseline-check.json" \
  --record-status active --apply --json
```

The operation definition holds the `pipelines/` execution target. Individual run
records cite **evidence inside the operation scope** instead (see §5).

### 4. Add governance cadence and drive a decision through its lifecycle

```bash
KYBERION_BASE_ROLE=sovereign pnpm organization cadence add --organization-id <org> \
  --tier confidential --tenant-slug <slug> --cadence-id <cad> --name "<name>" \
  --cadence-type weekly --schedule "<schedule>" --owner-role ops_owner \
  --record-status active --apply --json

# New decisions ALWAYS start as proposed (omit --record-status or pass 'proposed').
KYBERION_BASE_ROLE=sovereign pnpm organization decision add --organization-id <org> \
  --tier confidential --tenant-slug <slug> --decision-id <dec> --cadence-id <cad> \
  --title "<title>" --decision-owner ops_owner --due-at <iso> \
  --option <a> --option <b> --apply --json
```

Decision lifecycle (one step at a time; the CLI prints this on invalid transitions):

```text
proposed -> pending_approval -> approved -> implemented
side branches: proposed/pending_approval -> deferred -> pending_approval
terminal:      pending_approval -> rejected
```

Approving additionally requires `--rationale` and `--approval-ref <channel:id>`;
`implemented` requires a `--follow-up-ref`.

Incident lifecycle for reference:

```text
detected -> triaging -> mitigating -> resolved -> closed
(triaging may go directly to resolved; closing requires a post-incident review ref)
```

### 5. Compose the project (auto-attaches to the organization)

```bash
# The tenant-bound organization_operator suffices for its own tenant's organizations
# (MISSION_ROLE=organization_operator KYBERION_TENANT=<slug>); shared-scope organizations need sovereign.
# Project ids use PRJ-<UPPER_SNAKE_OR_DASH_ID>; a missing or malformed flag is reported as invalid_input
# with the expected shape, including a --plan example.
MISSION_ROLE=organization_operator KYBERION_TENANT=<slug> pnpm project create --project-id <prj> --name "<name>" \
  --summary "<summary>" --tier confidential --tenant-slug <slug> \
  --organization-id <org> --plan '<plan JSON>' --json

pnpm project track create --track-id <trk> --project-id <prj> \
  --name "<name>" --summary "<summary>" --json
```

`project create --organization-id` attaches automatically — a separate
`organization project attach` is only needed for projects created without an
organization (attaching twice errors with a hint).

### 6. Record a run, then tick the schedule

```bash
# succeeded runs REQUIRE --evidence-ref: an existing file inside the operation scope,
# e.g. a trace log. The pipelines/ ref lives on the operation definition, not here.
KYBERION_BASE_ROLE=sovereign pnpm organization operation run record \
  --organization-id <org> --tier confidential --tenant-slug <slug> \
  --operation-id <op> --run-id <op>-<yyyymmdd> --run-status succeeded \
  --result-summary "<summary>" \
  --evidence-ref "active/shared/logs/traces/traces-<yyyy-mm-dd>.jsonl" --apply --json
```

`ticks` (and `execute`) on confidential/personal tiers require a matching scope
selection first — even for `--dry-run`:

```bash
pnpm scope use --tier confidential --tenant <slug> --organization <org>
KYBERION_BASE_ROLE=sovereign pnpm organization operation tick \
  --organization-id <org> --tier confidential --tenant-slug <slug> --dry-run --json
pnpm scope clear   # restore the default scope when finished
```

`ticks` performs one catch-up run per due operation; right after a recorded run it
correctly reports `"due": []` with the next due date projected.

### 7. Exercise incident, learning, and reconciliation

```bash
# Incident (detected -> triaging -> ...).
KYBERION_BASE_ROLE=sovereign pnpm organization incident add --organization-id <org> \
  --tier confidential --tenant-slug <slug> --incident-id <inc> --title "<title>" \
  --severity low --owner-role ops_owner --impact-summary "<text>" \
  --service-id <svc> --apply --json

# Learning candidates use closed vocabularies:
#   --source-type: incident_review|routine_exception|project_closure|governance_decision
#   --target-kind: pattern|sop_candidate|knowledge_hint|report_template
KYBERION_BASE_ROLE=sovereign pnpm organization learning enqueue --organization-id <org> \
  --tier confidential --tenant-slug <slug> --learning-id <learn> \
  --source-type routine_exception --source-ref <run-id> --title "<title>" \
  --summary "<summary>" --target-kind pattern \
  --evidence-ref "active/shared/logs/traces/traces-<yyyy-mm-dd>.jsonl" --apply --json

# Governance health check and projections.
KYBERION_BASE_ROLE=sovereign pnpm organization reconcile --organization-id <org> \
  --tier confidential --tenant-slug <slug> --dry-run --json
KYBERION_BASE_ROLE=sovereign pnpm organization status --organization-id <org> \
  --tier confidential --tenant-slug <slug> --json
KYBERION_BASE_ROLE=sovereign pnpm organization lineage --organization-id <org> \
  --tier confidential --tenant-slug <slug> --json
pnpm project show <prj> --json
pnpm project reconcile <prj> --dry-run --json
```

`reconcile: attention` with `stale_services` / `pending_decisions` entries is the
governance working as intended — clear them by refreshing service state and
advancing decisions.

## Evidence and logging conventions

- Every pipeline execution appends to `active/shared/logs/traces/traces-<date>.jsonl`.
- Cite the trace file as `--evidence-ref` on run records and learning candidates
  so each operational fact links back to its raw log.
- Organization state lives under
  `active/organizations/<tier>/<tenant>/<org>/state/`; project registry under
  `active/projects/<tier>/<tenant>/<project>/`. Both are gitignored runtime
  state — verification runs leave no tracked-tree pollution (`git status` clean).
- Never create ad-hoc directories for residue: runtime residue under reserved
  tenant paths (`*/shared/`) or unregistered slugs is rejected by current
  validation and only confuses operators.

## Retiring residue (never `rm`)

Retire — never delete — organization residue (typo slugs, empty tenant dirs,
superseded verification orgs). Move the whole subtree to the mission-archive
mirror layout so tenant scope and dates stay visible and no ad-hoc root appears:

```bash
mv active/organizations/<tier>/<tenant>/<residue> \
  active/archive/organizations/<tier>/<tenant>/<residue>-<yyyymmdd>/
```

`active/archive/organizations/` mirrors `active/archive/missions/<tier>/<tenant|shared>/`.
A future `organization archive` facade may govern this; until then this
documented move is the standard procedure.

## Troubleshooting (first-run friction log, 2026-09-28)

| Symptom                                                                                     | Cause                                                                                                       | Fix applied                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid tenant slug 'shared'`                                                              | Reserved partition name used as tenant                                                                      | Error now names the reserved set and points at `KYBERION_BASE_ROLE=sovereign pnpm tenant list` to find a valid `--tenant-slug`; empty residue dirs under `*/shared/` and unregistered slugs removed                                         |
| `decision add --record-status decided` rejected                                             | New decisions must start `proposed`; no `decided` state exists                                              | Error now shows the full transition path and approval requirements; `usage()` Notes document the lifecycle                                                                                                                                  |
| `proposed -> decided` transition rejected                                                   | Must advance one step (`pending_approval` next)                                                             | Transition errors now list allowed next states plus the full lifecycle diagram (decisions and incidents)                                                                                                                                    |
| `project create` → `POLICY_VIOLATION`                                                       | Organization-state write needs an authorized principal                                                      | The tenant-bound `organization_operator` suffices for its own tenant (re-verified 2026-12-04); sovereign only for shared-scope organizations                                                                                                |
| `project attach` → `already attached`                                                       | `project create --organization-id` auto-attaches                                                            | Error now says no action is needed and when a separate attach applies                                                                                                                                                                       |
| `run record --run-status succeeded` rejected                                                | `--evidence-ref` mandatory for success                                                                      | Error now shows the expected flag and an example trace path                                                                                                                                                                                 |
| `execution ref must be an existing path within the operation scope: pipelines/...`          | Run refs are scope-restricted; `pipelines/` belongs on the operation definition                             | Error now lists the allowed prefixes and explains the definition-vs-evidence split                                                                                                                                                          |
| `operation tick` → scope error (even `--dry-run`)                                           | Confidential/personal execution needs `pnpm scope use` first                                                | Error now prints expected vs actual scope and the exact `scope use` command; `usage()` Notes document it                                                                                                                                    |
| `Invalid organization learning candidate: /source_type ...`                                 | Closed enum vocabularies                                                                                    | Error appends the allowed values; `usage()` line shows the enums inline                                                                                                                                                                     |
| `pending_approval -> pending_approval --request-approval` rejected (2026-10-11)             | Same-status transition refused; requests opened only on status change                                       | Repeat `pending_approval` with `--request-approval --chosen-option` now re-requests (`re_request:true`), no deferred detour                                                                                                                 |
| `finish` blocked, then status active again + `archive not confirmed` (2026-10-11)           | Goal-gap dispatch realigns to active silently with no fresh gate reason                                     | Gap dispatch records a fresh gate reason; controller reports it instead of the archive fallback                                                                                                                                             |
| `finish` blocked on review task despite `review-task` success (2026-10-11)                  | Receipt ≠ task completion; REVIEW deliverable + `record-evidence` still needed                              | `review-task` prints next-step guidance and warns when the REVIEW doc is missing                                                                                                                                                            |
| `scope use` clobbers the current scope before `tick` (2026-10-11)                           | No stash/restore; `clear` only deletes                                                                      | `pnpm scope push` / `pnpm scope pop` stash and restore scope.env                                                                                                                                                                            |
| Residue org dirs removed with `rm` (2026-10-11)                                             | Deletion loses evidence; ad-hoc dirs violate the layout                                                     | Retire to `active/archive/organizations/<tier>/<tenant>/<slug>-<yyyymmdd>/` per §Retiring residue                                                                                                                                           |
| `kr measure` → `measurements: []`, objectives stay `unmeasured` (2026-12-04)                | `organization_operator` had no grant on the org KR ledger; the write failure was only a warning             | The ledger write runs as the organization's cadence dot (no operator grant on dot state); `kr measure` now fails loudly on a ledger write error and `--json` lists `not_measured` reasons                                                   |
| `operation run execute` → `succeeded` while baseline reports `needs_attention` (2026-12-04) | Run status reflected only step status, not the pipeline's domain result                                     | Pipelines declare a top-level `outcome`; attention opens one incident per operation, failed values fail the run (`baseline-check.json` declares it)                                                                                         |
| `kyberion charter propose --tenant <slug>` → `Higher tier required` (2026-12-04)            | The draft write ran without a tenant binding and the role had no grant on the tenant's `charter-proposals/` | Draft runs bound to the caller's own tenant (`--tenant` must equal `KYBERION_TENANT`); `mission_controller` may write only `knowledge/confidential/${KYBERION_TENANT}/charter-proposals/` — accepting still needs the human signing surface |
| `[CHARTER_PROPOSAL_TAMPERED]` on charter preview / accept (2026-12-04)                      | The agent can write `charter-proposals/`; the draft or its ledger changed off the governed path             | Ledger is hash-chained, binds each draft digest and logs every event to the audit chain; a draft failing `verifyCharterProposalStore` is never shown or accepted. Re-draft with `pnpm kyberion charter propose` (reseals the store)         |
| `charter propose --decision prioritization` → `not delegable` (2026-12-04)                  | Organization decisions use the charter vocabulary names                                                     | The error now lists the delegable names (e.g. `organization_prioritization`, `organization_review`)                                                                                                                                         |
| `ai-audit` schedule fails with only `exit=1` (2026-12-04)                                   | The pipeline op dropped the report's failing cases                                                          | The error names failing cases, reasons and the report path; stale `tests_ai` scope paths fixed                                                                                                                                              |
| `kyberion dot list` omits the organization cadence dot (2026-12-04)                         | Tenant dots are listed only for the bound tenant                                                            | The list prints a note with the tenant-binding command when no tenant is bound                                                                                                                                                              |
