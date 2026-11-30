import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExec, safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import {
  appendJournalEventLocked,
  controlPlaneNamespaceFor,
  setControlPlaneRuntimeRootForTests,
} from '../governance/cloudflare-os-journal.js';
import {
  assertMissionSandboxSettled,
  missionCheckpointState,
} from './mission-sandbox-settlement.js';

it('identifies a retained checkpoint, a partial rollback, and a complete rollback', () => {
  const dir = pathResolver.sharedTmp(`mission-sandbox-settlement/${randomUUID()}`);
  const journalRoot = `${dir}-journal`;
  safeMkdir(dir, { recursive: true });
  setControlPlaneRuntimeRootForTests(journalRoot);
  const git = (...args: string[]) => safeExec('git', args, { cwd: dir }).trim();
  const update = (file: string, bytes: string) => safeWriteFile(path.join(dir, file), bytes);
  const commit = (note: string) => {
    git('add', '.');
    git(
      '-c',
      'user.name=Sandbox test',
      '-c',
      'user.email=sandbox@example.invalid',
      'commit',
      '-m',
      note
    );
  };
  try {
    git('init');
    update('a.txt', 'before');
    update('b.txt', 'before');
    commit('base');
    update('a.txt', 'after');
    update('b.txt', 'after');
    commit('checkpoint');
    const checkpoint = git('rev-parse', 'HEAD');
    const mission = 'MSN-SANDBOX-TEST';
    const tenantSlug = 'sandbox-test';
    const namespace = controlPlaneNamespaceFor('held', { tenantSlug });
    const check = () =>
      assertMissionSandboxSettled(mission, dir, tenantSlug, [{ commit_hash: checkpoint }]);
    const append = (status: string) =>
      appendJournalEventLocked(
        namespace,
        0,
        {
          kind: 'held',
          records: [
            {
              id: 'effect-1',
              missionId: mission,
              tenantSlug,
              sandboxCheckpoint: checkpoint,
              status,
            },
          ],
        },
        () => undefined
      );
    append('approved');
    expect(check).toThrow(/SANDBOX_SETTLEMENT_PENDING/);
    append('applied');
    expect(check).not.toThrow();
    expect(missionCheckpointState(dir, checkpoint)).toBe('retained');
    update('a.txt', 'before');
    expect(missionCheckpointState(dir, checkpoint)).toBe('unknown');
    commit('partial rollback');
    expect(missionCheckpointState(dir, checkpoint)).toBe('unknown');
    update('b.txt', 'before');
    update('unrelated.txt', 'independent change');
    commit('complete rollback');
    expect(missionCheckpointState(dir, checkpoint)).toBe('reverted');
    expect(check).toThrow(/SANDBOX_SETTLEMENT_PENDING/);
    append('cancelled');
    expect(check).not.toThrow();
  } finally {
    setControlPlaneRuntimeRootForTests(undefined);
    safeRmSync(dir, { recursive: true, force: true });
    safeRmSync(journalRoot, { recursive: true, force: true });
  }
});
