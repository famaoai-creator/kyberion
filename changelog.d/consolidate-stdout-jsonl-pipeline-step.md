---
category: Changed
---

- Consolidate two burned-down duplication families tracked by the concept-consolidation gate: stdout JSONL scavenging now lives in `parseJsonLinesFromText` / `parseLastJsonLineFromText` in `foundation/json` (replacing five per-file `parseLastJsonLine`/`parseJsonLines`/`lastJsonLine` implementations across provider, virtual, and shared-voice code, with safe-JSON enforcement on the os-accessibility path), and the actuator `PipelineStep` interface moved to `libs/core/actuator/actuator-op-registry` with nine helper files re-exporting it instead of redeclaring the shape. Baseline tightened accordingly.
