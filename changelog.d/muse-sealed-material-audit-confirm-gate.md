---
category: Added
---

- Sealed material is now audited and masked on every open. `withSealedMaterial*` writes a fail-closed `sealed_material.open` audit record (allowed or denied, with the handle, target, tenant and role but never a value) and keeps the opened value on the active-secret masker for the duration of the sink. `pnpm secret handles list` and `pnpm secret handles revoke <SMAT-…>` list and revoke handles without showing values, and a boundary test pins decryption to that one module.
- Browser site credentials (BCRD) now wrap sealed material instead of keeping their own cipher. Existing inline cards are re-sealed on first open. `browser delegate credential list` and `credential revoke <BCRD-…>` manage the cards.
- A browser-operator job's content-hash confirm now gates high-risk steps that run for that job. The confirm binds one exact step, expires (15 minutes by default), is single-use, and can be withdrawn with `browser delegate confirm withdraw`. A gated step without a covering confirm is denied rather than escalated to a per-step approval.
- The browser-operator drive persists a cursor so step ids stay unique across pauses and resumes. Each drive and sealed fill sweeps expired secret side-channel entries and stale outbound fill secrets first.
- `browser delegate handoff resume --verify` takes a fresh snapshot and refuses the resume while a CAPTCHA or passkey/MFA prompt is still on screen. A recheck now reports which page-bound report fields changed since the job it re-ran.
