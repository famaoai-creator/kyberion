---
category: Added
---

- **Browser-operator pauses reach the operator without yanking them** — `delegate run` / `handoff request` / `recheck` queue a Side Panel handoff notice for every `awaiting_human_actuation`; the drive pauses with `kind=captcha` when a snapshot looks like a CAPTCHA; pauses carry an optional TTL (`--ttl-sec`, `--pause-ttl-sec`), `status` projects `human_actuation.stale`, and resuming an expired pause fails with `[BROWSER_OPERATOR_HANDOFF_EXPIRED]`.
- **New `browser delegate` verbs** — `brief validate <file>` (example brief: `knowledge/product/orchestration/browser-operator-brief.example.json`), `wait <BOD> --until paused|done`, and `recheck <BOD> --session <BCS>`, an observe-only re-run of a done job that refuses login, credential and confirm jobs and non-read-only ops. Standing or scheduled rechecks are not implemented.
- **Concierge** — a shell-level gate banner (`role="status"`, `aria-live="polite"`, plain link, no navigation) announces pending needs-you items and an un-onboarded profile; browser-operator jobs awaiting confirmation, a human step, or an answer appear in Needs you as read-only cards with a copyable command.
