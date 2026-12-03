---
category: Added
---

- **Agree to a personal charter in chat from a remote session** — where no signing surface is reachable (a cloud session), `pnpm kyberion charter propose --relayed` drafts a one-day personal charter and prints the exact statement and its digest; once the human agrees in chat, `pnpm kyberion charter accept-relayed --statement-sha256 <digest>` records it. Nothing proves the person agreed, so it is recorded as `agent-relayed:<session>` (weakest assurance) and limited to personal scope, internal reversible class-A decisions, no money, no external operations and one day. It only runs in a remote session, never replaces a charter signed on a surface, and `pnpm kyberion now` labels it. Concierge passkey signing is unchanged.
