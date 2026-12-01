---
category: Changed
---

- Custody attestations can now declare `egress: 'local-only'` under approval: `pnpm onboarding llm attest --custody system --provider <id> --training-use none --egress local-only --basis <loopback/no-network evidence> --attested-by <who> --request-approval` records the installation's claim that a provider never leaves this machine, and `evaluateProviderEgress` honours it with the same `basis: 'local-only'` the policy declaration carries — closing the unapproved bypass where local-only could only be declared by hand-editing the shipped `provider-egress-policy.json`. Person custody may not make the claim (a person's record is consent to send, not installation evidence), but person material honours the system's `egress` declaration as no-training evidence, the same way it reads the system's `none` attestation.
