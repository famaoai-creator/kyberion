import { createHash } from 'node:crypto';
import { safeReadFileSnapshot } from '@agent/core/secure-io';
import { scopedCompletionFeedback } from './scoped-completion-feedback.js';
import { resolveScopedArtifactLocator } from './scoped-artifact-locator.js';

const MAX_VERIFIED_ARTIFACT_BYTES = 64 * 1024 * 1024;

export function scopedArtifactFeedback(id: string, outcome?: string, expectedRevision?: string) {
  const unavailable = () =>
    new Error('[ARTIFACT_RESULT_UNAVAILABLE] No verified artifact result in the selected scope');
  const { file, metadata, scope } = resolveScopedArtifactLocator(id);
  const revision = metadata.content_sha256;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)) throw unavailable();
  if (outcome && expectedRevision !== revision)
    throw new Error('[ARTIFACT_RESULT_CHANGED] Reload the artifact result before evaluating');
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
      scope,
      outcome,
      argv: ['pnpm', 'kyberion', 'artifact', 'result', id, '--revision', revision],
    }),
  };
}
