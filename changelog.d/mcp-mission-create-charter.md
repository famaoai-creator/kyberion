---
category: Added
---

- **MCP mission creation and lifecycle can run under a charter when the server's identity is proven** — `kyberion.mission.create` and the mission lifecycle tools from an MCP client always waited for a human approval, because the server's identity comes only from its own environment. They now proceed without a request when the server's NHI (`KYBERION_MCP_NHI`) holds a live, human-approved session admission (`KYBERION_NHI_SESSION`) for the server-bound tenant and that tenant's signed charter names the decision type: `mcp_mission_create`, `mcp_mission_progress` (record evidence, review, verify, distill) or `mcp_mission_finish` (irreversible). Each charter decision is made per call and bound to the payload with the mission snapshot; a mission that changed before execution is refused. An NHI named only in the environment proves nothing. `service.actuate` stays with a human.
