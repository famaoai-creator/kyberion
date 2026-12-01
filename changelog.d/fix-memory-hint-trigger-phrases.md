---
category: Fixed
---

- Fix promoted `knowledge_hint` records rendering the entire curated distillation document (YAML frontmatter included) as a single `## Trigger Phrases` bullet. Trigger phrases now derive from the curated title and `tags:` frontmatter entries, and the curated payload moves to a dedicated optional `content` field rendered under a `## Content` section with embedded frontmatter stripped and headings demoted. The two malformed generated records are rebuilt with their `created_at` and provenance preserved.
