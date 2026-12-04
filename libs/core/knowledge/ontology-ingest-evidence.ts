import type { ContextSecurityScope } from '../governance/context-security-scope.js';
import { readIngestedCardRevision } from '../information-assets/ingest-asset-ledger.js';
import type { OntologyFragment, OntologyProvenance } from './domain-ontology.js';

/** The parts of a candidate that cite evidence. */
interface OntologyCandidateDraft {
  concepts: ReadonlyArray<{ provenance?: readonly OntologyProvenance[] }>;
  assertions: ReadonlyArray<{
    evidenceId: string;
    evidenceSourceRef: string;
    evidenceRevision: string;
    provenance?: readonly OntologyProvenance[];
  }>;
}

/**
 * Re-read every cited ingest revision of an ontology candidate and replace the
 * owner's evidence fragments with the current ones; refuses when a cited
 * revision changed since review. Candidates are confidential-tier only.
 */
export async function refreshOntologyIngestEvidence(
  context: ContextSecurityScope,
  draft: Pick<OntologyCandidateDraft, 'concepts' | 'assertions'>,
  ownerFragments: readonly OntologyFragment[]
): Promise<OntologyFragment[]> {
  const citations = [
    ...draft.assertions,
    ...[...draft.concepts, ...draft.assertions].flatMap(({ provenance }) =>
      (provenance ?? []).map(({ evidence_id, asset_ref, source_revision }) => ({
        evidenceId: evidence_id,
        evidenceSourceRef: asset_ref,
        evidenceRevision: source_revision,
      }))
    ),
  ].filter(({ evidenceSourceRef }) => evidenceSourceRef.startsWith('asset:ing-'));
  if (!citations.length) return [...ownerFragments];
  const evidence = new Map<string, OntologyFragment>();
  for (const { evidenceId, evidenceSourceRef, evidenceRevision } of citations) {
    const match = /^asset:(ing-[a-f0-9]{16})@v([1-9][0-9]*)$/u.exec(evidenceSourceRef);
    if (!match || evidenceId !== evidenceSourceRef)
      throw new Error('[ONTOLOGY_EVIDENCE] Invalid ingest provenance binding');
    const earlier = evidence.get(evidenceId);
    if (earlier?.content.kind === 'evidence' && earlier.content.revision === evidenceRevision)
      continue;
    const current = await readIngestedCardRevision(context, {
      assetId: match[1],
      version: Number(match[2]),
    });
    if (current.sourceRef !== evidenceSourceRef || current.digest !== evidenceRevision)
      throw new Error('[ONTOLOGY_EVIDENCE] The approved ingest revision changed');
    evidence.set(evidenceId, {
      fragment_id: evidenceId,
      source_ref: current.sourceRef,
      source_tier: 'confidential',
      tenant_slug: context.tenant_slug,
      content: { kind: 'evidence', revision: current.digest },
    });
  }
  return [
    ...ownerFragments.filter(({ fragment_id }) => !evidence.has(fragment_id)),
    ...evidence.values(),
  ];
}
