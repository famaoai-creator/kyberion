import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createDistillCandidateRecord } from './distill-candidate-registry.js';
import {
  buildPromotedMemoryRecord,
  savePromotedMemoryRecord,
  isMeaningfulPromotionCandidate,
  NotMeaningfulPromotionCandidateError,
} from './promoted-memory.js';
import {
  resolvePromotedReportAudience,
  resolvePromotedReportOutputFormat,
  resolvePromotedReportTemplateSections,
} from './promoted-report-template-policy.js';
import { buildPromotedMemoryMarkdown } from './promoted-memory-builder.js';
import { safeReadFile } from '../secure-io.js';
import { withExecutionContext } from '../authority.js';
import { pathResolver } from '../path-resolver.js';
import { buildOrganizationWorkLoopSummary } from '../workforce/work-design.js';
import { safeWriteFile } from '../secure-io.js';

// Files written during a single test run; cleaned up in afterEach so the
// committed knowledge/public/common/.../generated/ directory does not
// accumulate fixture-shaped records on every CI run.
const writtenPaths: string[] = [];
const archivedPaths: string[] = [];
function rememberWrite(absMdPath: string): void {
  writtenPaths.push(absMdPath);
  writtenPaths.push(absMdPath.replace(/\.md$/, '.json'));
}

function rememberArchive(absPath: string): void {
  archivedPaths.push(absPath);
}

describe('promoted-memory', () => {
  const hintsPath = pathResolver.knowledge('product/governance/HINTS.md');
  let originalHintsRaw: string | null = null;

  const scratchHintsDir = pathResolver.shared('tmp/tests/promoted-memory-hints');
  const scratchHintsPath = `${scratchHintsDir}/HINTS.md`;

  beforeAll(() => {
    if (fs.existsSync(hintsPath)) {
      originalHintsRaw = safeReadFile(hintsPath, { encoding: 'utf8' }) as string;
    }
    // Isolate rotation to a scratch copy so parallel suites never observe a
    // mid-test dirty knowledge tree (see mission-distill.test.ts).
    fs.mkdirSync(scratchHintsDir, { recursive: true });
    fs.writeFileSync(scratchHintsPath, originalHintsRaw ?? '');
    process.env.KYBERION_HINTS_PATH = scratchHintsPath;
    process.env.KYBERION_HINTS_ARCHIVE_DIR = `${scratchHintsDir}/archive`;
    // D8: HINTS.md is a view generated from the hint store; isolate it too.
    process.env.KYBERION_HINT_STORE_ROOT = path.relative(
      pathResolver.rootDir(),
      `${scratchHintsDir}/store`
    );
  });

  afterEach(() => {
    for (const p of writtenPaths) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch (_) {
        /* best-effort */
      }
    }
    writtenPaths.length = 0;
    for (const p of archivedPaths) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch (_) {
        /* best-effort */
      }
    }
    archivedPaths.length = 0;
  });

  afterAll(() => {
    delete process.env.KYBERION_HINTS_PATH;
    delete process.env.KYBERION_HINTS_ARCHIVE_DIR;
    delete process.env.KYBERION_HINT_STORE_ROOT;
    fs.rmSync(scratchHintsDir, { recursive: true, force: true });
    if (originalHintsRaw !== null) {
      if (!fs.existsSync(hintsPath)) {
        withExecutionContext('ecosystem_architect', () => {
          safeWriteFile(hintsPath, originalHintsRaw);
        });
      }
      return;
    }
    if (fs.existsSync(hintsPath)) {
      withExecutionContext('ecosystem_architect', () => {
        fs.unlinkSync(hintsPath);
      });
    }
  });

  it('builds a tier-aware promoted memory record', () => {
    const workLoop = buildOrganizationWorkLoopSummary({
      intentId: 'inspect-service',
      taskType: 'service_operation',
      shape: 'mission',
      tier: 'confidential',
      outcomeIds: ['service_summary'],
      requiresApproval: true,
    });
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'confidential',
      title: 'Reusable SOP candidate',
      summary: 'Operational handling should be reusable.',
      status: 'promoted',
      target_kind: 'sop_candidate',
      work_loop: workLoop,
    });
    const record = buildPromotedMemoryRecord(candidate);
    expect(record.kind).toBe('sop_candidate');
    expect(record.tier).toBe('confidential');
    if (record.kind !== 'sop_candidate') throw new Error('expected sop_candidate');
    expect(record.procedure_steps.length).toBeGreaterThan(0);
    expect(record.safety_notes.length).toBeGreaterThan(0);
    // Explicit shape hint wins — inferExecutionShape honors it verbatim
    // (work-design.ts commit 80f40d53 made caller intent authoritative).
    expect(record.work_loop?.resolution.execution_shape).toBe('mission');
  });

  it('builds kind-specific records from metadata', () => {
    const hintCandidate = createDistillCandidateRecord({
      source_type: 'artifact',
      tier: 'public',
      title: 'Browser hint',
      summary: 'Use the browser operator for repeatable site navigation.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      specialist_id: 'browser-operator',
      metadata: {
        hint_scope: 'browser navigation',
        hint_triggers: ['open site', 'go to page'],
        recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
      },
    });
    const record = buildPromotedMemoryRecord(hintCandidate);
    expect(record.kind).toBe('knowledge_hint');
    if (record.kind !== 'knowledge_hint') throw new Error('expected knowledge_hint');
    expect(record.hint_scope).toBe('browser navigation');
    expect(record.hint_triggers).toContain('open site');
    expect(record.recommended_refs[0]).toContain('navigate-web.md');
  });

  it('carries curated hint content in a dedicated field and renders it without embedded frontmatter', () => {
    const curated = [
      '---',
      'title: "Consolidating shared utilities"',
      'tags: ["development", "shared-utilities"]',
      '---',
      '',
      '# Consolidating shared utilities',
      '',
      '## Summary',
      'Migrate call sites by byte compatibility.',
      '',
      '## Key Learnings',
      '- Classify serialization call sites first.',
    ].join('\n');
    const candidate = createDistillCandidateRecord({
      source_type: 'mission',
      tier: 'public',
      title: 'Consolidating shared utilities',
      summary: 'Migrate call sites by byte compatibility.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      metadata: {
        hint_scope: 'mission',
        hint_triggers: ['Consolidating shared utilities', 'development', 'shared-utilities'],
        hint_content: curated,
      },
    });
    const record = buildPromotedMemoryRecord(candidate);
    if (record.kind !== 'knowledge_hint') throw new Error('expected knowledge_hint');
    expect(record.content).toBe(curated);
    expect(record.hint_triggers).toEqual([
      'Consolidating shared utilities',
      'development',
      'shared-utilities',
    ]);
    const markdown = buildPromotedMemoryMarkdown(record);
    expect(markdown).toContain('## Trigger Phrases\n\n- Consolidating shared utilities');
    const content = markdown.slice(
      markdown.indexOf('## Content'),
      markdown.indexOf('## Recommended References')
    );
    expect(content).not.toContain('---');
    expect(content).not.toContain('\n# ');
    expect(content).toContain('### Summary');
    expect(content).toContain('### Key Learnings');
    expect(content).toContain('- Classify serialization call sites first.');
  });

  it('uses the promoted report template policy defaults when metadata is absent', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      title: 'Report template',
      summary: 'Reusable report layout candidate.',
      status: 'promoted',
      target_kind: 'report_template',
    });
    const record = buildPromotedMemoryRecord(candidate);
    expect(record.kind).toBe('report_template');
    if (record.kind !== 'report_template') throw new Error('expected report_template');
    expect(record.template_sections).toEqual(resolvePromotedReportTemplateSections());
    expect(record.audience).toBe(resolvePromotedReportAudience());
    expect(record.output_format).toBe(resolvePromotedReportOutputFormat());
  });

  it('writes structured json and markdown outputs with kind-specific sections', () => {
    // Use a non-TEST track so the value threshold accepts the candidate.
    // The afterEach hook cleans up the .json + .md so the committed
    // generated/ directory stays clean.
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-PROMOTE-WRITE',
      track_name: 'Promote-write demo',
      title: 'Customer-facing presentation pattern',
      summary: 'Recurring deck-style update for the weekly stakeholder review.',
      status: 'promoted',
      target_kind: 'pattern',
      artifact_ids: ['ART-1'],
      evidence_refs: ['artifact:ART-1'],
      metadata: {
        applicability: ['presentation delivery', 'document specialist'],
        reusable_steps: ['Review the prior deck', 'Adapt the structure', 'Validate the output'],
        expected_outcome: 'A reusable presentation artifact.',
      },
    });
    const saved = savePromotedMemoryRecord(candidate, { executionRole: 'chronos_gateway' });
    rememberWrite(pathResolver.resolve(saved.logicalPath));
    expect(saved.logicalPath).toContain('knowledge/public/common/patterns/generated/');
    expect(saved.record.record_id).toBe(candidate.candidate_id);
    expect(saved.record.kind).toBe('pattern');
    expect(saved.record.track_id).toBe('TRK-DEMO-PROMOTE-WRITE');
    if (saved.record.kind !== 'pattern') throw new Error('expected pattern');
    expect(saved.record.applicability).toContain('presentation delivery');
    const markdownPath = pathResolver.resolve(saved.logicalPath);
    const markdown = safeReadFile(markdownPath, { encoding: 'utf8' }) as string;
    expect(markdown).toContain('## Applicability');
    expect(markdown).toContain('## Reusable Steps');
    expect(markdown).toContain('A reusable presentation artifact.');
  });

  it('records supersede relationships in frontmatter and backfills the prior record', () => {
    const previousCandidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-SUPERSEDE-OLD',
      title: 'Legacy presentation pattern',
      summary: 'Earlier pattern that should be superseded by the revised version.',
      status: 'promoted',
      target_kind: 'pattern',
      evidence_refs: ['artifact:ART-OLD'],
      metadata: {
        applicability: ['presentation delivery'],
        reusable_steps: ['Review the prior deck'],
        expected_outcome: 'A reusable legacy presentation artifact.',
      },
    });
    const previous = savePromotedMemoryRecord(previousCandidate, {
      executionRole: 'chronos_gateway',
    });
    rememberWrite(pathResolver.resolve(previous.logicalPath));

    const nextCandidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-SUPERSEDE-NEW',
      title: 'Revised presentation pattern',
      summary: 'Updated pattern that supersedes the older guidance.',
      status: 'promoted',
      target_kind: 'pattern',
      evidence_refs: ['artifact:ART-NEW'],
      metadata: {
        applicability: ['presentation delivery'],
        reusable_steps: ['Review the latest deck'],
        expected_outcome: 'A reusable revised presentation artifact.',
        supersedes: previous.logicalPath,
      },
    });
    const next = savePromotedMemoryRecord(nextCandidate, { executionRole: 'chronos_gateway' });
    rememberWrite(pathResolver.resolve(next.logicalPath));

    const nextMarkdown = safeReadFile(pathResolver.resolve(next.logicalPath), {
      encoding: 'utf8',
    }) as string;
    const previousMarkdown = safeReadFile(pathResolver.resolve(previous.logicalPath), {
      encoding: 'utf8',
    }) as string;
    expect(nextMarkdown).toContain(`supersedes: ${previous.logicalPath}`);
    expect(previousMarkdown).toContain(`superseded_by: ${nextCandidate.candidate_id}`);
  });

  it('stores personal-domain promoted records under an owner-specific namespace', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'mission',
      tier: 'personal',
      title: 'Private browser workflow note',
      summary: 'A personal reusable browser workflow for a recurring private task.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['artifact:ART-PERSONAL-1'],
      scope: { tier: 'personal', owner_nhi: 'nhi:alice' },
      metadata: {
        knowledge_domain: 'personal',
        personal_owner_nhi: 'nhi:alice',
        hint_scope: 'private browser work',
        hint_triggers: ['repeat task'],
      },
    });
    const saved = savePromotedMemoryRecord(candidate, { executionRole: 'mission_controller' });
    rememberWrite(pathResolver.resolve(saved.logicalPath));
    expect(saved.logicalPath).toMatch(/^knowledge\/personal\/owners\/\w+\/wisdom\/generated\//);
    expect(saved.record).toMatchObject({ knowledge_domain: 'personal', owner_nhi: 'nhi:alice' });
  });

  it('rejects direct personal-domain saves without an owner identity', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'mission',
      tier: 'personal',
      title: 'Private browser workflow note',
      summary: 'A personal reusable browser workflow for a recurring private task.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['artifact:ART-PERSONAL-2'],
      metadata: {
        knowledge_domain: 'personal',
        hint_scope: 'private browser work',
        hint_triggers: ['repeat task'],
      },
    });
    expect(() => savePromotedMemoryRecord(candidate)).toThrow(/explicit owner_nhi/);
  });

  describe('KL-05 provenance and target root', () => {
    const productCandidate = (overrides: Record<string, unknown> = {}) =>
      createDistillCandidateRecord({
        source_type: 'mission',
        tier: 'public',
        title: 'Knowledge-in-PR promotion pattern',
        summary: 'Promote curated product knowledge inside the PR that carries the change.',
        status: 'promoted',
        target_kind: 'knowledge_hint',
        evidence_refs: ['active/missions/public/MSN-KL-05/evidence/notes.md'],
        metadata: {
          knowledge_domain: 'product',
          hint_scope: 'knowledge promotion',
          hint_triggers: ['promote into a PR'],
          ...overrides,
        },
      });
    // Fake git: every checkout is a worktree of the same repository; the
    // target lives on a PR branch.
    const fakeGit = (args: string[], cwd: string) => {
      const key = args.join(' ');
      if (key === 'rev-parse --show-toplevel') return { status: 0, stdout: `${cwd}\n`, stderr: '' };
      if (key === 'rev-parse --show-prefix') return { status: 0, stdout: '\n', stderr: '' };
      if (key.endsWith('--git-common-dir'))
        return { status: 0, stdout: '/repos/kyberion/.git\n', stderr: '' };
      if (key === 'rev-parse --abbrev-ref HEAD')
        return { status: 0, stdout: 'agent/kl-pr\n', stderr: '' };
      if (key === 'rev-parse HEAD') return { status: 0, stdout: 'abc123def456\n', stderr: '' };
      return { status: 1, stdout: '', stderr: `unexpected git ${key}` };
    };

    it('stamps source_branch/source_commit into the JSON and markdown frontmatter', () => {
      const saved = savePromotedMemoryRecord(productCandidate(), { gitRunner: fakeGit });
      const mdPath = pathResolver.resolve(saved.logicalPath);
      rememberWrite(mdPath);
      expect(saved.logicalPath).toMatch(/^knowledge\/product\/evolution\/wisdom\/generated\//);
      expect(saved.record).toMatchObject({
        source_branch: 'agent/kl-pr',
        source_commit: 'abc123def456',
      });
      const json = JSON.parse(
        safeReadFile(mdPath.replace(/\.md$/, '.json'), { encoding: 'utf8' }) as string
      );
      expect(json).toMatchObject({ source_branch: 'agent/kl-pr', source_commit: 'abc123def456' });
      const markdown = safeReadFile(mdPath, { encoding: 'utf8' }) as string;
      expect(markdown).toContain('source_branch: agent/kl-pr\n');
      expect(markdown).toContain('source_commit: abc123def456\n');
      expect(markdown).toContain('owner_nhi: ""\n');
      expect(markdown).not.toMatch(/[ \t]+$/mu);
    });

    it('omits provenance when git is unavailable', () => {
      const saved = savePromotedMemoryRecord(productCandidate(), {
        gitRunner: () => ({ status: 128, stdout: '', stderr: 'fatal' }),
      });
      const mdPath = pathResolver.resolve(saved.logicalPath);
      rememberWrite(mdPath);
      expect(saved.record.source_branch).toBeUndefined();
      expect(saved.record.source_commit).toBeUndefined();
      expect(safeReadFile(mdPath, { encoding: 'utf8' }) as string).not.toContain('source_');
    });

    it('hands the record files to the worktree writer with a repo-relative promoted_ref', () => {
      const targetRoot = '/repos/kyberion-pr';
      const writes: Array<{ root: string; files: Array<{ path: string; content: string }> }> = [];
      const saved = savePromotedMemoryRecord(productCandidate(), {
        targetRoot,
        approvalChannel: 'pr_review',
        gitRunner: fakeGit,
        worktreeWriter: (input) => {
          writes.push(input);
        },
      });
      expect(saved.targetRoot).toBe(targetRoot);
      expect(saved.logicalPath).toMatch(
        /^knowledge\/product\/evolution\/wisdom\/generated\/.+\.md$/
      );
      expect(writes).toHaveLength(1);
      expect(writes[0].root).toBe(targetRoot);
      expect(writes[0].files.map((file) => file.path)).toEqual([
        saved.logicalPath.replace(/\.md$/, '.json'),
        saved.logicalPath,
      ]);
      expect(JSON.parse(writes[0].files[0].content)).toMatchObject({
        source_branch: 'agent/kl-pr',
      });
      expect(writes[0].files[1].content).toContain('source_commit: abc123def456');
      // Nothing is written into the current checkout.
      expect(fs.existsSync(pathResolver.resolve(saved.logicalPath))).toBe(false);
    });

    it('rejects a target root from another repository and non-product knowledge', () => {
      const foreignGit = (args: string[], cwd: string) =>
        args.join(' ').endsWith('--git-common-dir') && cwd === '/repos/other'
          ? { status: 0, stdout: '/repos/other/.git\n', stderr: '' }
          : fakeGit(args, cwd);
      expect(() =>
        savePromotedMemoryRecord(productCandidate(), {
          targetRoot: '/repos/other',
          approvalChannel: 'pr_review',
          gitRunner: foreignGit,
          worktreeWriter: () => undefined,
        })
      ).toThrow(/different repository/);
      const organization = createDistillCandidateRecord({
        source_type: 'task_session',
        tier: 'public',
        title: 'Organization delivery pattern',
        summary: 'Organization-owned knowledge never travels through a product PR.',
        status: 'promoted',
        target_kind: 'knowledge_hint',
        evidence_refs: ['artifact:ART-KL-ORG'],
        metadata: { hint_scope: 'delivery', hint_triggers: ['org'] },
      });
      expect(() =>
        savePromotedMemoryRecord(organization, {
          targetRoot: '/repos/kyberion-pr',
          gitRunner: fakeGit,
          worktreeWriter: () => undefined,
        })
      ).toThrow(/only supports product-domain knowledge/);
    });

    it('rejects a sibling-worktree target for steward-channel (or unset) candidates', () => {
      const writes: unknown[] = [];
      for (const approvalChannel of ['steward', undefined] as const) {
        expect(() =>
          savePromotedMemoryRecord(productCandidate(), {
            targetRoot: '/repos/kyberion-pr',
            ...(approvalChannel ? { approvalChannel } : {}),
            gitRunner: fakeGit,
            worktreeWriter: (input) => {
              writes.push(input);
            },
          })
        ).toThrow(/requires approval_channel=pr_review — .* is steward/);
      }
      expect(writes).toHaveLength(0);
    });
  });

  it('appends promoted knowledge hints into governance HINTS.md', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-HINTS',
      track_name: 'Hints demo',
      title: 'Browser hint for repeatable navigation',
      summary: 'Use the browser bridge when a workflow depends on deterministic site navigation.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['active/shared/tmp/hints-source.md'],
      metadata: {
        hint_scope: 'browser navigation',
        hint_triggers: ['repeatable web workflow'],
        recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
      },
    });

    const saved = savePromotedMemoryRecord(candidate, { executionRole: 'mission_controller' });
    rememberWrite(pathResolver.resolve(saved.logicalPath));

    const hints = safeReadFile(scratchHintsPath, { encoding: 'utf8' }) as string;
    expect(hints).toContain(
      'Use the browser bridge when a workflow depends on deterministic site navigation.'
    );
    expect(hints).toContain('source_ref:');
    expect(hints).toContain('active/shared/tmp/hints-source.md');
  });

  it('rejects a governance HINTS path replaced by a directory', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-HINTS-DIRECTORY',
      title: 'Directory replacement boundary',
      summary: 'A replaced governance hints path must fail closed.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['active/shared/tmp/hints-source.md'],
      metadata: {
        hint_scope: 'boundary review',
        hint_triggers: ['directory replacement'],
        recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
      },
    });
    rememberWrite(
      pathResolver.resolve(`knowledge/public/common/wisdom/generated/${candidate.candidate_id}.md`)
    );

    fs.rmSync(scratchHintsPath, { force: true });
    fs.mkdirSync(scratchHintsPath, { recursive: true });
    try {
      expect(() => savePromotedMemoryRecord(candidate)).toThrow(
        '[PROMOTED_MEMORY_RESOURCE] hints must be a regular file'
      );
    } finally {
      fs.rmSync(scratchHintsPath, { recursive: true, force: true });
      fs.writeFileSync(scratchHintsPath, originalHintsRaw ?? '');
    }
  });

  it('falls back from external hints overrides without writing outside the repository', () => {
    const previousHints = safeReadFile(hintsPath, { encoding: 'utf8' }) as string;
    const previousHintsPath = process.env.KYBERION_HINTS_PATH;
    const previousArchivePath = process.env.KYBERION_HINTS_ARCHIVE_DIR;
    process.env.KYBERION_HINTS_PATH = '/tmp/external-promoted-memory-hints.md';
    process.env.KYBERION_HINTS_ARCHIVE_DIR = '/tmp/external-promoted-memory-archive';
    try {
      const candidate = createDistillCandidateRecord({
        source_type: 'task_session',
        tier: 'public',
        title: 'External override boundary',
        summary: 'The governed fallback remains inside the repository.',
        status: 'promoted',
        target_kind: 'knowledge_hint',
        evidence_refs: ['active/shared/tmp/hints-source.md'],
        metadata: {
          hint_scope: 'boundary review',
          hint_triggers: ['external override'],
          recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
        },
      });

      const saved = savePromotedMemoryRecord(candidate, { executionRole: 'mission_controller' });
      rememberWrite(pathResolver.resolve(saved.logicalPath));
      expect(safeReadFile(hintsPath, { encoding: 'utf8' })).toContain(
        'The governed fallback remains inside the repository.'
      );
    } finally {
      try {
        withExecutionContext('ecosystem_architect', () => safeWriteFile(hintsPath, previousHints));
      } finally {
        if (previousHintsPath === undefined) delete process.env.KYBERION_HINTS_PATH;
        else process.env.KYBERION_HINTS_PATH = previousHintsPath;
        if (previousArchivePath === undefined) delete process.env.KYBERION_HINTS_ARCHIVE_DIR;
        else process.env.KYBERION_HINTS_ARCHIVE_DIR = previousArchivePath;
      }
    }
  });

  it('rotates older hint sections into archive when the live file exceeds the cap', () => {
    const makeSection = (index: number) =>
      [
        `## LIVE-${String(index + 1).padStart(2, '0')} (2026-07-03)`,
        '',
        `Live hint ${index + 1}`,
        '',
        `source_ref: source-${index + 1}`,
        `evidence_refs:`,
        `- evidence-${index + 1}`,
        '',
      ].join('\n');

    const fixture = [
      '# Operational Hints',
      '',
      '> **Generated by** `pipelines/fragments/memory-distillation.json` (via `volatile-gc` → `memory-promotion-queue`).',
      '> Do not edit manually — content is overwritten by the distillation pipeline.',
      '> **Purpose**: Condensed operational learnings from recent missions and volatile working-memory faces,',
      '> surfaced here so Recovery and Alignment phases can read relevant hints without full knowledge search.',
      '',
      '<!-- Distillation pipeline will append structured hint blocks below this line -->',
      '',
      Array.from({ length: 50 }, (_, index) => makeSection(index)).join('\n'),
      '',
    ].join('\n');

    // First generation from an existing view: no store partition yet, so the
    // view's sections seed it (D8 one-time import).
    fs.rmSync(`${scratchHintsDir}/store`, { recursive: true, force: true });
    withExecutionContext('ecosystem_architect', () => {
      safeWriteFile(scratchHintsPath, fixture);
    });

    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-HINTS-ARCHIVE',
      track_name: 'Hints archive demo',
      title: 'Browser hint for archived rotation',
      summary: 'Use the browser bridge when a workflow depends on deterministic site navigation.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['active/shared/tmp/hints-source.md'],
      metadata: {
        hint_scope: 'browser navigation',
        hint_triggers: ['repeatable web workflow'],
        recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
      },
    });

    const saved = savePromotedMemoryRecord(candidate, { executionRole: 'mission_controller' });
    rememberWrite(pathResolver.resolve(saved.logicalPath));

    const archivePath = pathResolver.resolve(
      `${scratchHintsDir}/archive/${saved.record.created_at.replace(/[:.]/gu, '-')}-${saved.record.record_id}.md`
    );
    rememberArchive(archivePath);

    const hints = safeReadFile(scratchHintsPath, { encoding: 'utf8' }) as string;
    const liveSections = hints.match(/^## /gm) || [];
    expect(liveSections).toHaveLength(50);
    expect(hints).toContain('## LIVE-02 (2026-07-03)');
    expect(hints).not.toContain('## LIVE-01 (2026-07-03)');

    const archived = safeReadFile(archivePath, { encoding: 'utf8' }) as string;
    expect(archived).toContain('# Archived Operational Hints');
    expect(archived).toContain('archived_sections: 1');
    expect(archived).toContain('## LIVE-01 (2026-07-03)');
  });

  it('D8: keeps personal hints out of the product HINTS.md view and the public store', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'personal',
      track_id: 'TRK-DEMO-HINTS-PERSONAL',
      track_name: 'Personal hint demo',
      title: 'Personal hint that must stay personal',
      summary: 'A personal operating preference that must never reach product hints.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['active/shared/tmp/hints-source.md'],
      metadata: {
        hint_scope: 'personal preference',
        hint_triggers: ['personal workflow'],
        recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
      },
    });
    const saved = savePromotedMemoryRecord(candidate, { executionRole: 'mission_controller' });
    rememberWrite(pathResolver.resolve(saved.logicalPath));
    const hints = fs.existsSync(scratchHintsPath)
      ? (safeReadFile(scratchHintsPath, { encoding: 'utf8' }) as string)
      : '';
    expect(hints).not.toContain('must never reach product hints');
    const store = `${scratchHintsDir}/store/public/shared/promoted.json`;
    const stored = fs.existsSync(store) ? fs.readFileSync(store, 'utf8') : '';
    expect(stored).not.toContain('must never reach product hints');
  });

  it('D8: writes a public promoted hint to the public store partition the view is built from', () => {
    const candidate = createDistillCandidateRecord({
      source_type: 'task_session',
      tier: 'public',
      track_id: 'TRK-DEMO-HINTS-STORE',
      track_name: 'Hint store demo',
      title: 'Hint store generates the view',
      summary: 'Promoted hints are stored first and the HINTS.md view is generated from the store.',
      status: 'promoted',
      target_kind: 'knowledge_hint',
      evidence_refs: ['active/shared/tmp/hints-source.md'],
      metadata: {
        hint_scope: 'hint store',
        hint_triggers: ['generated view'],
        recommended_refs: ['knowledge/public/procedures/browser/navigate-web.md'],
      },
    });
    const saved = savePromotedMemoryRecord(candidate, { executionRole: 'mission_controller' });
    rememberWrite(pathResolver.resolve(saved.logicalPath));
    const store = JSON.parse(
      fs.readFileSync(`${scratchHintsDir}/store/public/shared/promoted.json`, 'utf8')
    ) as Array<{ topic: string; evidence_refs?: string[] }>;
    expect(store.find((hint) => hint.topic === saved.record.record_id)).toMatchObject({
      evidence_refs: ['active/shared/tmp/hints-source.md'],
    });
    expect(safeReadFile(scratchHintsPath, { encoding: 'utf8' })).toContain(
      `## ${saved.record.record_id} (`
    );
  });

  describe('value threshold (isMeaningfulPromotionCandidate)', () => {
    function withFixture(
      overrides: Partial<Parameters<typeof createDistillCandidateRecord>[0]> = {}
    ) {
      return createDistillCandidateRecord({
        source_type: 'task_session',
        tier: 'public',
        title: 'Customer-facing presentation pattern',
        summary: 'Recurring deck-style update for the weekly stakeholder review.',
        status: 'proposed',
        target_kind: 'pattern',
        metadata: { applicability: ['delivery'] },
        ...overrides,
      });
    }

    it('rejects test tracks', () => {
      const c = withFixture({ track_id: 'TRK-TEST-REL1' });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
      expect(() => savePromotedMemoryRecord(c)).toThrow(NotMeaningfulPromotionCandidateError);
    });

    it('rejects generic fallback titles', () => {
      const c = withFixture({ title: 'Reusable pattern' });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });

    it('rejects too-short titles', () => {
      const c = withFixture({ title: 'Hi' });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });

    it('rejects too-short summaries', () => {
      const c = withFixture({ summary: 'short.' });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });

    it('rejects pattern with no applicability/steps/outcome metadata', () => {
      const c = withFixture({ metadata: {} });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });

    it('accepts a meaningful pattern candidate', () => {
      const c = withFixture();
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(true);
    });

    it('rejects sop_candidate with no procedure_steps', () => {
      const c = withFixture({
        target_kind: 'sop_candidate',
        title: 'Customer onboarding SOP',
        summary: 'Step-by-step procedure for onboarding a new SaaS customer.',
        metadata: {},
      });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });

    it('rejects knowledge_hint with no scope or triggers', () => {
      const c = withFixture({
        target_kind: 'knowledge_hint',
        title: 'Browser hint',
        summary: 'When the user opens a recurring site, suggest the cached selector.',
        metadata: {},
      });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });

    it('rejects report_template with no template_sections', () => {
      const c = withFixture({
        target_kind: 'report_template',
        title: 'Weekly progress report',
        summary: 'Standard weekly progress report shape used for stakeholder updates.',
        metadata: {},
      });
      expect(isMeaningfulPromotionCandidate(c).ok).toBe(false);
    });
  });
});
