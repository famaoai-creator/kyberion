import { loadArtifactRecord } from '@agent/core/artifact-record';
import { currentScope } from '@agent/core/scope-context';
import { pathResolver } from '@agent/core/path-resolver';

export function resolveScopedArtifactLocator(id: string) {
  const scope = currentScope();
  const record = loadArtifactRecord(id);
  if (
    !record ||
    record.storage_class !== 'artifact_store' ||
    !record.path ||
    scope.tier === 'personal' ||
    record.metadata?.tier !== scope.tier ||
    record.tenant_slug !== scope.tenant_slug ||
    record.organization_id !== scope.organization_id ||
    record.project_id !== scope.project_id ||
    record.mission_id !== scope.mission_id ||
    record.task_session_id !== scope.session_id ||
    scope.task_id
  ) {
    throw new Error(
      '[ARTIFACT_RESULT_UNAVAILABLE] No verified artifact result in the selected scope'
    );
  }
  return { file: pathResolver.rootResolve(record.path), metadata: record.metadata, scope };
}
