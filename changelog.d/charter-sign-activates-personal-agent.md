---
category: Changed
---

- **Signing a personal charter also activates the provisioned personal agent identity** — a personal charter only takes effect for an agent whose identity is active, and activation used to need a separate onboarding-authority approval. Signing a personal-scope draft as proposed in Concierge now activates the owner's provisioned identity in the same act, as the onboarding-authority flow already does: the signed statement names the exact identity (a change between preview and acceptance is refused as `statement_changed`), activation runs only after the charter is accepted, and suspended or retired identities are never reactivated here.
