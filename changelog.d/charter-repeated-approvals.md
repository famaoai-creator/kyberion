---
category: Fixed
---

- **`kyberion charter propose` drafts the reputational class its contents need** — it always drafted class A, which is below what a class B operation (`vcs:pr_create`) or a class C decision (`ingress_expose`) needs.
- **A charter that names external operations can run them** — a charter form or `charter propose --operation` draft that names external operations now delegates public-tier context, as each signed operation line already states; before, its empty read tier denied every named operation at use. Charters signed before this change keep the empty read tier and must be signed again. Such a charter now also qualifies for the delegation hints in `kyberion now`.
- **`kyberion now` points out approvals that keep coming back** — under an amendable personal charter, a delegable personal-scope operation asked for three or more times in 30 days is listed with the existing command that drafts the delegation. A target the human rejected or revoked, or one already covered, is not listed. Nothing is granted until the human signs.
