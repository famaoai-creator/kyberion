---
category: Fixed
---

- **catalog actuator export channels no longer double-wrap legacy context echoes** — actuators such as working-memory still return `{ ...context, [export_as]: result }` from their legacy handlers. The catalog SDK boundary now recognizes that exact echo shape against the dispatch input context and returns the op payload for the declared channel (or a one-key branded context patch when no channel is declared). This fixes pipelines whose templates expect `{{weekly_face.weeklyPath}}` but previously received the payload only at `weekly_face.weekly_face.weeklyPath`.
