import { describe, expect, it } from 'vitest';
import { createDistillCandidateRecord } from './distill-candidate-registry.js';
import {
  PROMOTED_MEMORY_CUE_MAX_CHARS,
  PROMOTED_MEMORY_TAG_LIMITS,
  buildPromotedMemoryMarkdown,
  buildPromotedMemoryRecord,
  derivePromotedMemoryTitle,
  promotedMemoryContentTags,
  proposePromotedMemoryFrontmatter,
  type PromotedMemoryRecord,
} from './promoted-memory-builder.js';
import { isMeaningfulPromotionCandidate } from './promoted-memory.js';
import { compileSchema } from '../foundation/ajv.js';
import { pathResolver } from '../path-resolver.js';

const CONCEPTS = [
  { id: 'tenant', term: 'Tenant' },
  { id: 'co-session', term: 'Co-Session' },
];

function hintCandidate(overrides: Record<string, unknown> = {}) {
  return createDistillCandidateRecord({
    candidate_id: 'mem-MSN-REACH-FIXTURE-20261205-2026_12_05',
    source_type: 'mission',
    tier: 'public',
    title: 'Tenant-scoped readers must probe their own partition',
    summary:
      'Enumerators bound to a tenant cannot list the tier root; probe <tier>/<bound> through libs/core/knowledge/knowledge-index.ts instead.',
    status: 'promoted',
    target_kind: 'knowledge_hint',
    evidence_refs: ['active/missions/public/MSN-REACH-FIXTURE/evidence/implementation-report.md'],
    created_at: '2026-12-05T01:02:03.000Z',
    updated_at: '2026-12-05T01:02:03.000Z',
    metadata: {
      knowledge_domain: 'product',
      hint_scope: 'mission',
      hint_triggers: ['tenant partition probe'],
    },
    ...overrides,
  });
}

/** A record as written before retrieval metadata existed. */
function legacyRecord(): PromotedMemoryRecord {
  return {
    record_id: 'mem-LEGACY-2026_10_01',
    kind: 'pattern',
    tier: 'public',
    knowledge_domain: 'product',
    title: 'Keep service auth readiness suffixes strategy-specific',
    summary:
      'Catalog-driven auth readiness must preserve strategy-specific secret matching when credential suffixes move into shared schemas.',
    candidate_id: 'mem-LEGACY-2026_10_01',
    evidence_refs: ['active/missions/public/MSN-LEGACY/evidence/test-report.md'],
    created_at: '2026-10-01T21:39:45.838Z',
    applicability: ['mission'],
    reusable_steps: ['Model strategy-specific credentials separately'],
    expected_outcome:
      'Readiness derives from schema-governed defaults (service-auth-catalog.json).',
  };
}

describe('promoted memory retrieval frontmatter', () => {
  it('emits deterministic title, tags and last_updated in the frontmatter', () => {
    const first = buildPromotedMemoryRecord(hintCandidate());
    const second = buildPromotedMemoryRecord(hintCandidate());
    expect(first.retrieval_metadata).toEqual(second.retrieval_metadata);
    const metadata = first.retrieval_metadata!;
    expect(metadata.title).toBe('Tenant-scoped readers must probe their own partition');
    expect(metadata.last_updated).toBe('2026-12-05');
    // Structural lane first, then content tags.
    expect(metadata.tags.slice(0, 3)).toEqual(['knowledge_hint', 'public', 'product']);
    // Module path referenced in the text becomes a stable token; the mission
    // evidence path does not.
    expect(metadata.tags).toContain('knowledge-index');
    expect(metadata.tags.some((tag) => tag.includes('msn'))).toBe(false);
    expect(metadata.tags.some((tag) => tag.includes('implementation-report'))).toBe(false);
    // Neither role nor stage is derivable from this candidate: omitted, not guessed.
    expect(metadata.role_affinity).toBeUndefined();
    expect(metadata.runtime_stages).toBeUndefined();

    const markdown = buildPromotedMemoryMarkdown(first);
    expect(
      markdown.startsWith('---\ntitle: "Tenant-scoped readers must probe their own partition"\n')
    ).toBe(true);
    expect(markdown).toContain(`tags: ${JSON.stringify(metadata.tags)}\n`);
    expect(markdown).toContain('last_updated: 2026-12-05\n');
  });

  it('matches concept-registry ids and declared tags, and keeps affinities only when declared', () => {
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'mission',
          hint_triggers: ['tenant partition probe'],
          tags: ['Read Gate'],
          role_affinity: ['implementer'],
          runtime_stages: ['execution'],
        },
      })
    );
    const metadata = record.retrieval_metadata!;
    expect(metadata.tags).toContain('read-gate');
    expect(metadata.tags).toContain('tenant');
    expect(metadata.role_affinity).toEqual(['implementer']);
    expect(metadata.runtime_stages).toEqual(['execution']);
    expect(buildPromotedMemoryMarkdown(record)).toContain('role_affinity: ["implementer"]\n');
  });

  it('never titles a record with its mission id', () => {
    expect(
      derivePromotedMemoryTitle(
        'Mission MSN-WISDOM-AGENT-BOUNDARY-20260720 Completion Summary',
        'Contract boundaries and AgentExecutionPort stay in core. Transport is next.'
      )
    ).toBe('Contract boundaries and AgentExecutionPort stay in core');
    const record = buildPromotedMemoryRecord(
      hintCandidate({ title: 'MSN-REACH-FIXTURE-20261205 lessons' })
    );
    expect(record.retrieval_metadata!.title).not.toMatch(/MSN-/i);
    // The H1 keeps the approved heading; only the retrieval title is derived.
    expect(record.title).toBe('MSN-REACH-FIXTURE-20261205 lessons');
  });

  it('caps content tags', () => {
    const many = Array.from({ length: 12 }, (_, i) => `libs/core/area${i}/module-${i}.ts`).join(
      ' '
    );
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        summary: `Shared retrieval lessons for ${many} across alpha bravo charlie delta echo foxtrot.`,
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'mission',
          hint_triggers: ['cap probe'],
          tags: ['one', 'two', 'three', 'four', 'five', 'six'],
        },
      })
    );
    const tags = record.retrieval_metadata!.tags;
    expect(tags.length).toBeLessThanOrEqual(PROMOTED_MEMORY_TAG_LIMITS.total);
    expect(tags.filter((tag) => tag.startsWith('module-')).length).toBe(
      PROMOTED_MEMORY_TAG_LIMITS.paths
    );
    expect(tags).not.toContain('five');
    expect(new Set(tags).size).toBe(tags.length);
  });

  it('turns long trigger phrases into short cues and keeps the full text as content', () => {
    const body = `Verified 2026-10-26. ${'The discovery catalog must merge into every agent-facing surface. '.repeat(4)}`;
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        metadata: { knowledge_domain: 'product', hint_scope: 'mission', hint_triggers: [body] },
      })
    );
    if (record.kind !== 'knowledge_hint') throw new Error('expected knowledge_hint');
    expect(record.hint_triggers).toEqual(['Verified 2026-10-26']);
    expect(
      record.hint_triggers.every((cue) => cue.length <= PROMOTED_MEMORY_CUE_MAX_CHARS + 1)
    ).toBe(true);
    expect(record.content).toBe(body.trim());
    const markdown = buildPromotedMemoryMarkdown(record);
    const triggers = markdown.slice(
      markdown.indexOf('## Trigger Phrases'),
      markdown.indexOf('## Content')
    );
    expect(triggers).not.toContain('discovery catalog');
    expect(markdown).toContain('## Content');
  });

  it('validates against the record schema', () => {
    const validate = compileSchema(
      pathResolver.knowledge('product/schemas/generated-knowledge-hint-record.schema.json')
    );
    const record = buildPromotedMemoryRecord(hintCandidate());
    expect(validate(record), JSON.stringify(validate.errors)).toBe(true);
  });

  // Golden strings rendered by the origin/main builder (before retrieval
  // metadata existed): published records must keep re-rendering to the same
  // bytes, because publication verification compares Markdown to the JSON.
  const LEGACY_EMPTY_FIELDS = [
    'supersedes',
    'superseded_by',
    'project_id',
    'task_session_id',
    'specialist_id',
    'locale',
  ];
  function legacyFrontmatter(id: string, kind: string, createdAt: string, extra: string[] = []) {
    return [
      '---',
      `record_id: ${id}`,
      `kind: ${kind}`,
      'tier: public',
      'knowledge_domain: product',
      'owner_nhi: ""',
      `candidate_id: ${id}`,
      ...LEGACY_EMPTY_FIELDS.map((field) => `${field}: ""`),
      `created_at: ${createdAt}`,
      ...extra,
      '---',
    ];
  }

  it('renders a legacy pattern record byte-identically (golden)', () => {
    expect(buildPromotedMemoryMarkdown(legacyRecord())).toBe(
      [
        ...legacyFrontmatter('mem-LEGACY-2026_10_01', 'pattern', '2026-10-01T21:39:45.838Z'),
        '',
        '# Keep service auth readiness suffixes strategy-specific',
        '',
        'Catalog-driven auth readiness must preserve strategy-specific secret matching when credential suffixes move into shared schemas.',
        '',
        '## Applicability',
        '',
        '- mission',
        '',
        '## Reusable Steps',
        '',
        '1. Model strategy-specific credentials separately',
        '',
        '## Expected Outcome',
        '',
        'Readiness derives from schema-governed defaults (service-auth-catalog.json).',
        '',
        '## Evidence',
        '',
        '- active/missions/public/MSN-LEGACY/evidence/test-report.md',
        '',
        '## Artifacts',
        '',
      ].join('\n')
    );
  });

  it('renders a legacy hint record with a long trigger byte-identically (golden)', () => {
    const longTrigger = 'A'.repeat(200);
    const legacyHint: PromotedMemoryRecord = {
      record_id: 'mem-LEGACY-HINT',
      kind: 'knowledge_hint',
      tier: 'public',
      knowledge_domain: 'product',
      title: 'Legacy hint title',
      summary: 'Legacy hint summary that is long enough.',
      candidate_id: 'mem-LEGACY-HINT',
      evidence_refs: ['knowledge/public/x.md'],
      created_at: '2026-10-02T00:00:00.000Z',
      hint_scope: 'mission',
      hint_triggers: [longTrigger],
      recommended_refs: ['knowledge/public/x.md'],
      source_branch: 'feat/x',
      source_commit: 'abc',
    };
    expect(buildPromotedMemoryMarkdown(legacyHint)).toBe(
      [
        ...legacyFrontmatter('mem-LEGACY-HINT', 'knowledge_hint', '2026-10-02T00:00:00.000Z', [
          'source_branch: feat/x',
          'source_commit: abc',
        ]),
        '',
        '# Legacy hint title',
        '',
        'Legacy hint summary that is long enough.',
        '',
        '## Hint Scope',
        '',
        'mission',
        '',
        '## Trigger Phrases',
        '',
        `- ${longTrigger}`,
        '',
        '## Recommended References',
        '',
        '- knowledge/public/x.md',
        '',
        '## Evidence',
        '',
        '- knowledge/public/x.md',
        '',
        '## Artifacts',
        '',
      ].join('\n')
    );
  });

  it('appends long trigger text to curated content instead of dropping it', () => {
    const long = `Lesson detail: ${'the curated body does not say this part. '.repeat(4)}`.trim();
    const curated = '## Summary\nCurated body.';
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'mission',
          hint_triggers: ['short cue', long],
          hint_content: curated,
        },
      })
    );
    if (record.kind !== 'knowledge_hint') throw new Error('expected knowledge_hint');
    expect(record.content).toBe(`${curated}\n\n${long}`);
    expect(record.hint_triggers[0]).toBe('short cue');
    // Already present in the curated content: not repeated.
    const again = buildPromotedMemoryRecord(
      hintCandidate({
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'mission',
          hint_triggers: [long],
          hint_content: `${curated}\n\n${long}`,
        },
      })
    );
    if (again.kind !== 'knowledge_hint') throw new Error('expected knowledge_hint');
    expect(again.content).toBe(`${curated}\n\n${long}`);
  });

  it('never iterates a string where a list is expected', () => {
    const record = buildPromotedMemoryRecord(hintCandidate());
    const malformed = {
      ...record,
      work_loop: { teaming: { team_roles: 'implementer' } },
    } as unknown as PromotedMemoryRecord;
    const metadata = proposePromotedMemoryFrontmatter(malformed);
    expect(metadata.role_affinity).toBeUndefined();
    const noTeaming = { ...record, work_loop: {} } as unknown as PromotedMemoryRecord;
    expect(proposePromotedMemoryFrontmatter(noTeaming).role_affinity).toBeUndefined();
  });

  it.each([
    'confidential/acme/acme-merger-plan.md',
    'knowledge\\confidential\\acme\\plan.md',
    'knowledge//confidential/x.md',
    'knowledge/./confidential/x.md',
    'customer/acme/x.md',
    'personal/owner/diary.md',
    'vault/acme/x.md',
    '../knowledge/confidential/acme/x.md',
  ])('public records do not tag the non-public reference %s', (reference) => {
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        title: `Partition lesson ${reference} handling`,
        summary: `Reference ${reference} next to libs/core/knowledge/knowledge-index.ts.`,
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'mission',
          hint_triggers: ['tier allow-list'],
          tags: [reference],
        },
      })
    );
    const tags = record.retrieval_metadata!.tags;
    expect(tags).toContain('knowledge-index');
    for (const leaked of ['acme', 'merger', 'plan', 'diary', 'x', 'owner']) {
      expect(
        tags.some(
          (tag) => tag === leaked || tag.includes(`${leaked}-`) || tag.endsWith(`-${leaked}`)
        )
      ).toBe(false);
    }
  });

  it('public records keep stems from public knowledge and product-source paths', () => {
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        summary:
          'See knowledge/product/governance/work-scope-policy.json, pipelines/baseline-check.json and scripts\\check\\check_docs_impact.ts.',
        metadata: { knowledge_domain: 'product', hint_scope: 'mission', hint_triggers: ['allow'] },
      })
    );
    expect(record.retrieval_metadata!.tags).toEqual(
      expect.arrayContaining(['work-scope-policy', 'baseline-check', 'check_docs_impact'])
    );
  });

  it('never tags a public record with a higher-tier path or declared tier', () => {
    const record = buildPromotedMemoryRecord(
      hintCandidate({
        summary:
          'See knowledge/confidential/acme/secret-playbook.md and knowledge/personal/owners/x/diary.md, then knowledge/public/procedures/open-runbook.md.',
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'mission',
          hint_triggers: ['tier filter'],
          tags: ['knowledge/confidential/acme/plan.md', 'confidential', 'runbooks'],
        },
      })
    );
    const tags = record.retrieval_metadata!.tags;
    expect(tags).toContain('open-runbook');
    expect(tags).toContain('runbooks');
    expect(tags).not.toContain('secret-playbook');
    expect(tags).not.toContain('diary');
    expect(tags).not.toContain('confidential');
    expect(tags.some((tag) => tag.includes('acme'))).toBe(false);
  });

  it('refuses promotion when no retrieval tag is derivable', () => {
    const verdict = isMeaningfulPromotionCandidate(
      hintCandidate({
        title: 'MSN-ABC-1 MSN-ABC-2 2026',
        summary: 'MSN-ABC-1 is at it, so be it. 1234 5678 2026 1111 99.',
      })
    );
    expect(verdict).toEqual({
      ok: false,
      reason: 'no retrieval tags derivable — no declared, path or salient-term tag',
    });
    expect(isMeaningfulPromotionCandidate(hintCandidate()).ok).toBe(true);
    // A declared tag (or a referenced module path) is enough on its own.
    expect(
      isMeaningfulPromotionCandidate(
        hintCandidate({
          title: 'MSN-ABC-1 MSN-ABC-2 2026',
          summary: 'MSN-ABC-1 is at it, so be it. 1234 5678 2026 1111 99.',
          metadata: {
            knowledge_domain: 'product',
            hint_scope: 'mission',
            hint_triggers: ['x'],
            tags: ['read-gate'],
          },
        })
      ).ok
    ).toBe(true);
  });
});

describe('proposePromotedMemoryFrontmatter (backfill proposal)', () => {
  it('derives the same frontmatter the builder stores, from an existing record only', () => {
    const built = buildPromotedMemoryRecord(hintCandidate());
    const { retrieval_metadata: stored, ...existing } = built;
    expect(stored).toBeDefined();
    // Candidate-only inputs (declared tags, affinities) are absent here, so
    // the proposal equals the builder's derivation from the record fields.
    expect(proposePromotedMemoryFrontmatter(existing, { concepts: CONCEPTS }).tags).toEqual(
      expect.arrayContaining(['knowledge_hint', 'public', 'product', 'knowledge-index'])
    );
  });

  it('proposes title, tags and last_updated for a legacy record without mutating it', () => {
    const record = legacyRecord();
    const before = JSON.stringify(record);
    const proposal = proposePromotedMemoryFrontmatter(record, { concepts: CONCEPTS });
    expect(JSON.stringify(record)).toBe(before);
    expect(proposal).toEqual(
      proposePromotedMemoryFrontmatter(legacyRecord(), { concepts: CONCEPTS })
    );
    expect(proposal.title).toBe('Keep service auth readiness suffixes strategy-specific');
    expect(proposal.last_updated).toBe('2026-10-01');
    expect(proposal.tags).toContain('service-auth-catalog');
    expect(promotedMemoryContentTags(record, proposal).length).toBeGreaterThan(0);
    // Rendering the proposal makes the record findable by its frontmatter.
    const markdown = buildPromotedMemoryMarkdown({ ...record, retrieval_metadata: proposal });
    expect(markdown).toContain('title: "Keep service auth readiness suffixes strategy-specific"');
    expect(markdown).toContain('last_updated: 2026-10-01');
  });
});
