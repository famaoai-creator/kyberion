import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { WorkItem } from '../workforce/work-coordination-types.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const secureIo = vi.hoisted(() => ({
  assertSafeRepositoryPath: (filePath: string) => {
    const root = path.resolve(process.env.KYBERION_ROOT || '');
    const resolved = path.resolve(filePath);
    const relative = path.relative(root, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`[RESOURCE_PATH_SCOPE] ${filePath}`);
    }
    let current = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          throw new Error(`[RESOURCE_PATH_SYMLINK] ${filePath}`);
        }
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break;
        throw error;
      }
    }
    return resolved;
  },
  safeAppendFileSync: (filePath: string, data: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, data, 'utf8');
  },
  safeCreateExclusiveFileSync: (filePath: string, data: string | Buffer = '') => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data, { flag: 'wx' });
  },
  safeExistsSync: (filePath: string) => fs.existsSync(filePath),
  safeExecResult: () => {
    throw new Error('Unexpected Git execution in Inbox test');
  },
  safeLstat: (filePath: string) => fs.lstatSync(filePath),
  safeReaddir: (filePath: string) => fs.readdirSync(filePath),
  safeMkdir: (dirPath: string) => fs.mkdirSync(dirPath, { recursive: true }),
  safeReadFile: (filePath: string, options: { encoding?: BufferEncoding | null } = {}) =>
    options.encoding === null ? fs.readFileSync(filePath) : fs.readFileSync(filePath, 'utf8'),
  safeReadFileSnapshot: (filePath: string) =>
    fs.readFileSync(path.resolve(process.env.KYBERION_ROOT || '', filePath)),
  loadJson: <T>(filePath: string): T => JSON.parse(fs.readFileSync(filePath, 'utf8')) as T,
  loadJsonIfPresent: <T>(filePath: string): T | null => {
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch {
      return null;
    }
  },
  safeUnlinkSync: (filePath: string) => {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  },
  safeWriteFile: (filePath: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
  },
}));

vi.mock('../secure-io.js', () => secureIo);
vi.mock('../foundation/io.js', () => ({
  getFoundationIo: () => ({
    loadJson: secureIo.loadJson,
    loadJsonIfPresent: secureIo.loadJsonIfPresent,
    appendFile: secureIo.safeAppendFileSync,
    exists: secureIo.safeExistsSync,
    readFile: (filePath: string) => String(secureIo.safeReadFile(filePath)),
    stat: (filePath: string) => fs.statSync(filePath),
    readRange: (filePath: string, position: number, length: number) =>
      fs.readFileSync(filePath).subarray(position, position + length),
    writeFile: secureIo.safeWriteFile,
  }),
  registerFoundationIo: vi.fn(),
}));

describe('deliverable inbox', () => {
  let tmpRoot: string;

  // One fixture root and one module instance per file: path-resolver binds
  // KYBERION_ROOT and deliverable-inbox its INBOX_PATH at import time, so the
  // module is imported once, after the root is set, instead of
  // vi.resetModules() + re-import per test (operations-hygiene-runbook §5).
  // Per-test isolation is the wiped runtime tree in beforeEach.
  beforeAll(async () => {
    tmpRoot = path.join(os.tmpdir(), `kyberion-inbox-${randomUUID()}`);
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{}');
    const schemaDir = path.join(tmpRoot, 'knowledge/product/schemas');
    fs.mkdirSync(schemaDir, { recursive: true });
    for (const schema of [
      'deliverable-inbox-entry',
      'project-record',
      'outcome-contract',
      'artifact-kind',
      'artifact-record',
      'organization-work-loop',
    ]) {
      fs.copyFileSync(
        path.resolve(`knowledge/product/schemas/${schema}.schema.json`),
        path.join(schemaDir, `${schema}.schema.json`)
      );
    }
    process.env.KYBERION_ROOT = tmpRoot;
    await import('./deliverable-inbox.js');
  });

  beforeEach(() => {
    // Everything but the package.json marker and the copied schema.
    for (const entry of fs.readdirSync(tmpRoot)) {
      if (entry === 'package.json' || entry === 'knowledge') continue;
      fs.rmSync(path.join(tmpRoot, entry), { recursive: true, force: true });
    }
  });

  afterAll(() => {
    delete process.env.KYBERION_ROOT;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  afterEach(() => vi.unstubAllEnvs());

  it('keeps ordinary mutations independent of a malformed foreign personal lane', async () => {
    const {
      addInboxEntry,
      markInboxEntry,
      acceptInboxEntryWithHumanReceipt,
      finalizeAcceptedDeliverable,
    } = await import('./deliverable-inbox.js');
    const { physicalScopedPath } = await import('../storage/physical-namespace.js');
    const entry = addInboxEntry({ title: 'Ordinary delivery' });
    const privateFile = path.join(
      tmpRoot,
      physicalScopedPath(
        'active/shared/inbox',
        {
          tier: 'personal',
          nhi_id: 'person-foreign',
        },
        'entries.jsonl'
      )
    );
    secureIo.safeWriteFile(privateFile, JSON.stringify({ entry_id: 'foreign-invalid-row' }) + '\n');
    expect(markInboxEntry(entry.entry_id, 'read')?.status).toBe('read');
    expect(
      acceptInboxEntryWithHumanReceipt({
        entryId: entry.entry_id,
        actorId: 'human:owner',
        authenticated: true,
        authMethod: 'surface_session',
        responsibilityStatement: 'I accept this delivery.',
      })?.status
    ).toBe('accepted');
    expect(
      finalizeAcceptedDeliverable({
        entryId: entry.entry_id,
        actorId: 'human:owner',
        authenticated: true,
        authMethod: 'surface_session',
        destination: 'local inbox',
      })?.delivery_receipt?.destination
    ).toBe('local inbox');
    expect(String(secureIo.safeReadFile(privateFile))).toContain('foreign-invalid-row');
  });

  it('adds, lists, and marks inbox entries', async () => {
    const { acceptInboxEntryWithHumanReceipt, addInboxEntry, listInboxEntries, markInboxEntry } =
      await import('./deliverable-inbox.js');

    fs.mkdirSync(path.join(tmpRoot, 'active/shared/inbox'), { recursive: true });
    const entry = addInboxEntry({
      missionId: 'MSN-1',
      title: 'Deliverable ready',
      artifactPaths: ['active/missions/public/MSN-1/evidence/report.md'],
      summary: 'Report delivered',
      tenantSlug: 'tenant-a',
    });

    expect(entry.status).toBe('unread');
    expect(entry.tenant_slug).toBe('tenant-a');

    const unread = listInboxEntries({ status: 'unread' });
    expect(unread).toHaveLength(1);
    expect(unread[0]?.entry_id).toBe(entry.entry_id);

    const accepted = acceptInboxEntryWithHumanReceipt({
      entryId: entry.entry_id,
      actorId: 'human:operator',
      authenticated: true,
      authMethod: 'passkey',
      responsibilityStatement: 'I accept this deliverable.',
    });
    expect(accepted?.status).toBe('accepted');

    const acceptedList = listInboxEntries({ status: 'accepted' });
    expect(acceptedList).toHaveLength(1);
    expect(acceptedList[0]?.entry_id).toBe(entry.entry_id);
  });

  it('records review verdicts with a note and reviewer (SU-03)', async () => {
    const { addInboxEntry, listInboxEntries, markInboxEntry } =
      await import('./deliverable-inbox.js');

    fs.mkdirSync(path.join(tmpRoot, 'active/shared/inbox'), { recursive: true });
    const entry = addInboxEntry({
      missionId: 'MSN-2',
      title: 'Draft deck',
      artifactPaths: ['active/missions/public/MSN-2/evidence/deck.pptx'],
    });

    const changesRequested = markInboxEntry(entry.entry_id, 'changes_requested', {
      verdictNote: 'スライド3の数字を最新に更新してください',
      reviewedBy: 'chronos-localadmin',
    });
    expect(changesRequested?.status).toBe('changes_requested');
    expect(changesRequested?.verdict_note).toBe('スライド3の数字を最新に更新してください');
    expect(changesRequested?.reviewed_by).toBe('chronos-localadmin');

    const rejected = markInboxEntry(entry.entry_id, 'rejected', { verdictNote: '要件不一致' });
    expect(rejected?.status).toBe('rejected');

    const filtered = listInboxEntries({ status: ['rejected', 'changes_requested'] });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.entry_id).toBe(entry.entry_id);
  });

  it('persists repo-relative artifact paths — never machine-absolute ones', async () => {
    const { addInboxEntry } = await import('./deliverable-inbox.js');

    fs.mkdirSync(path.join(tmpRoot, 'active/shared/inbox'), { recursive: true });
    const absolute = path.join(tmpRoot, 'active/missions/public/MSN-P/evidence/a.md');
    const entry = addInboxEntry({
      missionId: 'MSN-P',
      title: 'Portable paths',
      artifactPaths: [absolute, 'trace:run-1', 'active/missions/public/MSN-P/evidence/b.md'],
      roleSections: [
        { role: 'implementer', summary: 'wrote it', evidence_refs: [absolute, 'trace:run-1'] },
      ],
    });

    expect(entry.artifact_paths).toEqual([
      'active/missions/public/MSN-P/evidence/a.md',
      'trace:run-1',
      'active/missions/public/MSN-P/evidence/b.md',
    ]);
    // Role-section refs normalize the same way so the artifact binding survives.
    expect(entry.role_sections?.[0]?.evidence_refs).toEqual([
      'active/missions/public/MSN-P/evidence/a.md',
      'trace:run-1',
    ]);
  });

  it('repoints a finished mission\u2019s stored refs to the archive location', async () => {
    const { addInboxEntry, repointMissionInboxPaths, listInboxEntries } =
      await import('./deliverable-inbox.js');
    const relative = 'active/missions/public/MSN-R/evidence/closeout.md';
    addInboxEntry({
      missionId: 'MSN-R',
      title: 'Pre-move refs',
      artifactPaths: [relative, 'trace:run-2'],
      roleSections: [{ role: 'implementer', summary: 'wrote it', evidence_refs: [relative] }],
    });

    const rewritten = repointMissionInboxPaths(
      'MSN-R',
      'active/missions/public/MSN-R',
      'active/archive/missions/MSN-R'
    );
    expect(rewritten).toBe(1);

    const [stored] = listInboxEntries({ missionId: 'MSN-R' });
    expect(stored.artifact_paths).toEqual([
      'active/archive/missions/MSN-R/evidence/closeout.md',
      'trace:run-2',
    ]);
    expect(stored.role_sections?.[0]?.evidence_refs).toEqual([
      'active/archive/missions/MSN-R/evidence/closeout.md',
    ]);
  });

  it('normalizes legacy machine-absolute stored refs in place', async () => {
    const { normalizeStoredInboxPaths, listInboxEntries } = await import('./deliverable-inbox.js');
    const absolute = path.join(tmpRoot, 'active/missions/public/MSN-L/evidence/legacy.md');
    const legacy = {
      entry_id: 'INBOX-LEGACY',
      mission_id: 'MSN-L',
      title: 'Legacy absolute entry',
      artifact_paths: [absolute, 'trace:t-1'],
      summary: 'stored before repo-relative normalization',
      created_at: '2026-10-10T00:00:00Z',
      updated_at: '2026-10-10T00:00:00Z',
      status: 'unread',
      role_sections: [{ role: 'implementer', summary: 's', evidence_refs: [absolute] }],
    };
    const inboxDir = path.join(tmpRoot, 'active/shared/inbox');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(path.join(inboxDir, 'entries.jsonl'), `${JSON.stringify(legacy)}\n`);

    expect(normalizeStoredInboxPaths()).toBe(1);
    const [stored] = listInboxEntries({ missionId: 'MSN-L' });
    expect(stored.artifact_paths).toEqual([
      'active/missions/public/MSN-L/evidence/legacy.md',
      'trace:t-1',
    ]);
    expect(stored.role_sections?.[0]?.evidence_refs).toEqual([
      'active/missions/public/MSN-L/evidence/legacy.md',
    ]);
    // Second run is a no-op — the store is already clean.
    expect(normalizeStoredInboxPaths()).toBe(0);
  });

  it('requires an authenticated human receipt for final acceptance', async () => {
    const { acceptInboxEntryWithHumanReceipt, addInboxEntry, finalizeAcceptedDeliverable } =
      await import('./deliverable-inbox.js');

    fs.mkdirSync(path.join(tmpRoot, 'active/shared/inbox'), { recursive: true });
    const entry = addInboxEntry({
      missionId: 'MSN-3',
      title: 'Accepted report',
      artifactPaths: ['active/missions/public/MSN-3/evidence/report.md'],
    });

    expect(() =>
      acceptInboxEntryWithHumanReceipt({
        entryId: entry.entry_id,
        actorId: 'human:operator',
        authenticated: false,
        authMethod: 'passkey',
        responsibilityStatement: 'I accept this report.',
      })
    ).toThrow(/authenticated human/);

    const accepted = acceptInboxEntryWithHumanReceipt({
      entryId: entry.entry_id,
      actorId: 'human:operator',
      authenticated: true,
      authMethod: 'passkey',
      responsibilityStatement: 'I accept this report and retain responsibility for its use.',
    });
    expect(accepted?.status).toBe('accepted');
    expect(accepted?.acceptance_receipt?.actor_type).toBe('human');
    expect(accepted?.acceptance_receipt?.artifact_digest).toMatch(/^[a-f0-9]{64}$/);

    const retry = {
      entryId: entry.entry_id,
      actorId: 'human:operator',
      authenticated: true,
      authMethod: 'passkey' as const,
      responsibilityStatement: 'I accept this report and retain responsibility for its use.',
    };
    expect(acceptInboxEntryWithHumanReceipt(retry)?.acceptance_receipt).toEqual(
      accepted?.acceptance_receipt
    );
    expect(() => acceptInboxEntryWithHumanReceipt({ ...retry, actorId: 'human:other' })).toThrow(
      /different acceptance receipt/
    );

    const delivered = finalizeAcceptedDeliverable({
      entryId: entry.entry_id,
      actorId: 'human:operator',
      authenticated: true,
      authMethod: 'passkey',
      destination: 'customer:acme',
    });
    expect(delivered?.delivery_receipt?.destination).toBe('customer:acme');
    expect(delivered?.delivery_receipt?.artifact_digest).toBe(
      delivered?.acceptance_receipt?.artifact_digest
    );
  });

  it('enforces the scoped project commitment before issuing a human receipt', async () => {
    vi.stubEnv('KYBERION_BASE_ROLE', 'orchestrator');
    vi.stubEnv('MISSION_ROLE', undefined);
    const {
      acceptInboxEntryWithHumanReceipt,
      acceptedProjectDeliverableIds,
      verifyProjectDependencyAcceptance,
      addInboxEntry,
      finalizeAcceptedDeliverable,
      markInboxEntry,
    } = await import('./deliverable-inbox.js');
    const { loadProjectRecord, saveProjectRecord } = await import('../project/project-registry.js');
    const scope = {
      tier: 'confidential' as const,
      tenant_slug: 'search',
      organization_id: 'search-org',
      project_id: 'PRJ-SEARCH',
    };
    saveProjectRecord({
      ...scope,
      name: 'Search',
      summary: 'Find archived records',
      status: 'active',
      deliverables: [
        {
          deliverable_id: 'DEL-SEARCH',
          accepting_actor_id: 'human:owner',
          outcome: {
            outcome_id: 'OUT-SEARCH',
            requested_result: 'Search archived records',
            deliverable_kind: 'report',
            success_criteria: ['Find archived records'],
            expected_artifacts: [{ kind: 'report', storage_class: 'repo' }],
            evidence_required: true,
            verification_method: 'human_acceptance',
          },
        },
      ],
    });
    const { submitProjectDeliverable } =
      await import('../project/project-deliverable-submission.js');
    const artifactDir = path.join(tmpRoot, 'active/shared/runtime/artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });
    const artifact = {
      project_id: scope.project_id,
      tenant_slug: scope.tenant_slug,
      organization_id: scope.organization_id,
      kind: 'report',
      mission_id: 'MSN-SEARCH',
      path: 'active/missions/confidential/search/MSN-SEARCH/evidence/search.md',
      storage_class: 'repo',
      metadata: { tier: scope.tier },
    };
    const publishedPath = path.join(tmpRoot, artifact.path);
    fs.mkdirSync(path.dirname(publishedPath), { recursive: true });
    fs.writeFileSync(publishedPath, 'Verified search result');
    for (const artifactId of ['ART-REPORT', 'ART-CHECK', 'ART-FOREIGN', 'ART-WRONG-STORAGE']) {
      fs.writeFileSync(
        path.join(artifactDir, `${artifactId}.json`),
        JSON.stringify({
          ...artifact,
          artifact_id: artifactId,
          ...(artifactId === 'ART-FOREIGN' ? { tenant_slug: 'elsewhere' } : {}),
          ...(artifactId === 'ART-WRONG-STORAGE' ? { storage_class: 'artifact_store' } : {}),
        })
      );
    }
    const submission = {
      projectId: scope.project_id,
      deliverableId: 'DEL-SEARCH',
      artifactIds: ['ART-REPORT'],
      evidence: {},
    };
    expect(() => submitProjectDeliverable({ ...submission, artifactIds: ['ART-FOREIGN'] })).toThrow(
      /unavailable in this project scope/
    );
    const incomplete = submitProjectDeliverable(submission);
    const evidenced = { ...submission, evidence: { 'Find archived records': ['ART-CHECK'] } };
    const complete = submitProjectDeliverable(evidenced);
    expect(() => submitProjectDeliverable({ ...evidenced, missionId: 'MSN-OTHER' })).toThrow(
      /must belong to the mission/
    );
    const missionSubmission = submitProjectDeliverable({ ...evidenced, missionId: 'MSN-SEARCH' });
    expect(missionSubmission.mission_id).toBe('MSN-SEARCH');
    const task = { taskId: 'search', artifactPath: artifact.path };
    const taskSubmission = submitProjectDeliverable({
      ...evidenced,
      missionId: 'MSN-SEARCH',
      task,
    });
    expect(taskSubmission.scope?.task_id).toBe('search');
    const { buildWorkGraph } = await import('../workforce/work-graph.js');
    const { createDependencyReceiptReader } = await import('./deliverable-dependency-receipt.js');
    const {
      assertVerifiedWorkDependenciesReady,
      resolveWorkDependencyHandoff,
      verifyWorkDependencyEvidence,
    } = await import('../workforce/work-dependency-evidence.js');
    const predecessor: WorkItem = {
      item_id: 'WI-SEARCH',
      title: 'Search archived records',
      description: 'Prepare the report',
      status: 'done',
      priority: 'normal',
      source: 'local',
      source_ref: 'mission:MSN-SEARCH:search',
      project_id: scope.project_id,
      labels: [],
      version: 1,
      created_at: '2026-11-29T00:00:00Z',
      updated_at: '2026-11-29T00:00:00Z',
      context: { ...scope, mission_id: 'MSN-SEARCH', task_id: 'search' },
    };
    const successor: WorkItem = {
      ...predecessor,
      item_id: 'WI-SHIP',
      source_ref: 'mission:MSN-SEARCH:ship',
      status: 'ready',
      context: { ...scope, mission_id: 'MSN-SEARCH', task_id: 'ship' },
      depends_on: [
        {
          predecessor_item_id: predecessor.item_id,
          condition: 'accepted',
          deliverable_id: 'DEL-SEARCH',
        },
      ],
    };
    const checkDependency = () =>
      assertVerifiedWorkDependenciesReady(successor, (id) =>
        id === predecessor.item_id ? predecessor : null
      );
    const project = loadProjectRecord(scope.project_id);
    const graph = () => {
      const receipts = createDependencyReceiptReader();
      return buildWorkGraph(
        [predecessor, successor],
        scope.project_id,
        (item, edge, source) =>
          verifyWorkDependencyEvidence(project, item, edge, source, undefined, receipts),
        (item, edge, source) =>
          resolveWorkDependencyHandoff(project, item, edge, source, undefined, receipts)
      );
    };
    expect(checkDependency).toThrow(/awaiting accepted/);
    expect(graph().edges[0]?.waiting_reason).toBe('acceptance_missing');

    expect(() =>
      submitProjectDeliverable({
        ...evidenced,
        missionId: 'MSN-SEARCH',
        task: { ...task, artifactPath: 'different-report.md' },
      })
    ).toThrow(/registered artifact for the task output/);
    expect(submitProjectDeliverable(evidenced).entry_id).toBe(complete.entry_id);
    const otherScope = { ...scope, organization_id: 'other-org' };
    const wrongOrganization = addInboxEntry({
      title: 'Search result',
      deliverableId: 'DEL-SEARCH',
      artifactPaths: complete.artifact_paths,
      scope: otherScope,
      criterionEvidence: complete.criterion_evidence,
    });
    const approval = {
      scope,
      actorId: 'human:owner',
      authenticated: true,
      authMethod: 'passkey' as const,
      responsibilityStatement: 'I reviewed the result.',
    };
    expect(() =>
      acceptInboxEntryWithHumanReceipt({
        ...approval,
        scope: otherScope,
        entryId: wrongOrganization.entry_id,
      })
    ).toThrow(/unavailable in this scope/);
    expect(() =>
      acceptInboxEntryWithHumanReceipt({ ...approval, entryId: incomplete.entry_id })
    ).toThrow(/Every criterion needs evidence/);
    expect(() =>
      acceptInboxEntryWithHumanReceipt({
        ...approval,
        entryId: complete.entry_id,
        actorId: 'human:other',
      })
    ).toThrow(/designated accepting party/);
    const wrongStorage = submitProjectDeliverable({
      ...evidenced,
      artifactIds: ['ART-WRONG-STORAGE'],
      evidence: { 'Find archived records': ['ART-REPORT'] },
    });
    expect(() =>
      acceptInboxEntryWithHumanReceipt({ ...approval, entryId: wrongStorage.entry_id })
    ).toThrow(/required artifact has not been submitted/);
    const evidencePath = path.join(artifactDir, 'ART-CHECK.json');
    fs.writeFileSync(
      evidencePath,
      JSON.stringify({ ...artifact, artifact_id: 'ART-CHECK', tenant_slug: 'elsewhere' })
    );
    expect(() =>
      acceptInboxEntryWithHumanReceipt({ ...approval, entryId: complete.entry_id })
    ).toThrow(/unavailable in this project scope/);
    fs.writeFileSync(evidencePath, JSON.stringify({ ...artifact, artifact_id: 'ART-CHECK' }));
    expect(acceptedProjectDeliverableIds(scope)).toEqual(new Set());
    const reportPath = path.join(artifactDir, 'ART-REPORT.json');
    const taskApproval = {
      ...approval,
      scope: taskSubmission.scope,
      entryId: taskSubmission.entry_id,
    };
    for (const status of ['changes_requested', 'rejected'] as const) {
      expect(() =>
        markInboxEntry(taskSubmission.entry_id, status, {
          scope: taskSubmission.scope,
          reviewedBy: 'human:another-member',
        })
      ).toThrow(/designated accepting party/);
    }
    expect(
      markInboxEntry(taskSubmission.entry_id, 'changes_requested', {
        scope: taskSubmission.scope,
        reviewedBy: 'human:owner',
        verdictNote: 'Confirm the report lineage',
      })
    ).toMatchObject({ status: 'changes_requested', reviewed_by: 'human:owner' });
    fs.writeFileSync(
      reportPath,
      JSON.stringify({ ...artifact, artifact_id: 'ART-REPORT', mission_id: 'MSN-OTHER' })
    );
    expect(() => acceptInboxEntryWithHumanReceipt(taskApproval)).toThrow(
      /no longer belongs to the mission/
    );
    fs.writeFileSync(reportPath, JSON.stringify({ ...artifact, artifact_id: 'ART-REPORT' }));
    const accepted = acceptInboxEntryWithHumanReceipt(taskApproval);
    expect(checkDependency).not.toThrow();
    expect(graph().ready_item_ids).toContain(successor.item_id);
    const edge = successor.depends_on![0]!;
    const foreign = { ...successor, context: { ...successor.context, tenant_slug: 'other' } };
    expect(resolveWorkDependencyHandoff(project, foreign, edge, predecessor)).toEqual(edge);

    const { MissionEvidenceDoc } = await import('../mission/mission-evidence-doc.js');
    const { recordProjectDevelopmentConvergence } =
      await import('../mission/mission-development-convergence.js');
    const { reconcilePublishedDevelopmentRevert } =
      await import('../mission/mission-development-revert.js');
    const { withExecutionContextAsync } = await import('../authority.js');
    const publication = await import('../vcs/git-publication-source.js');
    const git = await import('../mission/mission-development-git.js');
    const owner: WorkItem = {
      ...predecessor,
      item_id: 'mission-ownership:MSN-SEARCH',
      project_id: 'orchestrator-sessions',
      context: { ...scope, mission_id: 'MSN-SEARCH' },
    };
    const implementation = { ...predecessor, parent_item_id: owner.item_id };
    const afterCode: WorkItem = {
      ...successor,
      depends_on: [
        {
          ...edge,
          predecessor_item_id: owner.item_id,
          condition: 'accepted_and_converged',
        },
      ],
    };
    const lookup = (id: string) =>
      [owner, implementation].find((item) => item.item_id === id) ?? null;
    const checkCode = () => assertVerifiedWorkDependenciesReady(afterCode, lookup);
    const codeGraph = () =>
      buildWorkGraph(
        [owner, implementation, afterCode],
        scope.project_id,
        (item, dependency, source) =>
          verifyWorkDependencyEvidence(project, item, dependency, source, lookup),
        (item, dependency, source) =>
          resolveWorkDependencyHandoff(project, item, dependency, source, lookup)
      );

    const { projectDependencyWaits } = await import('../project/project-task-view.js');
    const codeWaits = (items = [owner, implementation, afterCode]) =>
      projectDependencyWaits(project, items, codeGraph());

    let convergenceRecord: unknown;
    const read = vi
      .spyOn(MissionEvidenceDoc.prototype, 'read')
      .mockImplementation(() => convergenceRecord ?? null);
    const exists = vi
      .spyOn(MissionEvidenceDoc.prototype, 'exists')
      .mockImplementation(() => convergenceRecord !== undefined);
    const write = vi.spyOn(MissionEvidenceDoc.prototype, 'write').mockImplementation((value) => {
      convergenceRecord = value;
      return { audit_event_id: '' };
    });
    const remote = vi
      .spyOn(publication, 'readGitRemotePublicationHead')
      .mockReturnValue({ verified: true, head: 'd'.repeat(40) });
    const verifyRevert = vi.spyOn(git, 'verifyExactDevelopmentRevert').mockReturnValue(false);
    try {
      expect(checkCode).toThrow(/awaiting accepted_and_converged/);
      expect(codeGraph().blocked_item_ids).toContain(afterCode.item_id);
      expect(codeWaits()).toContainEqual(
        expect.objectContaining({
          item_id: afterCode.item_id,
          reason: 'acceptance_missing',
        })
      );
      const convergence = {
        mission: {
          mission_id: 'MSN-SEARCH',
          ...scope,
          relationships: { project: { project_id: scope.project_id } },
        } as Parameters<typeof recordProjectDevelopmentConvergence>[0]['mission'],
        item: implementation,
        repositoryUrl: 'https://github.com/example/search',
        prNumber: 1,
        baseBranch: 'main',
        mergeCommit: 'a'.repeat(40),
        policyDigest: 'b'.repeat(64),
      };
      recordProjectDevelopmentConvergence(convergence);
      expect(checkCode).not.toThrow();
      expect(codeGraph().ready_item_ids).toContain(afterCode.item_id);
      const reconcile = () =>
        withExecutionContextAsync('mission_controller', () =>
          reconcilePublishedDevelopmentRevert({
            mission: convergence.mission,
            item: implementation,
            cwd: tmpRoot,
            revertCommit: 'c'.repeat(40),
          })
        );
      await expect(reconcile()).rejects.toThrow(/could not be verified/);
      expect(codeGraph().ready_item_ids).toContain(afterCode.item_id);
      verifyRevert.mockReturnValue(true);
      await reconcile();
      expect(checkCode).toThrow(/awaiting accepted_and_converged/);
      expect(codeGraph().blocked_item_ids).toContain(afterCode.item_id);
      expect(codeWaits()).toContainEqual(
        expect.objectContaining({
          item_id: afterCode.item_id,
          predecessor_item_id: owner.item_id,
          reason: 'convergence_reverted',
        })
      );
      expect(codeWaits([owner, afterCode])).not.toContainEqual(
        expect.objectContaining({
          reason: 'convergence_reverted',
        })
      );
    } finally {
      read.mockRestore();
      exists.mockRestore();
      write.mockRestore();
      remote.mockRestore();
      verifyRevert.mockRestore();
    }

    const dependency = {
      scope: taskSubmission.scope,
      acceptanceRef: `receipt:${accepted.acceptance_receipt!.receipt_id}`,
      artifactRefs: accepted.artifact_paths,
      evidenceRefs: accepted.criterion_evidence!.flatMap((criterion) => criterion.evidence_refs),
    };
    const { readProjectDependencyHandoff } = await import('./deliverable-dependency-receipt.js');
    expect(readProjectDependencyHandoff(taskSubmission.scope, 'DEL-SEARCH')).toMatchObject({
      acceptance_ref: dependency.acceptanceRef,
      accepted_artifact_refs: dependency.artifactRefs,
      evidence_refs: dependency.evidenceRefs,
    });
    expect(readProjectDependencyHandoff(taskSubmission.scope, 'DEL-UNRELATED')).toBeUndefined();
    expect(verifyProjectDependencyAcceptance(dependency)).toBe(true);
    expect(verifyProjectDependencyAcceptance({ ...dependency, deliverableId: 'DEL-SEARCH' })).toBe(
      true
    );
    expect(
      verifyProjectDependencyAcceptance({ ...dependency, deliverableId: 'DEL-UNRELATED' })
    ).toBe(false);
    expect(
      verifyProjectDependencyAcceptance({ ...dependency, acceptanceRef: 'receipt:forged' })
    ).toBe(false);
    expect(
      verifyProjectDependencyAcceptance({ ...dependency, artifactRefs: ['artifact:substitute'] })
    ).toBe(false);
    expect(
      verifyProjectDependencyAcceptance({
        ...dependency,
        scope: { ...dependency.scope, task_id: 'other-task' },
      })
    ).toBe(false);
    expect(acceptedProjectDeliverableIds(scope)).toEqual(new Set(['DEL-SEARCH']));
    expect(acceptedProjectDeliverableIds(otherScope)).toEqual(new Set());
    expect(() =>
      markInboxEntry(taskSubmission.entry_id, 'changes_requested', { scope: taskSubmission.scope })
    ).toThrow(/accepted project deliverable cannot be revised/);
    expect(acceptedProjectDeliverableIds(scope)).toEqual(new Set(['DEL-SEARCH']));
    const delivery = {
      ...approval,
      scope: taskSubmission.scope,
      entryId: taskSubmission.entry_id,
      destination: 'asset:SEARCH',
    };
    expect(
      accepted.artifact_versions?.find((version) => version.artifact_ref === 'artifact:ART-REPORT')
    ).toMatchObject({ content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    fs.writeFileSync(publishedPath, 'Changed after acceptance');
    expect(() => finalizeAcceptedDeliverable(delivery)).toThrow(/Artifact version changed/);
    fs.writeFileSync(publishedPath, 'Verified search result');
    const firstReceipt = finalizeAcceptedDeliverable(delivery)?.delivery_receipt;
    expect(firstReceipt?.destination).toBe('asset:SEARCH');
    fs.writeFileSync(publishedPath, 'Changed after delivery');
    expect(() => finalizeAcceptedDeliverable(delivery)).toThrow(/Artifact version changed/);
    fs.writeFileSync(publishedPath, 'Verified search result');
    expect(finalizeAcceptedDeliverable(delivery)?.delivery_receipt).toEqual(firstReceipt);

    const { hasCompleteAssetDeliveryVersions, readProjectAssetDelivery } =
      await import('./deliverable-dependency-receipt.js');
    expect(hasCompleteAssetDeliveryVersions(accepted)).toBe(true);
    expect(
      hasCompleteAssetDeliveryVersions({
        ...accepted,
        artifact_versions: accepted.artifact_versions?.filter(
          (version) => version.artifact_ref !== 'artifact:ART-CHECK'
        ),
      })
    ).toBe(false);
    expect(
      readProjectAssetDelivery(delivery.scope!, firstReceipt!.receipt_id, 'SEARCH')
    ).toMatchObject({
      project_id: scope.project_id,
      deliverable_id: 'DEL-SEARCH',
      delivery_receipt_id: firstReceipt!.receipt_id,
      artifact_refs: ['artifact:ART-REPORT'],
      artifact_versions: accepted.artifact_versions,
    });
    expect(
      readProjectAssetDelivery(delivery.scope!, firstReceipt!.receipt_id, 'OTHER')
    ).toBeUndefined();
    expect(finalizeAcceptedDeliverable(delivery)?.delivery_receipt).toEqual(firstReceipt);
    expect(() => finalizeAcceptedDeliverable({ ...delivery, destination: 'asset:OTHER' })).toThrow(
      /different delivery receipt/
    );
    expect(
      acceptInboxEntryWithHumanReceipt({ ...approval, entryId: complete.entry_id })?.status
    ).toBe('accepted');

    const { digestDeliverable, scopedDeliveryReceiptPath } =
      await import('./deliverable-dependency-receipt.js');
    const phaseEntry = { ...accepted, phase_id: 'TRK-SEARCH' };
    phaseEntry.acceptance_receipt = {
      ...accepted.acceptance_receipt!,
      artifact_digest: digestDeliverable(phaseEntry),
    };
    fs.writeFileSync(scopedDeliveryReceiptPath(delivery.scope!), JSON.stringify(phaseEntry) + '\n');
    const missionState = await import('../mission/mission-state.js');
    const mission = vi.spyOn(missionState, 'loadMissionStateIncludingArchive');
    const linked = (track_id: string) =>
      ({
        ...scope,
        mission_id: 'MSN-SEARCH',
        relationships: { project: { project_id: scope.project_id }, track: { track_id } },
      }) as ReturnType<typeof missionState.loadMissionStateIncludingArchive>;
    try {
      mission.mockReturnValue(linked('TRK-ELSEWHERE'));
      expect(graph().ready_item_ids).not.toContain(successor.item_id);
      mission.mockReturnValue(linked('TRK-SEARCH'));
      expect(graph().ready_item_ids).toContain(successor.item_id);
    } finally {
      mission.mockRestore();
    }
  });

  it('rejects a symlinked inbox file before reading or writing', async () => {
    const { listInboxEntries } = await import('./deliverable-inbox.js');
    const inboxDir = path.join(tmpRoot, 'active/shared/inbox');
    const inboxPath = path.join(inboxDir, 'entries.jsonl');
    const targetPath = path.join(tmpRoot, 'outside-inbox.jsonl');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(targetPath, '{"entry_id":"outside"}\n');
    fs.symlinkSync(targetPath, inboxPath);

    try {
      expect(() => listInboxEntries()).toThrow('[RESOURCE_PATH_SYMLINK]');
    } finally {
      fs.rmSync(inboxPath, { force: true });
      fs.rmSync(targetPath, { force: true });
    }
  });

  it('rejects schema-invalid persisted entries before listing or updating', async () => {
    const { listInboxEntries } = await import('./deliverable-inbox.js');
    const inboxDir = path.join(tmpRoot, 'active/shared/inbox');
    const inboxPath = path.join(inboxDir, 'entries.jsonl');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(
      inboxPath,
      `${JSON.stringify({
        entry_id: 'INBOX-INVALID',
        title: 'Invalid entry',
        artifact_paths: [],
        summary: 'missing timestamps and status',
      })}\n`
    );

    expect(() => listInboxEntries()).toThrow(/Invalid catalog deliverable-inbox-entry/);
  });

  it('rejects a directory at the inbox entries path', async () => {
    const { listInboxEntries } = await import('./deliverable-inbox.js');
    const inboxDir = path.join(tmpRoot, 'active/shared/inbox');
    fs.mkdirSync(path.join(inboxDir, 'entries.jsonl'), { recursive: true });

    expect(() => listInboxEntries()).toThrow(/entries must be a regular file/);
  });
  it('retains the full scoped lane when acknowledging a mission task notification', async () => {
    const { addInboxEntry, listInboxEntries, markInboxEntry } =
      await import('./deliverable-inbox.js');
    const scope = {
      tier: 'personal' as const,
      owner_nhi: 'user:scope-lane',
      tenant_slug: 'acme',
      organization_id: 'org',
      project_id: 'project',
      mission_id: 'MSN-LANE',
      task_id: 'task',
      session_id: 'session',
    };
    const entry = addInboxEntry({ title: 'Scoped lane', scope });
    expect(entry.scope).toEqual(scope);
    expect(entry.mission_id).toBe(scope.mission_id);
    expect(markInboxEntry(entry.entry_id, 'read', { scope: entry.scope })).toMatchObject({
      status: 'read',
      scope,
    });
    expect(listInboxEntries({ scope })).toHaveLength(1);
    expect(
      listInboxEntries({ scope: { tier: 'personal', owner_nhi: scope.owner_nhi } })
    ).toHaveLength(0);
    expect(listInboxEntries({ ownerNhi: scope.owner_nhi, limit: 100 })).toHaveLength(1);
  });
  it('atomically preserves explicit notification identities beyond list retention windows', async () => {
    const { addInboxEntry, listInboxEntries, markInboxEntry } =
      await import('./deliverable-inbox.js');
    const input = {
      entryId: 'INBOX-N-OLD',
      title: 'Old notification',
      summary: 'same content',
      kind: 'operator_notification',
      ifAbsent: true,
    };
    const original = addInboxEntry(input);
    const filePath = path.join(tmpRoot, 'active/shared/inbox/entries.jsonl');
    const entries = [
      original,
      ...Array.from({ length: 501 }, (_, index) => ({
        ...original,
        entry_id: 'INBOX-N-' + index,
        title: 'newer',
        created_at: '2099-01-01T00:00:00.000Z',
        updated_at: '2099-01-01T00:00:00.000Z',
      })),
    ];
    fs.writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    expect(
      listInboxEntries({ limit: 500 }).some((entry) => entry.entry_id === original.entry_id)
    ).toBe(false);
    markInboxEntry(original.entry_id, 'read');
    expect(addInboxEntry(input).status).toBe('read');
    expect(listInboxEntries({ entryId: original.entry_id, limit: 1 })[0]?.entry_id).toBe(
      original.entry_id
    );
    expect(listInboxEntries({ limit: 1000 })).toHaveLength(502);
    expect(() => addInboxEntry({ ...input, summary: 'different content' })).toThrow(
      'identity conflicts'
    );
    expect(listInboxEntries({ limit: 1000 })).toHaveLength(502);
  });
});
