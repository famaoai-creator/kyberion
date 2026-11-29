---
category: Changed
---

- **`terminated` LLM profile flag** — `LlmProfile` gained `terminated`; resolution records the profile unavailable without probing or spawning its binary, in both `inspectLlmResolution` and the `runAdaptiveStructuredLlmProfile` execution loop (which now merges org/user `profile_overrides`, so `terminated: false` re-enables the profile where the upstream binary still works, e.g. Enterprise). The `standard` profile (gemini-cli, retired upstream for individual Code Assist — exit 41) is marked terminated; `validate`/`workflow-reuse`/default purposes remapped to `light`. [MSN-GEMINI-CLI-TERMINATED-20261129]
