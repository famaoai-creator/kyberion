---
category: Added
---

- **MCP mission creation can run under a charter when the server's identity is proven** — `kyberion.mission.create` from an MCP client always waited for a human approval, because the server's identity comes only from its own environment. It now proceeds without a request when the server's NHI (`KYBERION_MCP_NHI`) holds a live, human-approved session admission (`KYBERION_NHI_SESSION`) for the server-bound tenant and that tenant's signed charter names the new decision type `mcp_mission_create`. An NHI named only in the environment proves nothing. Mission lifecycle steps and `service.actuate` stay with a human.
