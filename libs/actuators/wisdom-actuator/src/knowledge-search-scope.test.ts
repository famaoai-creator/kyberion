import { afterEach, describe, expect, it, vi } from 'vitest';

const index = vi.hoisted(() => ({
  buildScopedIndex: vi.fn(async () => ({ hints: [] })),
  queryKnowledgeHybrid: vi.fn(async () => []),
  queryKnowledgeByConcept: vi.fn(() => []),
}));
vi.mock('@agent/core/knowledge-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/knowledge-index')>()),
  buildScopedIndex: index.buildScopedIndex,
  queryKnowledgeHybrid: index.queryKnowledgeHybrid,
  queryKnowledgeByConcept: index.queryKnowledgeByConcept,
}));

const extractCandidate = vi.hoisted(() =>
  vi.fn(async () => ({ status: 'candidate', revision: 'a'.repeat(64) }))
);
vi.mock('./reasoning/reasoning-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reasoning/reasoning-ops.js')>()),
  runIngestedOntologyCandidateExtraction: extractCandidate,
}));

import { handleAction } from './index.js';

afterEach(() => {
  index.buildScopedIndex.mockClear();
  index.queryKnowledgeHybrid.mockClear();
  index.queryKnowledgeByConcept.mockClear();
});

describe('knowledge_search containment scope', () => {
  it('uses the existing knowledge search operation for direct product concept lookup', async () => {
    await handleAction({
      action: 'knowledge_search',
      params: { about: 'approval-request', limit: 3 },
      context: {},
    } as never);
    expect(index.buildScopedIndex).toHaveBeenCalledWith({ tiers: ['public'] }, undefined, {
      linkedCardsOnly: true,
    });
    expect(index.queryKnowledgeByConcept).toHaveBeenCalledWith(
      expect.anything(),
      { kind: 'product', id: 'approval-request' },
      expect.objectContaining({ maxResults: 3 })
    );
    expect(index.queryKnowledgeHybrid).not.toHaveBeenCalled();
  });

  const securityScope = {
    tenant_slug: 'tenant-a',
    organization_id: 'org-a',
    project_id: 'PRJ-A',
    mission_id: 'MSN-A',
    task_id: 'TASK-A',
    session_id: 'SESSION-A',
    read_tiers: ['public', 'confidential', 'personal'],
    write_tier: 'confidential',
    purpose: 'mission-execution',
  };

  it('applies an explicit public tier before scanning', async () => {
    await handleAction({
      action: 'knowledge_search',
      params: { about: 'approval-request', tier: 'public' },
      context: { security_scope: securityScope },
    } as never);
    expect(index.buildScopedIndex).toHaveBeenCalledWith({ tiers: ['public'] }, undefined, {
      linkedCardsOnly: true,
    });
  });

  it('does not scan a requested tier outside the caller read scope', async () => {
    await expect(
      handleAction({
        action: 'knowledge_search',
        params: { about: 'approval-request', tier: 'confidential' },
        context: {
          security_scope: { ...securityScope, read_tiers: ['public'], write_tier: 'public' },
        },
      } as never)
    ).rejects.toThrow(/SCOPE_(DENIED|VIOLATION)/u);
    expect(index.buildScopedIndex).not.toHaveBeenCalled();
  });

  it('gives an actionable error for an explicit personal concept lookup', async () => {
    await expect(
      handleAction({
        action: 'knowledge_search',
        params: { about: 'approval-request', tier: 'personal' },
        context: { security_scope: securityScope },
      } as never)
    ).rejects.toThrow('Use params.query for personal knowledge');
    expect(index.buildScopedIndex).not.toHaveBeenCalled();
  });

  it('rejects ambiguous search input without scanning', async () => {
    await expect(
      handleAction({
        action: 'knowledge_search',
        params: { about: 'approval-request', query: 'workflow' },
        context: {},
      } as never)
    ).rejects.toThrow('accepts either params.query or params.about');
    expect(index.buildScopedIndex).not.toHaveBeenCalled();
  });

  it('scans with the participant organization/project/mission chain', async () => {
    await handleAction({
      action: 'knowledge_search',
      params: { query: 'rollback runbook', tier: 'confidential' },
      context: {
        tenant_slug: 'tenant-a',
        security_scope: securityScope,
      },
    } as never);

    expect(index.buildScopedIndex).toHaveBeenCalledTimes(1);
    expect(index.buildScopedIndex.mock.calls[0][0]).toMatchObject({
      tiers: ['confidential'],
      customerId: 'tenant-a',
      scopeContext: {
        tier: 'confidential',
        tenant_slug: 'tenant-a',
        organization_id: 'org-a',
        project_id: 'PRJ-A',
        mission_id: 'MSN-A',
        task_id: 'TASK-A',
        session_id: 'SESSION-A',
      },
    });
  });
});

it('dispatches the ingest asset reference through the Wisdom pipeline operation', async () => {
  const asset = { asset_id: 'ing-' + 'b'.repeat(16), version: 2 };
  const result = await handleAction({
    action: 'pipeline',
    steps: [
      {
        type: 'apply',
        op: 'ontology_candidate_extract',
        params: { asset_id: '{{commit.asset.asset_id}}', version: '{{commit.asset.version}}' },
      },
    ],
    context: { commit: { asset } },
  });
  expect(result.status).toBe('succeeded');
  expect(extractCandidate).toHaveBeenCalledWith({
    assetId: asset.asset_id,
    version: asset.version,
  });
  expect(result.context.ontology_candidate).toMatchObject({ status: 'candidate' });
});
