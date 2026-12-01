---
category: Added
---

- **Browser-operator Muse flow** — `pnpm kyberion browser delegate` carries self-contained briefs, nested login/checkout roles, sealed site credentials, content-hash confirms, and `awaiting_human_actuation` handoffs over existing `browser control` sessions.
- **Login-aware drive + sealed fill CLI** — `delegate run` defaults to login-aware (snapshot → follow login link → re-snapshot); `credential use --username-ref/--password-ref` applies sealed fills via `fill_ref` inside the onMaterial sink; `logged_in` requires logout affordance (not bare マイページ).
- **Muse-style credential capture dialog** — `delegate credential capture` enqueues a `credential_capture` mailbox request; Side Panel 受信 shows username/password form; native host `register_site_credential` seals a BCRD card (password never enters mailbox JSON or planner status).
- **Passkey/MFA as `mfa_in_progress`** — real-Chrome control steps return mailbox `paused` (not `failed`) and drive pauses to `awaiting_human_actuation` on WebAuthn/MFA (OS dialog; no automatic passkey fill). Marketing passkey copy is a soft hint only. Resume aliases: `done` / `パスキー完了`. Side Panel `handoff_pending` notify carries a copyable resume command; credential capture shows the next `credential use` command after seal.
- **Credential fill side-channel** — `credential use` enqueues `fill_ref` with `value_secret` + fill-secret store (password never in mailbox JSON); capture `agent_resume` awaits `--request-id` instead of re-enqueueing; MFA classifiers drop bare `authenticat` false positives; `controlMfa` is tab-scoped with TTL.
