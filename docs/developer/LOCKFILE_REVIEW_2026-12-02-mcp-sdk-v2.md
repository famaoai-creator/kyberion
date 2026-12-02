---
title: pnpm lockfile review evidence 2026-12-02 MCP SDK v2 migration
tags: [release-governance, lockfile, security, mcp, 2026-12]
last_updated: 2026-12-02
status: active
---

# pnpm lockfile review evidence (2026-12-02 MCP SDK v2 migration)

This file is the explicit review evidence required by `check:lockfile-commit-gate`
for the MCP SDK v2 migration (mission `MSN-MCP-SPEC-20261202`).

- **Reason for update**: the v1 SDK line (`@modelcontextprotocol/sdk` 1.x) only
  receives bug and security fixes for at least six months after the v2 release
  (2026-07-27). v2 implements MCP protocol revision 2026-07-28 and still serves
  2025-11-25 clients.
- **Removed**: `@modelcontextprotocol/sdk@1.32.1` (root and `@agent/shared-network`).
  No other workspace package depended on it, so it leaves the lockfile entirely.
- **Added** (root and `@agent/shared-network`, all from the official
  `modelcontextprotocol` organization):
  - `@modelcontextprotocol/server@2.4.0` and its dependency `@modelcontextprotocol/core@2.4.0`
  - `@modelcontextprotocol/client@2.4.0`
  - `@modelcontextprotocol/node@2.1.2` (Node HTTP adapter)
  - `@modelcontextprotocol/express@2.0.2` (Express bearer-auth middleware)
- **Transitive packages**: no new third-party package snapshot was added. The v2
  packages' dependencies (`zod`, `jose`, `pkce-challenge`, `cross-spawn`,
  `eventsource`, `eventsource-parser`, `cors`, `hono`, `@hono/node-server`) were
  already resolved in the lockfile.
- **Install scripts**: none of the added packages declares an install script;
  `check -- --only install-script-allowlist` passes.
- **Release age**: all added versions were published on or before 2026-10-23,
  well past `minimumReleaseAge` (1440 minutes).
- **Verification**: `pnpm install`, `pnpm build:packages`, `pnpm build:repo`,
  `pnpm typecheck`, and the MCP test suites (shared-network `mcp-*`, core
  `service-engine` / `service-mcp-execution`, `scripts/mcp`) pass on this lockfile.
- **Reviewed lockfile**: `pnpm-lock.yaml` sha256: fea637efeccd724c58c0ca45cea80bf387a296295a170499ccb5ba9bbaf49f0a
