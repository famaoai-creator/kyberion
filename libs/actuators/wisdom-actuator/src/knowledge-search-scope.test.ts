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
      hydrateEmbeddings: false,
    });
    expect(index.queryKnowledgeByConcept).toHaveBeenCalledWith(
      expect.anything(),
      { kind: 'product', id: 'approval-request' },
      expect.objectContaining({ maxResults: 3 })
    );
    expect(index.queryKnowledgeHybrid).not.toHaveBeenCalled();
  });

  it('scans with the participant organization/project/mission chain', async () => {
    await handleAction({
      action: 'knowledge_search',
      params: { query: 'rollback runbook', tier: 'confidential' },
      context: {
        tenant_slug: 'tenant-a',
        security_scope: {
          tenant_slug: 'tenant-a',
          tenant_id: 'tenant-a',
          organization_id: 'org-a',
          project_id: 'PRJ-A',
          mission_id: 'MSN-A',
          read_tiers: ['public', 'confidential'],
          write_tier: 'confidential',
          purpose: 'mission-execution',
        },
      },
    } as never);

    expect(index.buildScopedIndex).toHaveBeenCalledTimes(1);
    expect(index.buildScopedIndex.mock.calls[0][0]).toMatchObject({
      tiers: ['public', 'confidential'],
      customerId: 'tenant-a',
      scopeContext: {
        tier: 'confidential',
        tenant_slug: 'tenant-a',
        organization_id: 'org-a',
        project_id: 'PRJ-A',
        mission_id: 'MSN-A',
      },
    });
  });
});
