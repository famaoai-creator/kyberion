---
category: Changed
---

- **Egress policy gains staged `scoped_modes` — tenant-scoped egress is now enforce** — `egress-policy.json` grew a `scoped_modes` map (schema-validated, `additionalProperties: false`) for per-context warn→enforce rollout. `scoped_modes.tenant: "enforce"` is now on: an egress call that declares a `tenant_slug` may only reach declared destinations — an unlisted host returns `deny` instead of `warn`, while ambient (unscoped) calls keep the global `warn` mode. Confidential/personal tier egress was already mode-independent deny; this tightens the remaining case — public unlisted hosts under a tenant context. A scope set to `"warn"` softens without touching the global mode, and malformed or unknown scope keys fail closed at catalog load.
