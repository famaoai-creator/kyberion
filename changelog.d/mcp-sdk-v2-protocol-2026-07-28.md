---
category: Changed
---

- **MCP SDK v2 and protocol 2026-07-28** — Kyberion's MCP servers and client now use the v2 SDK (`@modelcontextprotocol/server` / `client` 2.4) instead of `@modelcontextprotocol/sdk` 1.x. The stdio server (`pnpm mcp:server`) and the default-off HTTP request server accept both 2025-11-25 clients (unchanged) and 2026-07-28 clients (`server/discover`, per-request `_meta`). Tool catalog, caller roles, tenant binding, approvals and OAuth checks are the same in both. The HTTP server also accepts the `Mcp-Method` / `Mcp-Name` headers and rejects a header that disagrees with the request body. Outbound HTTP MCP calls use 2026-07-28 when the remote server offers it; outbound stdio calls stay on 2025-11-25.
