import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import { buildCurationFromDistillation } from './mission-memory-commands.js';
import type { MemoryCandidate } from '@agent/core/knowledge/memory-promotion-queue';

// Directly exercising the distilled-curation seam: refs are recorded as
// active/missions/<tier>/<id>/... but archives move evidence under
// active/archive/missions/<tier>/<scope>/<id>/..., so both layouts must
// resolve to the same lesson. The rootDir seam mirrors the retrieval seam —
// fixtures live under the shared-tmp floor, never in real mission dirs.

const cleanupRoots: string[] = [];

afterEach(() => {
  for (const root of cleanupRoots.splice(0)) {
    safeRmSync(root, { recursive: true, force: true });
  }
});

const DISTILLATION = [
  '---',
  'title: "Cross-surface search with runnable results"',
  'category: Evolution',
  'importance: 4',
  '---',
  '',
  '# Cross-surface search with runnable results',
  '',
  '## Summary',
  'One discovery query spans ops, commands, and pipelines with run strings.',
  '',
  '## Key Learnings',
  '- Keep section keys always present.',
  '',
].join('\n');

function fixtureRoot(): string {
  const root = pathResolver.sharedTmp('curation-' + randomUUID());
  cleanupRoots.push(root);
  return root;
}

function candidateFor(evidenceRefs: string[]): MemoryCandidate {
  return {
    candidate_id: 'mem-CURATION-' + randomUUID().slice(0, 8),
    evidence_refs: evidenceRefs,
  } as MemoryCandidate;
}

describe('buildCurationFromDistillation', () => {
  it('derives title, summary, and content from a live-path distillation.md', () => {
    const root = fixtureRoot();
    const evidenceDir = path.join(root, 'active/missions/public/MSN-CURATION-LIVE/evidence');
    safeMkdir(evidenceDir, { recursive: true });
    safeWriteFile(path.join(evidenceDir, 'distillation.md'), DISTILLATION);

    const curation = buildCurationFromDistillation(
      candidateFor([
        'active/missions/public/MSN-CURATION-LIVE/evidence/distillation.md',
        'active/missions/public/MSN-CURATION-LIVE/evidence/test-report.md',
      ]),
      { rootDir: root }
    );
    expect(curation?.title).toBe('Cross-surface search with runnable results');
    expect(curation?.summary).toContain('ops, commands, and pipelines');
    expect(curation?.content).toContain('## Key Learnings');
    expect(curation?.evidence_refs).toEqual([
      'active/missions/public/MSN-CURATION-LIVE/evidence/distillation.md',
      'active/missions/public/MSN-CURATION-LIVE/evidence/test-report.md',
    ]);
  });

  it('resolves the distillation through the archive layout when the mission moved', () => {
    const root = fixtureRoot();
    const archiveEvidence = path.join(
      root,
      'active/archive/missions/public/shared/MSN-CURATION-ARC/evidence'
    );
    safeMkdir(archiveEvidence, { recursive: true });
    safeWriteFile(path.join(archiveEvidence, 'distillation.md'), DISTILLATION);

    const curation = buildCurationFromDistillation(
      candidateFor(['active/missions/public/MSN-CURATION-ARC/evidence/distillation.md']),
      { rootDir: root }
    );
    expect(curation?.title).toBe('Cross-surface search with runnable results');
  });

  it('returns undefined when no distillation ref or no readable file exists', () => {
    const root = fixtureRoot();
    expect(
      buildCurationFromDistillation(
        candidateFor(['active/missions/public/MSN-CURATION-NONE/evidence/test-report.md']),
        { rootDir: root }
      )
    ).toBeUndefined();
    expect(
      buildCurationFromDistillation(
        candidateFor(['active/missions/public/MSN-CURATION-GONE/evidence/distillation.md']),
        { rootDir: root }
      )
    ).toBeUndefined();
  });
});
