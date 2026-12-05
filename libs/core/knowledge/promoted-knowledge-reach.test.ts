import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Fixture records are not canonical governed documents; provenance
// eligibility is exercised by the learning-delivery suites (same stance as
// mission-context-pack-promoted-knowledge.scope.test.ts).
vi.mock('./memory-provenance.js', async (original) => ({
  ...(await original<typeof import('./memory-provenance.js')>()),
  resolveMemoryEligibility: () => ({ eligible: true }),
  createMemoryEligibilityResolver: () => () => ({ eligible: true }),
}));

import * as io from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import {
  PROMOTED_KNOWLEDGE_MIN_SCORE,
  PROMOTED_REACH_PROBE_LIMIT,
  findRelevantPromotedKnowledge,
  measurePromotedKnowledgeReach,
  promotedReachProbe,
} from './promoted-knowledge-retrieval.js';

const ROOT = pathResolver.sharedTmp(`promoted-knowledge-reach-${process.pid}`);
const WISDOM = 'knowledge/product/evolution/wisdom/generated';
const PATTERNS = 'knowledge/product/evolution/patterns/generated';

function write(relPath: string, lines: string[]): void {
  const abs = path.join(ROOT, relPath);
  io.safeMkdir(path.dirname(abs), { recursive: true });
  io.safeWriteFile(abs, lines.join('\n'));
}

function record(
  relPath: string,
  heading: string,
  options: { tags?: string[]; title?: boolean; extra?: string[] } = {}
): void {
  write(relPath, [
    '---',
    ...(options.title ? [`title: ${JSON.stringify(heading)}`] : []),
    ...(options.tags ? [`tags: ${JSON.stringify(options.tags)}`] : []),
    'kind: knowledge_hint',
    ...(options.extra ?? []),
    '---',
    '',
    `# ${heading}`,
    '',
    `${heading} is the lesson recorded here.`,
  ]);
}

beforeAll(() => {
  record(`${WISDOM}/mem-TAGGED.md`, 'Zephyr ledger rotation keeps quorum', {
    tags: ['knowledge_hint', 'public', 'product', 'zephyr'],
    title: true,
  });
  record(`${WISDOM}/mem-UNTAGGED.md`, 'Quasar cache eviction respects budgets');
  // Six records share the probe words; only PROMOTED_REACH_PROBE_LIMIT fit.
  for (let i = 1; i <= PROMOTED_REACH_PROBE_LIMIT + 1; i += 1) {
    record(`${PATTERNS}/mem-CROWD-${i}.md`, `Crowded widget pattern variant ${i}`);
  }
  // Retired: not delivered, so not measured.
  record(`${WISDOM}/mem-RETIRED.md`, 'Retired nebula lesson stays hidden', {
    extra: ['superseded_by: mem-TAGGED'],
  });
  // Not a promoted record path.
  record('knowledge/product/evolution/distill_legacy_2026_01_01.md', 'Legacy distill summary');
});
afterAll(() => io.safeRmSync(ROOT, { recursive: true, force: true }));

describe('promoted knowledge reach', () => {
  it('builds the probe from the first words of the record title cue', () => {
    expect(promotedReachProbe('Zephyr ledger rotation keeps quorum')).toBe(
      'zephyr ledger rotation'
    );
    expect(promotedReachProbe('Zephyr ledger rotation keeps quorum', 1)).toBe('zephyr');
  });

  it('counts reachable, tagged and titled live records with the delivery ranking', async () => {
    const reach = await measurePromotedKnowledgeReach({ rootDir: ROOT });
    expect(reach).toEqual({
      measured: 2 + PROMOTED_REACH_PROBE_LIMIT + 1,
      // Tagged and untagged records are both reachable by their own cue; one
      // crowded record ranks outside the delivery budget.
      reachable: 2 + PROMOTED_REACH_PROBE_LIMIT,
      tagged: 1,
      titled: 1,
    });
  });

  it('agrees with delivery: an unreachable record is one the same probe does not deliver', async () => {
    const probe = promotedReachProbe('Crowded widget pattern variant 1');
    const delivered = await findRelevantPromotedKnowledge({
      topic: probe,
      limit: PROMOTED_REACH_PROBE_LIMIT,
      minScore: PROMOTED_KNOWLEDGE_MIN_SCORE,
      rootDir: ROOT,
    });
    expect(delivered).toHaveLength(PROMOTED_REACH_PROBE_LIMIT);
    expect(delivered.every((entry) => entry.path.includes('mem-CROWD-'))).toBe(true);
  });

  it('treats a stricter score floor as unreachable', async () => {
    const reach = await measurePromotedKnowledgeReach({ rootDir: ROOT, minScore: 0.99 });
    expect(reach?.reachable).toBe(0);
    expect(reach?.measured).toBe(2 + PROMOTED_REACH_PROBE_LIMIT + 1);
  });

  it('reports counts only (no record paths) and an empty corpus as zero', async () => {
    const reach = await measurePromotedKnowledgeReach({ rootDir: ROOT });
    expect(JSON.stringify(reach)).not.toContain('knowledge/');
    const empty = pathResolver.sharedTmp(`promoted-knowledge-reach-empty-${process.pid}`);
    expect(await measurePromotedKnowledgeReach({ rootDir: empty })).toEqual({
      measured: 0,
      reachable: 0,
      tagged: 0,
      titled: 0,
    });
  });
});
