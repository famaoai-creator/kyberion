---
title: Browser Task Mandate — risk-based delegation for browser control
kind: architecture
scope: repository
authority: design
phase: [alignment, execution]
tags: [browser, delegation, approval, risk, financial]
owner: ecosystem_architect
last_updated: 2026-12-03
concepts: [browser-task-mandate]
---

# Browser Task Mandate

## 1. Problem

Browser delegation used one approval per **origin × session** (`BCS-*`, 30 min). A payment that
crosses `www.payment.eltax…` → `portal.payment.eltax…` → `eltax.f-regi.com` needed three approvals,
three Side Panel "connect this tab" grants, and a second approval for the final click. The unit of
trust was the wrong size: the human had agreed to _a task_, not to three origins one at a time.

## 2. Model

A **Browser Task Mandate** (`MND-*`) is the human's one-time grant for a task:

| field                        | meaning                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `origins[]`                  | exact canonical origins the task may touch (1–10). No subdomain families.  |
| `payees[]`, `max_amount_jpy` | the business bounds the final commit is checked against                    |
| `risk_profile`               | `convenience` (default) or `financial_strict` (`browser-risk-policy.json`) |
| `expires_at`                 | 60 min default; 30 min for `financial_strict`; hard cap 120 min            |

Approval is an ordinary approval request (channel `browser-mandate`). It is decided at the terminal
(`pnpm kyberion approvals --approve <APR-…>`), which keeps separation of duties: the Side Panel never
decides approvals, because the approval store requires an attested terminal decision.

Once approved, the mandate covers every listed origin:

- `pnpm kyberion browser control mandate open <MND> <url>` mints a `BCS-*` session for that origin
  **without a new approval**. The session records `mandate_id`. Sessions still pin one origin, so
  the extension's origin checks are unchanged.
- The Side Panel's **委任サイトを一括許可** button requests Chrome host permission for all approved
  origins in a single user gesture (`chrome.permissions.request`). After that, no per-origin connect.

## 3. Risk gates (what still stops the run)

| gate                                          | when                                 | mechanism                                                                                                                               |
| --------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Mandate approval                              | once per task                        | approval request, terminal decision                                                                                                     |
| Origin outside mandate                        | any navigation or session            | `BROWSER_MANDATE_DENIED`; no session minted                                                                                             |
| Final irreversible commit                     | the purchase/submit that moves money | job `confirm` bound to amount, payee, origin and step hash; checked against the page immediately before the click (`--verify-snapshot`) |
| High-risk step without confirm                | `HIGH_RISK_OPERATIONS`               | per-step approval (unchanged)                                                                                                           |
| Credentials, card number, 3-D Secure, CAPTCHA | always                               | `handoff` to the human; the agent never reads or types them                                                                             |
| Anomaly                                       | `financial_strict` extras            | new payee, undeclared redirect hop, watch-mode focus loss                                                                               |

Ordinary in-scope steps (navigation inside the mandate, filling non-secret fields, pressing "next"
on the way to the confirmation screen) run without a prompt.

## 4. Financial-institution profile

`financial_strict` shortens TTL, requires origins declared up front for every redirect hop, makes
payees part of the final confirm binding (including the account last four digits), and enables
watch-mode pauses. Its regulatory references are listed in the policy file. The source of truth
for what is mandatory is the regulator text, not this document; FISC 14th edition clauses are not
yet mapped in full.

## 5. Status

Implemented in this slice: mandate store, approval linkage, exact-origin minting, CLI verbs
(`mandate request|status|revoke|open|follow`), `list_mandates` host message, Side Panel bulk grant,
two confirm-bypass and redaction fixes.

Merged from main (#1701, observe-only): `tabs` marks popups of a bound session with
`popup_from_session` (from `openerTabId`), and `handoff await` only observes the page. It never
clears the pause. The human (or an explicit `handoff resume`) still resumes the job. Automatic
resume on a page match was dropped on purpose.

Not yet implemented: watch mode (focus-loss pauses for `financial_strict`).

## 6. Relation to the accountability charter

A signed charter can grant `browser:extension_execute` per origin and per operation
(`submit_form`, `upload_file`, `download_file`, `delete`, `settings_change`) for governed
Chrome-extension runs. That standing grant is separate from a task mandate:

- A charter is a standing, signed delegation for a scope. It covers extension runs and never
  covers `purchase` or `credential_submit`.
- A mandate is one human approval for one task: an origin set, optional payees and amount, a
  short TTL. It only removes the per-origin session re-approval. Per-step high-risk approvals
  (`HIGH_RISK_OPERATIONS`) and final-commit confirms still apply.

Neither grants the other. Wiring control-session high-risk steps to a charter is not done.
