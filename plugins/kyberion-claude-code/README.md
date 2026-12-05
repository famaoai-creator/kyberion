# kyberion-claude-code

A **real Claude Code plugin** that makes Claude Code a governed Kyberion front-end. Unlike `plugins/kyberion/` (the Cowork MCP connector, custom manifest), this plugin installs into Claude Code directly and bridges Claude Code's **native tool lifecycle** into Kyberion governance.

## What it adds

| Surface                     | Mechanism                                                                                          | Effect                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier-guard on writes**    | `PreToolUse` hook (Write/Edit/MultiEdit/NotebookEdit; Devin: write/edit/apply_patch/notebook_edit) | Denies writes that leak a higher knowledge tier — the CLAUDE.md §1 invariant, now **enforced**, not just documented. Fails open on hook error.                                                                                                                                                                                      |
| **Document reading guard**  | `PreToolUse` hook (Bash; Devin: exec — deny-only) + `kyberion-document-reading` skill              | Blocks hand-rolled office / PDF extraction (unzip, pdftotext, python-docx, …) and points to `pnpm kyberion read`; every other command falls through to Claude Code's own permission flow.                                                                                                                                           |
| **Unified audit trail**     | `PostToolUse` hook (Write/Edit/Bash; Devin: write/edit/exec)                                       | Records Claude-Code-initiated actions into Kyberion's audit chain → visible to Chronos / the feedback loop like any Kyberion action.                                                                                                                                                                                                |
| **Operating-guide priming** | `SessionStart` hook                                                                                | Injects the governance status + lifecycle reminder.                                                                                                                                                                                                                                                                                 |
| **Prompt capture**          | `UserPromptSubmit` hook                                                                            | Captures the initial user prompt as a shared coordination signal and suggests the next Kyberion step. Once a session passes 150 prompts or 1,500 audited tool events, it also suggests a handoff note + `/clear` (repeated every 25 prompts; per-session counter under `active/shared/runtime/session-length/`).                    |
| **Memory recall**           | `UserPromptSubmit` hook                                                                            | Adds up to 3 promoted product/public lessons whose title or tags match the prompt, as reference only (title, month, one-line gist, path). Skips commands, acknowledgements and short prompts; 800 ms budget after module load, fails open; receipts never hold the prompt. Off: `KYBERION_MEMORY_RECALL=off` (or `0`/`false`/`no`). |
| **Session close**           | `Stop` hook                                                                                        | Emits a review reminder so the session ends with an explicit handoff.                                                                                                                                                                                                                                                               |
| **MCP tool surface**        | `.mcp.json` → `kyberion` stdio server                                                              | The ~15 governed `kyberion.*` tools (pipeline/mission/knowledge/approval/audit).                                                                                                                                                                                                                                                    |
| **Lifecycle commands**      | `commands/`                                                                                        | `/ky-baseline`, `/ky-mission-start`, `/ky-review`.                                                                                                                                                                                                                                                                                  |
| **Collaboration skill**     | `skills/kyberion-coordination/SKILL.md`                                                            | Minimal operator workflow for prompt capture, mission start, and review handoff.                                                                                                                                                                                                                                                    |

All hook logic lives in the unit-tested `@agent/core/claude-code-hook.ts`; the hooks call the thin `dist/scripts/claude/claude_code_hook.js` wrapper.

## Install

Prerequisite: build the repo so `dist/` exists (`pnpm install && pnpm build`).

Add this directory as a plugin (or via a marketplace entry pointing here). The hooks self-locate the repo via `$CLAUDE_PLUGIN_ROOT/../..`, so no extra env is required when the plugin lives inside the repo.

Note: in this checkout the same hooks are also wired directly in the tracked
`.claude/settings.json` (`$CLAUDE_PROJECT_DIR/dist/scripts/claude/claude_code_hook.js`),
so they fire without installing this plugin. If the plugin IS installed too the
events fire twice — handlers tolerate that (join appends a duplicate presence
row, context blocks may appear twice), which is safe but noisy.

## Scope / roadmap

- v0.1: tier-guard (writes), audit (Write/Edit/Bash), SessionStart priming, prompt capture, Stop review handoff, MCP surface, 3 commands.
- v0.3: deny-only Bash gate (`PreToolUseShellDeny`, shell-command-policy denylist) and the `kyberion-document-reading` skill.
- Planned: richer mission-level summaries.
