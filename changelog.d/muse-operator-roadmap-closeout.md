---
category: Added
---

- **Terminal `resume`** — `pnpm terminal resume <sessionId> [--observation <text>]` clears a `secret_prompt` pause only after the prompt is verified gone (the observation, or the live buffer tail); a drained buffer with no observation stays paused and says so.
- **Desktop login lease** — a sealed handle with role `login` is typed into a desktop app only under a live `DLL-…` lease for that application (`login_lease_id`); a missing, expired or wrong-application lease is refused before anything is typed.
- **Browser recheck suspension, brief budget and parity** — a recheck that pauses for a human suspends further `recheck --automatic` runs of its source until the handoff resumes; briefs accept `max_steps` / `timeout_sec`, enforced by `run` (a caller can only lower them) and the brief validator now refuses unknown fields, matching the schema (parity-tested); `voice setup --json` reports a `readiness` verdict on the shared scale.
