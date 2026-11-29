### Changed

- `LlmProfile` gained a `terminated` flag (distill-policy schema +
  `mission-llm` resolution): a terminated profile is recorded as unavailable
  in the candidate list and its binary is never probed or spawned — in both
  the inspect path and the `runAdaptiveStructuredLlmProfile` execution loop,
  which now merges org/user `profile_overrides` so `terminated: false`
  re-enables the profile where the upstream binary still works (Enterprise).
- `standard` profile (command: gemini) is marked `terminated: true` —
  gemini-cli exits 41 "no longer supported" for individual Code Assist.
  Purposes that resolved to `standard` (`validate`, `workflow-reuse`, and
  the default) now map to `light`, preserving the fast codex path.
  [MSN-GEMINI-CLI-TERMINATED-20261129]
