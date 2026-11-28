import { createHash } from 'node:crypto';
import { loadArtifactRecord } from '@agent/core/artifact-record';
import { currentScope } from '@agent/core/scope-context';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFileSnapshot } from '@agent/core/secure-io';
import { scopedCompletionFeedback } from './scoped-completion-feedback.js';

const MAX_VERIFIED_ARTIFACT_BYTES = 64 * 1024 * 1024;

export function scopedArtifactFeedback(id: string, outcome?: string, expectedRevision?: string) {
  const selected = currentScope();
  const unavailable = () =>
    new Error('[ARTIFACT_RESULT_UNAVAILABLE] No verified artifact result in the selected scope');
  const record = loadArtifactRecord(id);
  if (
    !record ||
    record.storage_class !== 'artifact_store' ||
    !record.path ||
    selected.tier === 'personal' ||
    record.metadata?.tier !== selected.tier ||
    record.tenant_slug !== selected.tenant_slug ||
    record.organization_id !== selected.organization_id ||
    record.project_id !== selected.project_id ||
    record.mission_id !== selected.mission_id ||
    record.task_session_id !== selected.session_id ||
    selected.task_id
  )
    throw unavailable();
  const revision = record.metadata.content_sha256;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)) throw unavailable();
  if (outcome && expectedRevision !== revision)
    throw new Error('[ARTIFACT_RESULT_CHANGED] Reload the artifact result before evaluating');
  const file = pathResolver.rootResolve(record.path);
  try {
    if (
      createHash('sha256')
        .update(safeReadFileSnapshot(file, MAX_VERIFIED_ARTIFACT_BYTES))
        .digest('hex') !== revision
    )
      throw unavailable();
  } catch {
    throw unavailable();
  }
  return {
    artifact_id: id,
    revision,
    ...scopedCompletionFeedback({
      terminal: true,
      kind: 'artifact',
      id,
      revision,
      scope: selected,
      outcome,
      argv: ['pnpm', 'kyberion', 'artifact', 'result', id, '--revision', revision],
    }),
  };
}
