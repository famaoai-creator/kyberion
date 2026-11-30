import {
  assertSandboxEffectSettled,
  type SandboxCheckpointFiles,
} from '../governance/cloudflare-os-control-plane-state.js';
import {
  controlPlaneJournalPath,
  controlPlaneNamespaceFor,
  type ControlPlaneJournalEvent,
} from '../governance/cloudflare-os-journal.js';
import { streamJsonLines } from '../storage/jsonl-read.js';
import { STORAGE_DATA_TIERS } from '../storage-layout.js';
import { safeExecResult } from '../secure-io.js';
import { findMissionPath } from '../path-resolver.js';
import { loadState } from './mission-state.js';

export function assertCurrentMissionCheckpoint(effect: {
  missionId: string;
  taskId?: string;
  tenantSlug?: string;
  sandboxCheckpoint?: string;
}): void {
  if (!effect.sandboxCheckpoint) return;
  const state = loadState(effect.missionId);
  const missionDir = findMissionPath(effect.missionId);
  const registered = state?.git?.checkpoints.some(
    (checkpoint) =>
      checkpoint.commit_hash === effect.sandboxCheckpoint &&
      (!effect.taskId || checkpoint.task_id === effect.taskId)
  );
  if (
    !missionDir ||
    !state ||
    state.tenant_slug !== effect.tenantSlug ||
    !registered ||
    !['retained', 'unchanged'].includes(
      missionCheckpointState(missionDir, effect.sandboxCheckpoint)
    )
  ) {
    throw new Error(
      '[SANDBOX_CHECKPOINT_UNAVAILABLE] Held effect requires a retained registered mission checkpoint'
    );
  }
}

/**
 * Classify the checkpoint's changed paths against the mission HEAD.
 * Later commits may keep editing those paths: a checkpoint stays retained
 * until any of its paths returns to the pre-checkpoint content. Every path
 * back at that content is a complete rollback; some but not all is partial.
 */
export function missionCheckpointState(
  missionDir: string,
  checkpoint: string
): SandboxCheckpointFiles {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(checkpoint)) return 'unknown';
  const git = (args: string[], input?: string) =>
    safeExecResult('git', args, { cwd: missionDir, ...(input !== undefined ? { input } : {}) });
  // A root checkpoint is compared with the empty tree of the repository's hash format.
  const parent = git(['rev-parse', '--verify', '--quiet', `${checkpoint}^1`]);
  const emptyTree =
    parent.status === 0 ? undefined : git(['hash-object', '-t', 'tree', '--stdin'], '');
  if (emptyTree && emptyTree.status !== 0) return 'unknown';
  const before = (parent.status === 0 ? parent.stdout : emptyTree!.stdout).trim();
  const changed = git(['diff', '--name-only', '--no-renames', '-z', before, checkpoint, '--']);
  if (changed.status !== 0) return 'unknown';
  const files = changed.stdout.split('\0').filter(Boolean);
  // Retention needs the checkpoint in HEAD's history; a rollback may also reset past it.
  const inHistory = git(['merge-base', '--is-ancestor', checkpoint, 'HEAD']).status === 0;
  if (!files.length) return inHistory ? 'unchanged' : 'unknown';
  const paths = files.map((file) => `:(literal)${file}`);
  const worktree = git(['status', '--porcelain', '--untracked-files=all', '--', ...paths]);
  if (worktree.status !== 0 || worktree.stdout) return 'unknown';
  const differsFromBefore = git([
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    before,
    'HEAD',
    '--',
    ...paths,
  ]);
  if (differsFromBefore.status !== 0) return 'unknown';
  const kept = new Set(differsFromBefore.stdout.split('\0').filter(Boolean));
  const rolledBack = files.filter((file) => !kept.has(file)).length;
  if (rolledBack === 0) return inHistory ? 'retained' : 'unknown';
  return rolledBack === files.length ? 'reverted' : 'unknown';
}

export function assertMissionSandboxSettled(
  missionId: string,
  missionDir: string,
  tenantSlug: string | undefined,
  checkpoints: readonly { commit_hash: string }[]
): void {
  const registered = new Set(checkpoints.map((checkpoint) => checkpoint.commit_hash));
  const journals = new Set(
    STORAGE_DATA_TIERS.map((tier) =>
      controlPlaneJournalPath(controlPlaneNamespaceFor('held', { tenantSlug, tier }, null).dir)
    )
  );
  for (const journal of journals) {
    const effects = new Map<string, Record<string, unknown>>();
    for (const event of streamJsonLines<ControlPlaneJournalEvent>(journal, {
      onMalformed: 'throw',
    })) {
      if (event.kind !== 'held') continue;
      for (const record of event.records) {
        if (typeof record.id !== 'string')
          throw new Error('[SANDBOX_SETTLEMENT_PENDING] Held effect identity is invalid');
        if (event.op === 'delete') effects.delete(record.id);
        else if (record.missionId === missionId && record.tenantSlug === tenantSlug)
          effects.set(record.id, record);
      }
    }
    for (const effect of effects.values()) {
      if (effect.missionId !== missionId || effect.tenantSlug !== tenantSlug) continue;
      const checkpoint = effect.sandboxCheckpoint;
      if (checkpoint === undefined) continue;
      const state =
        typeof checkpoint === 'string' && registered.has(checkpoint)
          ? missionCheckpointState(missionDir, checkpoint)
          : 'unknown';
      assertSandboxEffectSettled(effect, state);
    }
  }
}
