---
title: Browser-operator Muse-flow delegation playbook
tags: [orchestration, browser, specialist, delegation, actuator, credentials]
last_updated: 2026-12-01
role_affinity: [operator, planner, implementer]
phase_affinity: [alignment, execution]
---

# Browser-operator Muse-flow delegation

Same shape as Muse's satofull run: the conversational planner writes a
self-contained brief; a browser-operator drives the real browser asynchronously;
login and checkout are nested roles with narrow leases; CAPTCHA / external apps
are human actuation, not failure.

## Roles

| Role                      | Spawn                               | May touch credentials               | May propose confirm |
| ------------------------- | ----------------------------------- | ----------------------------------- | ------------------- |
| planner (conversation)    | always on                           | no                                  | no                  |
| browser-operator          | `delegate submit`                   | no                                  | no                  |
| browser-login-operator    | `delegate role spawn --as login`    | yes (sealed card + onMaterial sink) | no                  |
| browser-checkout-operator | `delegate role spawn --as checkout` | no                                  | yes (content hash)  |

## End-to-end contract

```bash
# 1. Planner — self-contained brief only
pnpm kyberion browser delegate submit --brief brief.json --json

# 2. Hands — existing browser control session
pnpm kyberion browser control open https://www.example.com --no-wait --json
# Human: pnpm kyberion approvals --approve <id> --new-window
# Agent: pnpm kyberion browser control open https://www.example.com --approval <id>
pnpm kyberion browser delegate bind <BOD-...> --session <BCS-...>

# 2b. Login-aware drive (default) — snapshot → follow login link once →
#     re-snapshot → stop on stop_conditions / login form (still no fill/submit)
pnpm kyberion browser delegate run <BOD-...> --max-steps 4 --json
# Single-snapshot only: --policy observe
# Pauses with awaiting_human_actuation on need_host_permission, high-risk
# approval, or mfa_in_progress (passkey/WebAuthn — human completes the OS
# dialog; no automatic passkey fill on real Chrome). Side Panel 受信 gets a
# handoff_pending card with a copyable resume command. Resume aliases:
#   handoff resume <BOD> --observation "passkey or MFA completed"
#   handoff resume <BOD> --observation "done"
#   handoff resume <BOD> --observation "パスキー完了"
# Marketing copy that merely mentions パスキー does NOT hard-pause drive.

# 3. Login credentials — Muse-style Side Panel dialog (preferred)
pnpm kyberion browser delegate credential capture \
  --origin https://www.example.com --job <BOD-...> --wait --json
# Opens/awaits Side Panel → 受信 form; password goes to sealed BCRD only.
# After save, the panel shows the next credential-use command (handle + job).
# Seal key lives under active/shared/runtime/browser-control/ (checkout-local;
# retarget native host when switching worktrees).
# (CLI env register remains for automation: credential register --password-env)

pnpm kyberion browser delegate role spawn <BOD-...> --as login
# Sealed fill: values ride the fill-secret side-channel (not mailbox JSON).
pnpm kyberion browser delegate credential use <BOD-...> \
  --handle <BCRD-...> --username-ref <ref> --password-ref <ref> --json
pnpm kyberion browser delegate role release <BOD-...>

# 4. CAPTCHA / external app — first-class handoff
pnpm kyberion browser delegate handoff request <BOD-...> \
  --reason "CAPTCHA" --resume-check "captcha cleared"
# human clears captcha on the live session, then:
pnpm kyberion browser delegate handoff resume <BOD-...> \
  --observation "captcha cleared"

# 5. Checkout role — content-hash confirm
pnpm kyberion browser delegate role spawn <BOD-...> --as checkout
pnpm kyberion browser delegate confirm propose <BOD-...> \
  --content-json '{"item":"米","amount":10000,"points":10000}' --json
pnpm kyberion approvals --approve <APR-...> --new-window
pnpm kyberion browser delegate confirm apply <BOD-...> --approval <APR-...>

# 6. Done report — planner-readable fields only
pnpm kyberion browser delegate report <BOD-...> --status done \
  --summary "Applied" --fields-json '{"item":"米","amount":10000,"points":10000}'
```

Secret-named keys are refused in briefs, answers, confirm content, and reports.
Planner `status` projections never include session journals or password material.

## Mapping to the Muse brief

| Muse piece                      | Kyberion surface                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Self-contained work instruction | `browser-operator-brief.schema.json` + `delegate submit`                                                       |
| Browser executor                | `browser-operator` + `delegate run` (login-aware / observe) / `browser control` (ad-hoc)                       |
| Login specialist                | `browser-login-operator` / `role spawn --as login`                                                             |
| Checkout specialist             | `browser-checkout-operator` / confirm propose+apply                                                            |
| Secure vault + dialog           | Side Panel `credential_capture` → sealed `BCRD-*`; JIT fill via `credential use --username-ref/--password-ref` |
| Content-bound approval          | `computeApprovalPayloadHash` on confirm content                                                                |
| Human actuation                 | `handoff request/resume` → `awaiting_human_actuation`                                                          |
