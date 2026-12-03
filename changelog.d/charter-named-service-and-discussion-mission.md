---
category: Added
---

- **Charters can name one service, and can start missions from accepted discussions** — a charter's `external_operations` can now grant `{operation_id: 'service:lifecycle', service, operation}`. That grant lets the task session start, stop or restart only the named service with that operation, without asking. Delegating `service_lifecycle`, which covers every service, still works. A tenant charter that names the new decision type `discussion_mission_start` lets `issueMissionForDiscussion` start the mission of an accepted discussion while its approval request is still pending. The charter id is recorded on the `mission_started` event. A rejected request stays rejected.
