---
title: Provider managed-install declarations
tags: [provider, egress, governance, approval, installation]
concepts: [credential-custody]
last_updated: 2026-11-30
---

# Provider managed-install declarations

Status: skeleton (store + governance + gate overlay + CLI landed; plugin
manifest `providers` contributions are out of scope this iteration).

## Problem

A third-party provider that is not in the shipped
`provider-egress-policy.json` had exactly one way in: hand-edit the shipped
file. That is a design violation — installation-specific facts (this
installation talks to `api.acme.example`; this provider is a loopback
runtime that never leaves the machine) do not belong in a file the product
ships, and an unreviewed edit was an unapproved declaration with full gate
effect. The same class of gap was closed for `training_use` contract claims
by the custody attestation store; this closes it for **transport facts**.

## Model

A _managed provider declaration_ records only what a caller can observe or
verify about the provider's reach:

| field                   | meaning                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `provider`              | the provider id (registry key)                                                                 |
| `egress`                | `external-api` \| `local-only`                                                                 |
| `endpoint_domains`      | hosts the provider sends payloads to — required for `external-api`, forbidden for `local-only` |
| `basis` / `attested_by` | evidence + author of a `local-only` claim                                                      |
| `declared_at`           | declaration timestamp                                                                          |
| `approval`              | the human approval the declaration was applied under                                           |

What a declaration may **not** carry is as important: `training_use` and any
other contract claim stay with the custody attestation path
(`pnpm onboarding llm attest`). A managed `external-api` provider therefore
still reads `training_use: unknown` — confidential/personal material needs
an attestation or an `approved_providers` exception exactly as before; only
public material flows on transport facts alone. A managed `local-only`
declaration opens the tier the same way a policy `local-only` does.

## Trust shape

Identical rigor to the custody `none` / `local-only` attestation:

- Every declaration is bound to an approved, unexpired, authenticated human
  decision by the installation owner (`sovereign` / `owner`, `any_of`),
  hash-bound to the exact declaration values, usable exactly once.
- A managed id can never shadow a provider id already in the shipped policy
  — refused by the governance facade (against the shipped catalog), by the
  store write, and skipped by the gate overlay.
- A tenant-bound process cannot author, read, or benefit from managed
  declarations. Installation configuration is the installation owner's
  statement, not the tenant's; tenant material is never carried on it.
- A record that fails validation is ignored by the reader — fail-closed. A
  store entry whose map key disagrees with its inner `provider` field reads
  as invalid: the key is what the gate applies the declaration under, and a
  hand-edited key would smuggle one approval's claim onto an id nobody
  approved.
- Every applied declaration is audited as `provider.managed_install` and
  the apply result is recorded on the approval.

## Surfaces

- Store: `libs/core/provider/provider-managed-install.ts` →
  `active/shared/runtime/provider-installs/system/providers.json`
  (partitioned runtime root `provider_installs`, system partition —
  installation configuration, no tenant data).
- Governance: `libs/core/provider/provider-managed-install-governance.ts`
  (`requestManagedProviderInstallApproval`, `installManagedProvider`,
  approval channel `provider-install`).
- Gate: `loadProviderEgressPolicy` in `provider-egress-gate.ts` overlays
  valid managed declarations on the shipped catalog **per call** — never
  folded into the cached catalog — so an install applied after the first
  load is honored immediately. Shipped ids always win.
- CLI: `pnpm provider:install` (`scripts/provider_install.ts`):

```
pnpm provider:install --provider acme-llm --egress external-api \
  --endpoint-domain api.acme.example [--endpoint-domain acme.example] \
  [--basis <evidence>] [--attested-by human:<owner>] --request-approval
pnpm kyberion approvals --approve <request-id>
pnpm provider:install ...same values... --apply --approval-request-id <request-id>
pnpm provider:install --list [--json]
```

`local-only` takes no `--endpoint-domain` and requires `--basis` +
`--attested-by`. Bare invocation is a dry run that prints the request
command. `--request-approval` opens (or reuses the pending/approved match
for the identical payload), `--apply` records the declaration once the
approval is decided.

## Explicit non-goals this iteration

- Tenant use of managed providers. The managed overlay is invisible to a
  tenant-bound reader, so tenant material cannot ride on a managed
  declaration. Letting a tenant delegate to an installation-managed
  provider is a separate design decision (the tenant profile's attestation
  surface would need to name managed ids).
- Plugin manifest `providers` contributions. `plugin-managed-install.ts`
  already stages plugin contributions; whether an installed plugin pack may
  propose a managed provider declaration (and under what approval) is
  follow-up work.
- Uninstall. Re-declaring an installed provider requires a fresh approval;
  removal is a future governed surface.
