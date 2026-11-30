import { assertSandboxEffectSettled } from '../governance/cloudflare-os-control-plane-state.js';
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
    missionCheckpointState(missionDir, effect.sandboxCheckpoint) !== 'retained'
  ) {
    throw new Error(
      '[SANDBOX_CHECKPOINT_UNAVAILABLE] Held effect requires a retained registered mission checkpoint'
    );
  }
}

export function missionCheckpointState(
  missionDir: string,
  checkpoint: string
): 'retained' | 'reverted' | 'unknown' {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(checkpoint)) return 'unknown';
  const git = (args: string[]) => safeExecResult('git', args, { cwd: missionDir });
  const before = `${checkpoint}^1`;
  const changed = git(['diff', '--name-only', '--no-renames', '-z', before, checkpoint, '--']);
  if (changed.status !== 0 || !changed.stdout) return 'unknown';
  const paths = changed.stdout
    .split('\0')
    .filter(Boolean)
    .map((file) => `:(literal)${file}`);
  const worktree = git(['status', '--porcelain', '--untracked-files=all', '--', ...paths]);
  if (worktree.status !== 0 || worktree.stdout) return 'unknown';
  const retained = git(['diff', '--quiet', checkpoint, 'HEAD', '--', ...paths]);
  if (retained.status === 0) return 'retained';
  if (retained.status !== 1) return 'unknown';
  const reverted = git(['diff', '--quiet', before, 'HEAD', '--', ...paths]);
  return reverted.status === 0 ? 'reverted' : 'unknown';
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
      controlPlaneJournalPath(controlPlaneNamespaceFor('held', { tenantSlug, tier }).dir)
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
