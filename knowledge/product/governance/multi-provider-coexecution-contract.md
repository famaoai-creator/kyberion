---
title: Multi-Provider Co-Execution Contract
category: Governance
tags: [governance, multi-provider, cli, co-execution, xp-04, so-03]
importance: 9
last_updated: 2026-10-19
---

# Multi-Provider Co-Execution Contract

The broader topology, transport, trust, and coordination model is [Agent Communication and Coordination Model](../architecture/agent-communication-layer-model.md); this contract owns same-checkout provider authority and write concurrency.

Multiple provider CLIs (`claude`, `codex`, `agy`, `grok`, and future adapters such as
`gemini` / `copilot`) can run against the same repository checkout at the
same time. Each treats its startup working directory as implicit context and
reads the same instruction file (`AGENTS.md`, projected via the `CLAUDE.md` /
`CODEX.md` / `GEMINI.md` symlinks). Without an explicit contract for who may
read, write, and touch Git, concurrent providers can race on the same files
or silently escalate a worker into a Git-writing role. This document is the
canonical read/write matrix referenced from `AGENTS.md` §1 Invariants and
projected into provider-specific instruction surfaces (see
[CT-01](../../../docs/developer/improvement-plans-archive/2026-07/CLI_SUBAGENT_TEAM_PLAN_2026-07-25.ja.md)'s
generation ceremony). It formalizes §2 hard constraint 1 of
[XP-04](../../../docs/developer/improvement-plans-archive/2026-07/CROSS_PROVIDER_EXECUTION_PLAN_2026-07-25.ja.md).

## Startup cwd contract

Every provider CLI must be launched with its working directory set to the
**repository root**, or — when operating inside a mission — the **mission
worktree root**. No provider may assume, chdir into, or be launched from an
arbitrary subdirectory as its operating context; doing so breaks the
instruction-file discovery chain (`AGENTS.md` and its symlinks) and makes the
read/write matrix below unenforceable, since claim and ownership checks are
scoped to that root.

## Shared-checkout build freshness

`dist/` is a per-checkout artifact shared by every provider working in the
same worktree. When a session switches the checkout's branch, dist may hold
artifacts compiled from the old branch — including imports of workspace
subpaths that no longer exist (e.g. a removed `@agent/core/*` export). Those
surface far from the cause, as `ERR_PACKAGE_PATH_NOT_EXPORTED` inside an
otherwise unrelated pipeline step. A session that switches branches in a
shared checkout must rebuild (`pnpm run build`) before running pipelines,
gates, or baseline checks; a baseline-check L2 failure with
`dist_import_violations` in the report means exactly this. Rebuilding after a
branch switch is cheap insurance and never harms an in-flight claim holder —
dist contents are derived state, not authored state.

## Parallel development: one worktree per agent (recommended)

When several provider CLIs develop **in parallel on different branches**, do
not share one checkout: a branch switch or rebuild by one silently changes the
source and `dist/` the others execute. Give each agent its own git worktree,
created by the operator (a human or the mission owner — never a worker CLI,
since `git worktree add` writes `.git`):

```bash
pnpm kyberion worktree create codex-a --agent codex [--branch feat/x] [--base origin/main] [--bootstrap]
pnpm kyberion worktree list            # branch, agent, dist freshness, change-request owner
pnpm kyberion worktree remove codex-a  # refuses uncommitted work / live mission or claim unless --force
```

Each worktree lives at `.worktrees/agent-<name>` (gitignored, a WS-05
workspace-ledger root), so it has its own branch, index, `node_modules/` and
`dist/`; `--bootstrap` runs `pnpm install --prefer-offline` + `pnpm build`
there and stamps `dist/.session-build-head`. Launch the provider CLI with the
worktree root as its startup cwd (the printed `cd … && <cli>` hint) — the
startup cwd contract above applies to it as the repository root. Until the
worktree is bootstrapped, Node resolves packages upward into the parent
checkout's `node_modules/`, so run the bootstrap before trusting its runtime.
Details: [workspace-isolation](../architecture/workspace-isolation.md#m2--agent-worktrees-one-worktree-per-agent).
See the [Sandbox model](../architecture/sandbox-model.md) for execution restrictions and how results cross the boundary.

## Shared-checkout live verification

Source-run CLIs (`ts-loader` entrypoints such as `pnpm organization` /
`pnpm scope`) execute working-tree source directly, so **uncommitted edits
affect every provider sharing the checkout** — unlike `dist/`, there is no
build step isolating them. Live verification in a shared checkout follows:

- Prefer `--dry-run` first on every authoring command; real applies only for
  the operator's own tenant/org scope, never another session's.
- Isolate scope and paths: drive CLI probes with `KYBERION_SCOPE_ENV_PATH`
  pointed at `active/shared/tmp/` instead of mutating the shared `scope.env`;
  `scope push` / `pop` only around the operator's own tick sequence.
- Never hand-edit shared queues or ledgers (promotion queues, usage ledgers,
  mission state of other missions) — governed facades only.
- PR work happens in a dedicated worktree; the shared `main` checkout is
  reverted to clean once the branch carries the change, so other sessions
  stop executing your draft source.

## The read/write matrix

| Surface                                                                       | Who may act                                                                                                                                                                                                                           | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read (any repo file)                                                          | All providers, in parallel, unrestricted                                                                                                                                                                                              | Reads never race and never mutate state, so gating them would only add latency without a safety benefit.                                                                                                                                                                                                                                                                                                                                                                       |
| Write (repo files)                                                            | The holder of the active work-item claim only                                                                                                                                                                                         | Two providers writing the same file concurrently silently corrupts output; the claim is the single source of truth for who owns the pen.                                                                                                                                                                                                                                                                                                                                       |
| `.git/` and repo config (`.gitignore`, `package.json` workspace wiring, etc.) | Mission owner only — never a worker CLI                                                                                                                                                                                               | Git history and repo-wide config are mission-scoped state; a worker committing or reconfiguring on its own defeats the one-owner-per-mission invariant and can silently rewrite shared history.                                                                                                                                                                                                                                                                                |
| Runtime storage (scratch / staging / cache / artifacts)                       | Any provider, only in the storage-layout place for its purpose (scratch `active/shared/tmp/`, inbound `active/shared/staging/`, re-generable `active/shared/cache/`, deliverables via `writeScopedArtifact`) or mission-local storage | Ad hoc temp locations are invisible to cleanup and review, and can collide across concurrent providers; one governed place per purpose ([runtime-storage-layout](../architecture/runtime-storage-layout.md)) keeps them inspectable, tier/tenant-partitioned, and retention-governed.                                                                                                                                                                                          |
| Provider state directories (`.claude/`, `.codex/`, `.agy/`, `.gemini/`, …)    | Nobody hand-edits them; they are gitignored and reproduced by generation ceremonies                                                                                                                                                   | Per-provider state is derivable from the SSoT (team-roles + KD-05 profiles + working principles); committing hand-edited copies would let providers drift from the canonical role/tool definitions. Exceptions: `.claude/agents/`, `.agents/agents/`, `.devin/agents/`, `.cursor/agents/`, and `.codex/agents/` are generated **and tracked**, guarded by CT-01's drift check, so reviewers can see provider subagent definitions in diffs without anyone hand-authoring them. |

Each generated directory belongs to exactly one provider's discovery path: `.agents/agents/<name>/agent.md` is **AGY-only** (its `tools:` vocabulary, `subagent: true` and `commandExecutionPolicy` frontmatter are agy-specific), `.devin/agents/<name>.md` is Devin CLI, `.claude/agents/` is Claude Code, `.cursor/agents/` Cursor, `.codex/agents/` Codex. A CLI must consume only its own projection — the canonical `kyberion-` prefixed AGY agents are not valid input for other providers' agent loaders.

## Surface orchestrator sessions

A surface conversation thread (Slack / Telegram / Discord / iMessage /
terminal / web) may hold mission-owner authority — the same authority a CLI
orchestrator process holds — but ONLY through an active
[`OrchestratorSession`](../../../docs/GLOSSARY.md#orchestratorsession)
(SO-02) backed by a `mission-ownership:<MISSION_ID>` work-item claim (SO-03,
`libs/core/mission/orchestrator-session.ts`). There is no other path to owner
authority for a surface: no surface may be granted mission-owner permissions
by configuration alone, and `surface-roles.json`'s `writes: 'orchestrator'`
vocabulary member (SO-03) marks this exact ceremony as the only legitimate
route, never a blanket grant. The cwd contract above is unchanged — a
surface's orchestrator session still operates from the repository/worktree
root like any other provider process.

This does not add a new row to the matrix above; it constrains who may
qualify as "the mission owner" referenced in the `.git` row and the write
row's "active work-item claim" holder. A surface that has NOT completed the
OrchestratorSession ceremony remains an ordinary read/write-scoped surface
per its `surface-roles.json` entry — it cannot reach `.git`, repo config, or
another claim holder's write scope by conversation alone.

- **`.git`/repo config stays mission-owner-only**, and the owner may now be
  a surface's OrchestratorSession instead of a CLI process — the invariant is
  about WHO (the current mission owner, however it authenticated), not WHICH
  process kind.
- **Owner authority is never projected into worker delegations.** A surface
  (or CLI) process running under an active OrchestratorSession's
  `mission_controller` execution context must not leak that role into any
  spawned provider CLI delegation's environment (KD-05 capability-tier
  projection, XP-02's `buildProviderChildEnv` env minimization) — see
  `libs/core/provider/provider-permission-profiles.ts`'s exclusion of
  `MISSION_ROLE`/`SYSTEM_ROLE` from the delegation env allowlist. A
  delegation always runs at its assigned KD-05 tier (implementer / explorer /
  planner), never at the owner's authority.

## Same-checkout co-session (mission-optional)

When several provider CLIs share one checkout and need presence, path leases,
a blackboard, and Mesh-aligned handoffs **without** starting a mission, use
the co-session layer documented in
[`co-session-coordination.md`](../architecture/co-session-coordination.md)
(`libs/core/workforce/co-session.ts`, `pnpm exec tsx scripts/co_session.ts`). Co-session is the
same-checkout face of work-coordination vocabulary; it does **not** replace
peer messaging (Kyberion↔Kyberion transport) and must not write `.git`. Lift
to peer/Mesh or promote to a mission when cross-host delivery or ownership
evidence is required. Path leases here refine the matrix's write row for
ad-hoc same-checkout collaboration; they are not mission-owner authority.

## Change request ownership (forge-agnostic)

A pull request, merge request, Gerrit change or plain branch is owned by
whoever holds the claim on the WorkItem it delivers — never by whichever
agent last pushed to it. Bind the two with
`pnpm work link-change --item-id <id> --actor-peer-id <peer> [--branch <b>]
[--forge <label>] [--ref <forge id>] [--url <url>]` right after opening the
change request (`--branch` defaults to the current branch). Only the live
claim holder may link, and a branch belongs to at most one unfinished item,
so two providers never drive the same change request in parallel.

Before acting on someone else's change request (a CI fix, a review reply),
ask `pnpm work change-owner --branch <b>` (or `--forge <label> --ref <id>`):
if it names another live owner, hand off through `pnpm work handoff-item`
instead of pushing. `pnpm work update-change --change-state merged|closed`
records what was observed on the forge; while the claim is live only its
holder writes, after release any observer may. The binding lives in
`metadata.change_request` (`libs/core/workforce/work-item-change-request.ts`)
and calls no forge API: the branch is the join key every forge shares, and
`forge` / `ref` / `url` are opaque labels.

## Enforcement notes

- Write access is enforced through the work-item claim mechanism, not the
  provider's own permission system — a provider's local sandboxing is a
  defense-in-depth layer, not the source of truth.
- Worker-profile delegations (see KD-05 capability tiers and the XP-02
  provider permission-profile mapping) must not grant `.git` write /
  commit / push tools; only the mission owner's execution path may perform
  Git writes.
- Private git index (WS-01/02): every `implementer` provider CLI delegation
  is spawned through `buildDelegationSpawnEnv` with its own `GIT_INDEX_FILE`
  (seeded from HEAD, ledger-registered, deleted once the child and its
  process group are gone), so a worker's accidental `git add` never stages
  into the shared index. If a worker commits anyway, dispose moves the
  shared index to the new HEAD for the committed paths so the owner's next
  commit does not revert it. `KYBERION_SESSION_GIT_INDEX=0` disables it. Only the mission owner
  may commit a session index (`commitFromSessionIndex`), and only while HEAD
  still equals the index's baseline.
- Agent worktrees (`pnpm kyberion worktree create` / `remove`) are operator-only:
  the CLI refuses a delegated worker (`KYBERION_DELEGATION_DEPTH > 0`) and a
  process whose explicit `SYSTEM_ROLE` / `MISSION_ROLE` is not a mission-owner
  role, then runs the git operation through the same owner-path guard as
  session worktrees (`assertMissionOwnerPath`). `list` is read-only.
- Session worktrees are owner-only: per-session `git worktree`s for parallel
  writers are created (`createSessionWorktree`) and removed
  (`deleteRegisteredWorkspace`) only on the mission owner's path and only
  through the workspace ledger — never by a worker CLI. See
  [workspace-isolation](../architecture/workspace-isolation.md).
- Provider state directories that are gitignored but not yet regenerable by
  a ceremony (e.g. a newly adopted provider) must still be excluded from Git
  rather than committed ad hoc — add the ignore rule first, wire the
  generation ceremony as a follow-up.
- Provider account & profile isolation: When multiple accounts exist for a provider
  on the same host (e.g. personal vs corporate Google accounts for Antigravity CLI,
  or distinct Codex configurations), each execution context isolates its session and
  auth state via dedicated profile environments (`~/.agy-profiles/<name>` for `agy`,
  `CODEX_HOME` for `codex`). Kyberion supports selecting these profiles declaratively
  via `KYBERION_AGY_PROFILE=<name>` or backend instantiation options (`agyProfile`),
  preventing cross-account session pollution while preserving common developer dotfiles.
