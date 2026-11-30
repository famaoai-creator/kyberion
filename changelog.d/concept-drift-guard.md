---
category: Added
---

- **Concept drift guard** — the concept-registry gate now treats a qualified GLOSSARY heading `Term (qualifier)` as a homonym signal: it must be a declared sense or the registered term's own glossary anchor, so a qualifier can no longer appear on an unregistered or undeclared base (acronym expansions like `NHI (Non-Human Identity)` are exempt by shape; known pending ambiguities sit in `qualified_headings_without_registration`). `Promotion` is registered with its three live senses — memory, scratch, and pipeline — and `Scope Envelope` with its own entry.
