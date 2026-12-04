---
title: Tenant domain ontology and canonical concept references
tags: [architecture, knowledge, ontology, tenant]
concepts: [domain-ontology, competency-question, asset]
last_updated: 2026-12-04
---

# Tenant domain ontology and canonical concept references

The domain ontology answers a tenant's competency questions from scoped concepts, relations, records and evidence. The product concept registry owns product definitions. Intent Domain Ontology owns intent routing and execution requirements. Knowledge Taxonomy owns card classification. Business records and the Relationship Graph own their respective facts. Consumers can share typed concept references while each owner retains its rules and data.

A product reference resolves via the concept registry ID, for example `asset`. A tenant reference uses `<tenant>:<slug>`. Tenant vocabulary can reference a product type. A statement about a concept represents a rule, such as the finance role that normally approves purchase orders. A statement about a record includes the concept type and stable record reference, such as the member who approved PO-123. Record owners supply independently scoped record references. The query result carries the evidence reference and the exact expected evidence revision. The owner supplies stable source identity and immutable revision metadata.

The read-only pilot accepts already scoped fragments from trusted owners. It projects confidential data for one tenant through the existing context-fragment evaluator. The endpoints, predicate, relation and evidence must all pass visibility checks before contributing to an answer. Candidate assertions have no effect on answers. A newer evidence revision invalidates the older assertion in the next projection. Owners should build the projection per request from current authoritative fragments. Keep pilot outputs in the caller's authorized scope.

Before wiring a persistent publisher, bind approval to the exact candidate change, evidence revision and target scope. Revalidate current authority and expected revision before writing. Drafts can be authored and evaluated in a controlled fixture, then lifecycle transitions must use the owning approval and storage paths.

## Procurement pilot

After installing dependencies and building the repository, run from the repository root:

```sh
node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts
pnpm exec vitest run libs/core/knowledge/domain-ontology.test.ts
```

The synthetic fixture contains a standard policy, two completed approvals, a quote and a draft. Eight questions compare exact structured answers, including source and revision. The baseline uses the existing lexical ranker over the same five evidence documents with fixed query strings. Both approaches returned the expected first source for all four positive cases. The lexical ranker returned a related document for all four cases with no authorized assertion. The ontology returned no assertion in those cases. All eight ontology outcomes remained identical after adding seven fragments that crossed tenant, tier, organization, project or record visibility boundaries.

These numbers characterize the synthetic fixture. Lexical retrieval measures document relevance, and the structured queries are supplied explicitly. Natural-language translation, candidate publication, live tenant integration and retrieval augmentation require their own evaluation.

## Kyberion Decision and Approval pilot

The same visibility rules support a read model for existing Decision Ledger and Approval records. Query by case, item and key for the current decided value, or by case and ID for a historical value. The answer carries the original human decision, source and version. Every cited basis reference and revision must be independently visible. An active proposal or unavailable basis yields no answer. Approval history keeps approved, rejected and revoked states distinct, and shows the application outcome separately and verifies the stored presentation digest against the reviewed content. The view carries history and evidence. Effect consumers still use the existing approval and Charter checks.

The same evaluator runs both pilots. The Decision experiment writes decisions through the existing ledger in an isolated scratch directory, supersedes one record through its normal write path and reads them back through the ledger. The Approval side uses synthetic records shaped by the current store contract and its real presentation digest. The fixtures cover release decisions, service goals, access proposals, restricted budget evidence and outbound approval. Each of 12 questions checks the expected ID, state, value, source, actor, timestamp and evidence, and is repeated after adding invisible fragments. The typed view matched 12/12 expectations and all 12 results were invariant. The existing lexical ranker selected the expected source first in 6/7 positive cases and returned related documents on all five no-answer cases.

This run evaluates deterministic operator queries in an isolated local corpus. Tenant authoring, the approval decision UI, external effects and natural-language interpretation have separate acceptance tests.

### Approval history CLI

From an authenticated, confidential mission scope, inspect an approval request by its storage channel and ID:

```sh
node --import ./scripts/ts-loader.mjs scripts/approval/approval_inbox.ts explain --channel terminal --id <approval-id>
```

Use `pnpm scope show` to check the current work scope. The lookup uses the active scope and the existing approval reader. The answer includes the original decision, evidence digest and effect outcome when available. A missing, inaccessible or unverified record yields `{"status":"unavailable"}`.

### Decision Ledger evidence CLI

From a confidential mission that can read the case and agenda, run:

```sh
pnpm kyberion customer-decision explain --case <case-id> --item <item> --key <key> --json
pnpm kyberion customer-decision explain --case <case-id> --decision <decision-id> --json
```

This reads the existing tenant case ledger and verifies the decision's cited agenda against the visible agenda content hash. The first command returns the current decision; the second can show a superseded decision while its evidence still verifies. Missing, unsupported, changed or out-of-scope evidence yields `{"status":"unavailable"}`.

### Shared record concepts and log evidence

A Decision Ledger answer carries the product concept ID `decision-record`. An Approval Store answer carries `approval-request`. Both resolve through the same concept registry used for `asset` and tenant vocabulary references. `routing-decision` remains the execution-routing concept. `execution-trace` describes runtime observations, and `evidence` describes recorded support for a claim.

A local audit sample on 2026-11-30 contained 207 explicitly public, unbound entries. Among them were 19 mission lifecycle events and zero approval-gate or approval-decision events. These events describe runtime activity. A decision or approval answer requires its source ledger or store, and a trace can support a CQ only after its scope and evidence binding are verified.

### Candidate validation and competency questions

`evaluateOntologyCandidate(scope, input, ownerFragments)` accepts a versioned JSON bundle of tenant vocabulary, candidate assertions, fixed competency questions and relationship shapes. The caller supplies the existing authorized mission scope and the scoped records and evidence provided by their owners. The bundle carries candidate data and cannot supply approval state, evidence records or its own authority.

The preview checks exact answer IDs and evidence regardless of result order, reports declared vocabulary unused by the questions, and diagnoses missing relationships, maximum cardinality and object type. Shape counts use distinct target IDs. Unavailable references and stale citations are reported separately from valid empty answers. The ordinary read projection continues to exclude candidates. Shapes can constrain endpoint datatype to `concept` or `record`. Candidate revisions can be submitted for scoped approval and published after an authenticated tenant approver accepts the exact revision and current evidence.

After building core, run the evaluation to see the candidate preview alongside the procurement and Decision results. Add `--candidate-schema` to print the JSON Schema generated from the same strict storage contract.

```sh
node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts
node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts --candidate-schema
```

Candidate relation shapes can set `datatype` to `concept` or `record` to constrain the endpoint representation. The evaluator reports the expected and observed kinds alongside the existing range and cardinality checks. Older revisions can omit the field.

### Immutable draft revisions

Under an active confidential mission scope, use the existing scoped artifact store to save internal candidate state. The revision includes the validated JSON and the complete work scope. An identical save returns the same revision. Loading requires its artifact index entry and recomputes the revision. The same identifier is unavailable in another task, session or tenant.

Trusted dispatch callers use `saveOntologyDraft` with an active issued envelope and confidential write authority. The API does not issue or infer its authority from caller input.

Runtime callers can load a revision with `loadOntologyDraft` and pass it to `evaluateOntologyCandidate` with fresh owner fragments. A saved draft can contain references that require repair. The evaluation reports those against current evidence. Saving creates an internal work artifact and carries no approval or publication authority.

### Knowledge card subject lookup

Knowledge Taxonomy supplies `kind`, `authority` and `scope`. Optional `about` references identify a card's subject by product or tenant concept ID. The ingest ceremony checks the exact Markdown being written, including that its linked fields match the candidate metadata after scrubbing. Product IDs resolve through the registry. Tenant links require matching tenant-wide vocabulary from a trusted scoped owner adapter. Public and shared cards only accept product references.

Optional `relations` declare candidate triples with subject, predicate, object and source revision. The revision must match the source version, or the content digest for unversioned input. Card relations do not contribute facts to the ontology read projection.

Use `wisdom:knowledge_search` with `params: { "about": "approval-request", "limit": 3 }` for direct lookup of a product concept. Use `query` for lexical and hybrid lookup. Supply one of `query` or `about`. An explicit `tier` narrows the caller’s allowed tiers before scanning. Direct concept lookup supports public and confidential cards. Use `query` for personal knowledge. The direct lookup uses the existing card eligibility resolver before matching subject metadata. Only cards with an explicit, matching `about` link can appear in direct results. Use `query` to search unlinked cards. Direct lookup scans current Markdown and builds hints only for cards with valid subject links. It skips JSON hints, body chunks and embedding hydration. Reusing an index through the core API also rechecks the matched document bytes and exact confidential scope. The disk cache holds embedding vectors keyed by text hashes.

Run `node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts` for the fixed corpus. With supplied concept IDs, direct lookup returned the expected source in the first three results for 4/4 questions. Lexical lookup returned the expected source in 0/4 questions. Adding a confidential card to the fixture index changed none of the four public result lists. This evaluates linked retrieval with fixed IDs and synthetic documents.

### Relationship neighborhood

Trusted callers can use `openDomainOntology(scope, fragments).neighborhood(subject, { maxDepth, limit })` to read outgoing paths. Traversal follows ratified assertions whose endpoints and cited source revisions passed the projection's visibility checks. It returns one shortest path per reached endpoint, with a predicate, source and revision for each step. The default is two hops and 25 results. Depth is bounded at four hops and results at 100. Candidate assertions remain excluded even when the same projection supports candidate preview.

### Authorized extraction into candidate drafts

The Wisdom TypeScript adapter `runOntologyCandidateExtraction` accepts exact source bytes and a visible, trusted owner evidence fragment whose revision is the SHA-256 of those bytes. It requires an active confidential work envelope, scrubs the source before reasoning, and sends it in a framed local-only reasoning payload. Each suggested assertion must quote the scrubbed source. Ingest supplies the citation from the trusted fragment and validates endpoints before saving an immutable candidate draft. The adapter returns a candidate revision for the existing draft reader and evaluation path. Visible owner concepts take precedence over generated definitions with the same ID. An existing verified owner assertion takes precedence over generated alternatives for the same subject and predicate.

The ingest asset ledger records the digest of each newly landed scrubbed card in `card_sha256`. This is distinct from `content_sha256`, which identifies the original source for deduplication. Older ledger rows may omit the landed-card digest.

After a successful ingest, an authorized caller can pass the returned asset ID and version to `runIngestedOntologyCandidateExtraction({ assetId, version })`. Wisdom reopens the latest ledger entry under the active tenant and work scope and verifies the current landed bytes. Successful extraction cites the asset's versioned provenance reference and card digest. A superseded version, inaccessible card or mismatched digest cannot start extraction.

A confidential ADF can run `wisdom:ontology_candidate_extract` after a successful `ingest:commit`. Guard the step with `commit.committed == true` to skip duplicate landings. Set `asset_id` and `version` to the corresponding output fields. The result in `ontology_candidate` contains the draft revision. Scheduled incremental sync retains its existing source-discovery behavior.

```json
{
  "role": "sink",
  "op": "wisdom:ontology_candidate_extract",
  "params": {
    "asset_id": "{{commit.asset.asset_id}}",
    "version": "{{commit.asset.version}}",
    "export_as": "ontology_candidate"
  }
}
```

### Ratification review requests

An authorized caller can use `requestOntologyRatification(revision, requester)` to register the exact candidate in the scoped memory promotion queue and open a human review in the canonical approval store. The queue entry points to the draft artifact and uses the ontology-owned review path. The decision proof is shared with scoped learning approval. The request presents the stored candidate and its citations and binds the immutable revision to the full work scope and exact confidential destination. Repeated requests for the same revision reuse the existing decision record. The separate `ratifyOntologyDraft(revision, approvalRef, ownerFragments)` operation checks the authenticated decision and current tenant approver membership. It re-evaluates citations, competency questions and constraints against a fresh trusted owner projection. A valid result is published at the approved confidential destination, and the one-shot approval records the exact consumed effect. The promotion queue is then updated with the destination and decision provenance. If a queue write is interrupted, `reconcileOntologyPromotionQueue(revision)` reapplies the projection from the verified publication and consumption receipt.

When the tenant's owner or approver has signed an accountability charter naming `learning_promotion`, `requestOntologyRatification` decides the revision under that charter instead of opening a human review. The charter ledger records a consumption whose correlation id is the revision's exact effect binding, and the call returns `{ref: 'charter:<id>', status: 'approved'}`. `ratifyOntologyDraft` with that reference, and every later read of the publication, checks again that the ledger still holds the decision, that the charter was valid when it decided, and that the signer still holds tenant owner or approver authority. The destination is always the tenant's confidential tier. Cross-tenant alignment disclosure is not covered and stays with a human.

Use `openRatifiedDomainOntology(revision, ownerFragments)` in the owning work scope to query the published revision. It verifies the stored candidate, scope and approval consumption before building the graph, and evaluates current trusted owner fragments again. Its ordinary `answer` and `neighborhood` methods return the cited owner evidence. Await both ratification and opening the published graph. For ingest citations, each call loads the exact active ledger version and verifies the current card bytes. A supplied owner fragment cannot replace the ledger-backed proof.

### Tenant alignment requests

`requestOntologyAlignment` opens a review in the active participant's approval partition. The proposal contains only two namespaced concept IDs and an `exactMatch` or `closeMatch` relation. Both participants review the same canonical digest, regardless of endpoint order. This request phase does not read either concept's document content.

An approved public brokerage mission with purpose `ontology-alignment` can call `brokerOntologyAlignment(proposal, approvals)`. Pass the two review references in the canonical order returned by `describeOntologyAlignment` (tenant slug ascending). The broker checks each tenant's distinct authenticated approval and current approver membership. It records the proposal digest in the durable audit chain before returning the approved mapping metadata and audit event ID. Mapping verification does not open any concept source file or grant permission to read one.

Candidate and ratified concept records support optional language-keyed `pref_label` and `alt_labels`, plus a short `definition`. The existing `label` remains the fallback for callers using a single display string. A scoped concept lookup returns the multilingual fields only when the concept itself is visible.

### Decision and Approval pilot CLI

Run after building the core package.

```sh
node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts --decision-question 'service release channel current'
node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts --decision-question 'External release pending-retry'
```

The synthetic fixture uses the current Decision Ledger implementation and Approval contract. The result includes the structured answer and its evidence, or `null` when the question should be held, alongside the top document returned by the lexical baseline. The reported medians cover five in-process lookups after one warmup per question. They exclude opening a document and operator review.

In the 12-question run, structured lookup matched all expected outcomes and held all five cases that required it. Lexical lookup ranked the expected source first for six of seven positive cases and returned a document for all five hold cases. The per-question medians in this run ranged from 0.0002 to 0.011 ms for structured lookup and 0.24 to 0.83 ms for lexical lookup.
