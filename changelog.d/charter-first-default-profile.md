---
category: Changed
---

- **Silence no longer consents by default** — the default autonomy tier profile is now `charter_first` instead of `hotl_default`. Outside a signed accountability charter, the ten intent rules `hotl_default` demoted to `notify` (service start/stop, interactive browser, document generation, browser extension, desktop destructive action, ingress expose, customer outbound send, security audit delivery, feature release, VCS publish) ask a human again instead of running after a 120-minute veto window. Intents a charter covers still run without a per-action approval. The autonomous-ops adjustments are unchanged. To keep the previous behavior, select it deliberately: `KYBERION_AUTONOMY_PROFILE=hotl_default` or a `tenant_profiles` entry.
