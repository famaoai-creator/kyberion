---
category: Fixed
---

- **No second approval for a confirmed step** — `browser control` step verbs pass the delegation job only when its confirm covers that step, so an approved purchase is no longer asked twice.
- **Checkbox steps stick** — a selection step clicks the element and falls back to setting `checked` with `input`/`change` events when the click does not change the state.
- **Card and phone redaction** — card numbers are redacted only when the issuer prefix and Luhn check both match, and phone numbers need a `+` or separators. Transaction IDs and reference numbers are no longer masked as phone numbers.
- **Gmail readiness** — `email` account status reports `token_valid` from `gws` as ready, and separates `not_authenticated`, `token_invalid`, `token_unverified` and `status_unavailable`.
