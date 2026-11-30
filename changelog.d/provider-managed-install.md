---
category: Added
---

- Added the provider managed-install path (skeleton): third-party providers can now be declared through `pnpm provider:install` — an approval-bound declaration of egress facts (`external-api` + endpoint domains, or `local-only` with basis/attested_by) stored in `active/shared/runtime/provider-installs/system/providers.json` instead of hand-editing the shipped `provider-egress-policy.json`. Every declaration requires an approved, hash-bound, single-use installation-owner human approval; shipped provider ids can never be shadowed, and `loadProviderEgressPolicy` overlays valid declarations per call so installs take effect immediately. Contract claims (`training_use`) remain with the custody attestation path — a managed `external-api` provider still needs an attestation before confidential/personal material may reach it. Design: `knowledge/product/architecture/provider-managed-install.md`.
