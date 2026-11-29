### Changed

- `playground --list --search <term>` now routes across surfaces: the result
  carries `commands` (matching `pnpm kyberion` verbs from the cli-commands
  registry with English descriptions) and `pipelines` (`pipelines/`
  definitions runnable via `pnpm pipeline --input`, plus parameterized
  `pipeline-templates/` carrying a README hint) alongside `actuators`. "I
  want to X" gets one answer naming every surface that can do X; both keys
  are always present when `--search` is used, and empty arrays mean that
  surface had no match. [MSN-SEARCH-ROUTING-20261129]
