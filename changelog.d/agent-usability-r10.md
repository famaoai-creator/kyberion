---
category: Security
---

- actuator playground: secret-named param values (`pass|secret|token|otp|credential|api_key|private_key|cookie|authorization`) are now stored as `{{key}}` placeholders at record time — session files never hold cleartext credentials — and `--show`/`--drop-last` mask them at display, including sessions recorded before the masking existed. `--emit-adf` output is unchanged (same placeholders, same `adf.parameters`).
