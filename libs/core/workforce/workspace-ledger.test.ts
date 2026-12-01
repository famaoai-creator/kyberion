import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pathResolver from '../path-resolver.js';
import { clearOwnerScopeCache } from '../governance/owner-scope.js';
import * as workspaceLedger from './workspace-ledger.js';
import { withExecutionContextAsync } from '../authority.js';
import { mintScopeEnvelope, withScopeEnvelope } from '../scope-envelope.js';
import { auditChain } from '../governance/audit-chain.js';
import { discardScratchWorkspace, withScratchWorkspace } from './scratch-promotion.js';
import { promoteScratchArtifact, writeScopedArtifact } from './artifact-store.js';
import {
  safeCopyFileSync,
  safeExecResult,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import {
  annotateWorkspace,
  createScratchWorkspace,
  deleteRegisteredWorkspace,
  describePendingReconcileAbandon,
  listUnregisteredWorkspaceDirs,
  listWorkspaces,
  registerWorkspace,
  releaseWorkspace,
  workspaceRecordSnapshot,
  type WorkspaceLedgerOptions,
} from './workspace-ledger.js';

let base: string;
let options: WorkspaceLedgerOptions;

function git(cwd: string, args: string[]): string {
  const result = safeExecResult('git', args, { cwd });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

beforeEach(() => {
  base = pathResolver.sharedTmp(`vitest-ws-ledger/${randomUUID()}`);
  options = {
    ledgerPath: path.join(base, 'workspaces', 'ledger.json'),
    allowedRoots: [
      path.join(base, 'workspaces'),
      path.join(base, 'worktrees'),
      path.join(base, 'git-indexes'),
    ],
    now: () => new Date('2026-09-26T00:00:00.000Z'),
  };
  safeMkdir(path.join(base, 'workspaces'), { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  safeRmSync(base, { recursive: true, force: true });
});

describe('workspace-ledger', () => {
  it('promotes and discards only for the live scratch owner', () => {
    const audit = vi.spyOn(auditChain, 'recordDurable').mockImplementation(() => ({}) as never);
    const lookup = workspaceLedger.withLiveScratchWorkspace;
    const release = workspaceLedger.releaseWorkspace;
    using lookupFixture = vi
      .spyOn(workspaceLedger, 'withLiveScratchWorkspace')
      .mockImplementation((id, owner, operate) => lookup(id, owner, operate, options));
    using releaseFixture = vi
      .spyOn(workspaceLedger, 'releaseWorkspace')
      .mockImplementation((id, _options, update) => release(id, options, update));
    const session = `scratch-${randomUUID()}`;
    const envelope = mintScopeEnvelope({
      env: {} as NodeJS.ProcessEnv,
      identity: { session_id: session, tier: 'public' },
      policy: { purpose: 'test scratch promotion' },
    });
    const workspace = createScratchWorkspace(
      { session_id: session },
      { ...options, root: path.join(base, 'workspaces') }
    );
    safeWriteFile(path.join(workspace.path, 'result.txt'), 'verified result');
    const output = { name: 'result.txt', artifact_class: 'report' } as const;
    const artifactDir = pathResolver.volatile('session', session);
    try {
      expect(() => promoteScratchArtifact(workspace.id, 'result.txt', output)).toThrow(
        /SCRATCH_PROMOTION_DENIED/
      );
      withScopeEnvelope(envelope, () => {
        expect(() => promoteScratchArtifact(workspace.id, '../outside.txt', output)).toThrow(
          /SCRATCH_PROMOTION_DENIED/
        );
        const artifact = withScratchWorkspace(workspace.id, () => {
          const copy = path.join(base, 'outside.txt');
          expect(() => safeCopyFileSync(path.join(workspace.path, 'result.txt'), copy)).toThrow(
            /SCRATCH_PROMOTION_REQUIRED/
          );
          expect(safeExistsSync(copy)).toBe(false);
          expect(() =>
            writeScopedArtifact({
              ...output,
              scope: { session },
              tier: 'public',
              content: 'unverified bytes',
            })
          ).toThrow(/SCRATCH_PROMOTION_REQUIRED/);
          return promoteScratchArtifact(workspace.id, 'result.txt', output);
        });
        expect(String(safeReadFile(artifact.absolute_path))).toBe('verified result');
        // A failed store write closes the allowed promotion with a denial.
        safeWriteFile(path.join(workspace.path, 'result.txt'), 'different bytes');
        expect(() => promoteScratchArtifact(workspace.id, 'result.txt', output)).toThrow();
        expect(audit).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: 'sandbox:publish',
            operation: workspace.id,
            result: 'denied',
          })
        );
        discardScratchWorkspace(workspace.id);
        expect(() => promoteScratchArtifact(workspace.id, 'result.txt', output)).toThrow(
          /SCRATCH_WORKSPACE_DENIED/
        );
      });
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sandbox:publish',
          operation: workspace.id,
          result: 'completed',
        })
      );
    } finally {
      audit.mockRestore();
      safeRmSync(artifactDir, { recursive: true, force: true });
    }
  });
  it('registers a workspace under its canonical absolute path', () => {
    const dir = path.join(base, 'workspaces', 'a');
    safeMkdir(dir, { recursive: true });
    const record = registerWorkspace(
      {
        path: path.relative(pathResolver.rootDir(), dir),
        kind: 'scratch-dir',
        owner: { session_id: 's1' },
      },
      options
    );
    expect(record.path).toBe(dir);
    expect(record.live).toBe(true);
    expect(record.createdAt).toBe('2026-09-26T00:00:00.000Z');
    expect(record.id).toMatch(/^ws-/);
    expect(listWorkspaces(options)).toEqual([record]);
  });

  it('reactivates the same entry on re-registration and rejects a kind change', () => {
    const dir = path.join(base, 'workspaces', 'b');
    const first = registerWorkspace({ path: dir, kind: 'scratch-dir', owner: {} }, options);
    releaseWorkspace(first.id, options);
    const second = registerWorkspace(
      { path: dir, kind: 'scratch-dir', owner: { mission_id: 'MSN-1' } },
      options
    );
    expect(second.id).toBe(first.id);
    expect(second.live).toBe(true);
    expect(second.releasedAt).toBeUndefined();
    expect(listWorkspaces(options)).toHaveLength(1);
    expect(() => registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options)).toThrow(
      'WORKSPACE_KIND_CONFLICT'
    );
  });

  it('rejects paths outside the allowed roots, the root itself and the ledger file', () => {
    expect(() =>
      registerWorkspace(
        { path: path.join(base, 'elsewhere', 'x'), kind: 'scratch-dir', owner: {} },
        options
      )
    ).toThrow('outside the allowed roots');
    expect(() =>
      registerWorkspace(
        { path: path.join(base, 'workspaces'), kind: 'scratch-dir', owner: {} },
        options
      )
    ).toThrow('outside the allowed roots');
    expect(() =>
      registerWorkspace(
        { path: path.join(base, 'workspaces', '..', 'elsewhere'), kind: 'scratch-dir', owner: {} },
        options
      )
    ).toThrow('outside the allowed roots');
    expect(() =>
      registerWorkspace({ path: options.ledgerPath!, kind: 'scratch-dir', owner: {} }, options)
    ).toThrow('ledger file cannot be a workspace');
  });

  it('rejects symlinked workspace paths', () => {
    const target = path.join(base, 'elsewhere');
    safeMkdir(target, { recursive: true });
    const link = path.join(base, 'workspaces', 'link');
    safeSymlinkSync(target, link, 'dir');
    expect(() =>
      registerWorkspace({ path: link, kind: 'scratch-dir', owner: {} }, options)
    ).toThrow('RESOURCE_PATH_SYMLINK');
    expect(() =>
      registerWorkspace({ path: path.join(link, 'inner'), kind: 'scratch-dir', owner: {} }, options)
    ).toThrow('RESOURCE_PATH_SYMLINK');
  });

  it('releases a workspace', () => {
    const record = registerWorkspace(
      { path: path.join(base, 'workspaces', 'c'), kind: 'scratch-dir', owner: {} },
      options
    );
    const released = releaseWorkspace(record.id, options);
    expect(released).toMatchObject({ live: false, releasedAt: '2026-09-26T00:00:00.000Z' });
    expect(releaseWorkspace('ws-unknown', options)).toBeNull();
  });

  it('deletes a registered scratch workspace and drops its record', () => {
    const record = createScratchWorkspace(
      { task_id: 't1' },
      { ...options, root: path.join(base, 'workspaces') }
    );
    expect(record.path).toBe(path.join(base, 'workspaces', record.id));
    safeWriteFile(path.join(record.path, 'file.txt'), 'data');
    const result = deleteRegisteredWorkspace(record.id, options);
    expect(result.removedFromDisk).toBe(true);
    expect(safeExistsSync(record.path)).toBe(false);
    expect(listWorkspaces(options)).toEqual([]);
    expect(() => deleteRegisteredWorkspace(record.id, options)).toThrow('WORKSPACE_NOT_REGISTERED');
  });

  it('refuses to delete a registered path that has become a symlink', () => {
    const dir = path.join(base, 'workspaces', 'd');
    safeMkdir(dir, { recursive: true });
    const record = registerWorkspace({ path: dir, kind: 'scratch-dir', owner: {} }, options);
    const victim = path.join(base, 'victim');
    safeWriteFile(path.join(victim, 'keep.txt'), 'keep');
    safeRmSync(dir, { recursive: true, force: true });
    safeSymlinkSync(victim, dir, 'dir');
    expect(() => deleteRegisteredWorkspace(record.id, options)).toThrow('RESOURCE_PATH_SYMLINK');
    expect(safeExistsSync(path.join(victim, 'keep.txt'))).toBe(true);
    expect(listWorkspaces(options)).toHaveLength(1);
  });

  it('removes a git worktree through git worktree remove on the owner path only', () => {
    const repo = path.join(base, 'repo');
    safeMkdir(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const worktree = path.join(base, 'worktrees', 'wt1');
    git(repo, ['worktree', 'add', '-q', '--detach', worktree]);
    const record = registerWorkspace(
      { path: worktree, kind: 'git-worktree', owner: { mission_id: 'MSN-1' }, repoRoot: repo },
      options
    );

    vi.stubEnv('KYBERION_DELEGATION_DEPTH', '1');
    expect(() => deleteRegisteredWorkspace(record.id, options)).toThrow('WORKSPACE_OWNER_ONLY');
    expect(safeExistsSync(worktree)).toBe(true);
    vi.unstubAllEnvs();

    deleteRegisteredWorkspace(record.id, options);
    expect(safeExistsSync(worktree)).toBe(false);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(worktree);
    expect(listWorkspaces(options)).toEqual([]);
  });

  it('refuses a snapshot-guarded delete when the record was re-registered in between', () => {
    const dir = path.join(base, 'workspaces', 'race');
    safeWriteFile(path.join(dir, 'keep.txt'), 'keep');
    const first = registerWorkspace({ path: dir, kind: 'scratch-dir', owner: {} }, options);
    const snapshot = releaseWorkspace(first.id, options)!;
    // Another session reuses the path (same id) before the reclaimer acts.
    const again = registerWorkspace(
      { path: dir, kind: 'scratch-dir', owner: { session_id: 's-new' } },
      options
    );
    expect(again.id).toBe(first.id);
    expect(() =>
      deleteRegisteredWorkspace(first.id, options, {
        expect: workspaceRecordSnapshot(snapshot),
      })
    ).toThrow('WORKSPACE_CHANGED');
    expect(safeExistsSync(path.join(dir, 'keep.txt'))).toBe(true);
    expect(listWorkspaces(options)).toHaveLength(1);

    const released = releaseWorkspace(first.id, options)!;
    deleteRegisteredWorkspace(first.id, options, {
      expect: workspaceRecordSnapshot(released),
    });
    expect(safeExistsSync(dir)).toBe(false);
  });

  it('keeps a git worktree with uncommitted or unreachable work when a clean tree is required', () => {
    const repo = path.join(base, 'repo');
    safeMkdir(repo, { recursive: true });
    git(repo, ['init', '-q']);
    const commit = (cwd: string, message: string) =>
      git(cwd, [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.invalid',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        message,
      ]);
    commit(repo, 'init');
    const worktree = path.join(base, 'worktrees', 'wt-dirty');
    git(repo, ['worktree', 'add', '-q', '--detach', worktree]);
    const record = registerWorkspace(
      { path: worktree, kind: 'git-worktree', owner: {}, repoRoot: repo },
      options
    );

    safeWriteFile(path.join(worktree, 'wip.txt'), 'wip');
    expect(() =>
      deleteRegisteredWorkspace(record.id, options, { requireCleanWorktree: true })
    ).toThrow(/WORKSPACE_DIRTY.*uncommitted/);
    safeRmSync(path.join(worktree, 'wip.txt'));

    commit(worktree, 'detached work');
    expect(() =>
      deleteRegisteredWorkspace(record.id, options, { requireCleanWorktree: true })
    ).toThrow(/WORKSPACE_DIRTY.*not reachable/);
    expect(safeExistsSync(worktree)).toBe(true);

    git(worktree, ['branch', 'keep-work']);
    deleteRegisteredWorkspace(record.id, options, { requireCleanWorktree: true });
    expect(safeExistsSync(worktree)).toBe(false);
  });

  it('records the registering process and annotates cached bytes and the child pid', () => {
    const dir = path.join(base, 'git-indexes', 'sess');
    const record = registerWorkspace(
      { path: dir, kind: 'git-index', owner: {}, pid: 4242, pidStartedAt: 'marker', bytes: 7 },
      options
    );
    expect(record).toMatchObject({ pid: 4242, pidStartedAt: 'marker', bytes: 7 });
    expect(annotateWorkspace(record.id, { bytes: 9, childPid: 77 }, options)).toMatchObject({
      bytes: 9,
      childPid: 77,
    });
    expect(releaseWorkspace(record.id, options, { bytes: 11 })).toMatchObject({ bytes: 11 });
    const reused = registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options);
    expect(reused.pid).toBeUndefined();
    expect(reused.childPid).toBeUndefined();
  });

  it('reports unregistered directories without deleting them', () => {
    const registered = path.join(base, 'workspaces', 'reg');
    const stray = path.join(base, 'worktrees', 'stray');
    const indexFile = path.join(base, 'git-indexes', 'sess-1', 'index');
    safeMkdir(registered, { recursive: true });
    safeMkdir(stray, { recursive: true });
    safeWriteFile(indexFile, 'idx');
    registerWorkspace({ path: registered, kind: 'scratch-dir', owner: {} }, options);
    registerWorkspace({ path: indexFile, kind: 'git-index', owner: {} }, options);
    expect(listUnregisteredWorkspaceDirs(options)).toEqual([stray]);
    expect(safeExistsSync(stray)).toBe(true);
  });

  it('rejects a ledger that violates the schema', () => {
    safeWriteFile(options.ledgerPath!, JSON.stringify([{ id: 'bad', path: 'x' }]));
    expect(() => listWorkspaces(options)).toThrow('Invalid catalog workspace-ledger');
  });

  it('refuses a snapshot-guarded delete when a pending reconcile was recorded in between', () => {
    const dir = path.join(base, 'git-indexes', 'race-pending');
    safeWriteFile(path.join(dir, 'index'), 'idx');
    const record = registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options);
    const released = releaseWorkspace(record.id, options)!;
    const snapshot = workspaceRecordSnapshot(released);
    expect(snapshot.hasPendingReconcile).toBe(false);
    // Another occupant's dispose records a pending reconcile in between.
    annotateWorkspace(record.id, { pendingReconcile: { repoRoot: base, fromSha: null } }, options);
    expect(() => deleteRegisteredWorkspace(record.id, options, { expect: snapshot })).toThrow(
      'WORKSPACE_CHANGED'
    );
    expect(safeExistsSync(dir)).toBe(true);
    expect(listWorkspaces(options)).toHaveLength(1);
  });

  it('refuses a snapshot-guarded delete when a child pid was recorded in between', () => {
    const dir = path.join(base, 'git-indexes', 'race-child');
    safeWriteFile(path.join(dir, 'index'), 'idx');
    const record = registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options);
    const released = releaseWorkspace(record.id, options)!;
    const snapshot = workspaceRecordSnapshot(released);
    annotateWorkspace(record.id, { childPid: 999, childStartedAt: 'child-999' }, options);
    expect(() => deleteRegisteredWorkspace(record.id, options, { expect: snapshot })).toThrow(
      'WORKSPACE_CHANGED'
    );
    expect(safeExistsSync(dir)).toBe(true);
  });
});

describe('describePendingReconcileAbandon', () => {
  it('returns null without a pending reconcile', () => {
    const record = registerWorkspace(
      { path: path.join(base, 'workspaces', 'none'), kind: 'scratch-dir', owner: {} },
      options
    );
    expect(describePendingReconcileAbandon(record)).toBeNull();
  });

  it('abandons immediately when the base commit no longer resolves', () => {
    const repo = path.join(base, 'repo');
    safeMkdir(repo, { recursive: true });
    git(repo, ['init', '-q']);
    const dir = path.join(base, 'git-indexes', 'gone');
    safeWriteFile(path.join(dir, 'index'), 'idx');
    const record = registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options);
    releaseWorkspace(record.id, options);
    const pendingRecord = annotateWorkspace(
      record.id,
      { pendingReconcile: { repoRoot: repo, fromSha: '0'.repeat(40) } },
      options
    )!;
    expect(describePendingReconcileAbandon(pendingRecord)).toMatch(/no longer resolves/);
  });

  it('keeps a resolvable base commit pending until it exceeds the maximum age', () => {
    const repo = path.join(base, 'repo');
    safeMkdir(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const sha = git(repo, ['rev-parse', 'HEAD']).trim();
    const dir = path.join(base, 'git-indexes', 'aging');
    safeWriteFile(path.join(dir, 'index'), 'idx');
    const record = registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options);
    const released = releaseWorkspace(record.id, options)!;
    const pendingRecord = annotateWorkspace(
      record.id,
      { pendingReconcile: { repoRoot: repo, fromSha: sha } },
      options
    )!;
    const releasedMs = Date.parse(released.releasedAt!);
    const maxAgeMs = 3 * 60 * 60 * 1000;
    expect(
      describePendingReconcileAbandon(pendingRecord, {
        maxAgeMs,
        now: () => releasedMs + maxAgeMs - 1,
      })
    ).toBeNull();
    expect(
      describePendingReconcileAbandon(pendingRecord, { maxAgeMs, now: () => releasedMs + maxAgeMs })
    ).toMatch(/still unresolved/);
  });

  it('never abandons on age while still live (no releasedAt yet)', () => {
    const dir = path.join(base, 'git-indexes', 'live-pending');
    safeWriteFile(path.join(dir, 'index'), 'idx');
    const record = registerWorkspace({ path: dir, kind: 'git-index', owner: {} }, options);
    const pendingRecord = annotateWorkspace(
      record.id,
      { pendingReconcile: { repoRoot: base, fromSha: null } },
      options
    )!;
    expect(
      describePendingReconcileAbandon(pendingRecord, { maxAgeMs: 1, now: () => Date.now() + 1e9 })
    ).toBeNull();
  });
});

describe('tenant-scoped visibility (SC-07)', () => {
  const missionId = `MSN-WS-VIS-${randomUUID().slice(0, 8).toUpperCase()}`;
  let missionDir: string;

  beforeEach(async () => {
    // A real tenant-partitioned mission dir so owner-scope resolves it;
    // mission dirs need the controller role to write.
    missionDir = pathResolver.missionDir(missionId, 'confidential', 'tenant-a');
    await withExecutionContextAsync('mission_controller', async () => {
      safeMkdir(missionDir, { recursive: true });
      safeWriteFile(
        path.join(missionDir, 'mission-state.json'),
        JSON.stringify({ mission_id: missionId, status: 'ACTIVE', tenant_slug: 'tenant-a' })
      );
    });
    clearOwnerScopeCache();
  });

  afterEach(async () => {
    clearOwnerScopeCache();
    await withExecutionContextAsync('mission_controller', async () => {
      if (safeExistsSync(missionDir)) {
        safeRmSync(missionDir, { recursive: true, force: true });
      }
    });
  });

  it("hides another tenant's mission-owned workspace from a bound viewer", () => {
    const dir = path.join(base, 'workspaces', 'mission-owned');
    safeMkdir(dir, { recursive: true });
    registerWorkspace(
      { path: dir, kind: 'scratch-dir', owner: { mission_id: missionId } },
      options
    );
    const unboundDir = path.join(base, 'workspaces', 'unbound');
    safeMkdir(unboundDir, { recursive: true });
    const unbound = registerWorkspace(
      { path: unboundDir, kind: 'scratch-dir', owner: {} },
      options
    );

    // Viewer bound to tenant-b: tenant-a's mission workspace is hidden,
    // unbound workspaces stay visible (system floor — not tenant data).
    vi.stubEnv('KYBERION_TENANT', 'tenant-b');
    let ids = listWorkspaces(options).map((r) => r.id);
    expect(ids).toEqual([unbound.id]);

    // Viewer bound to tenant-a sees both.
    vi.stubEnv('KYBERION_TENANT', 'tenant-a');
    clearOwnerScopeCache();
    ids = listWorkspaces(options).map((r) => r.id);
    expect(ids).toHaveLength(2);
  });
});
