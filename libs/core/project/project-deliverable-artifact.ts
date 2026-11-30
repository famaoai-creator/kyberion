import { createHash } from 'node:crypto';
import { safeReadFileSnapshot } from '../secure-io.js';
import type { ArtifactRecord } from '../workforce/artifact-record.js';
import { loadArtifactRecord } from '../workforce/artifact-record.js';
import { recordTierOf } from './project-mission-index.js';
import { ProjectDeliverableDecisionError } from './project-deliverable.js';
import type { ProjectRecord } from './project-registry.js';

export function resolveProjectDeliverableArtifact(
  ref: string,
  scope: Pick<ProjectRecord, 'project_id' | 'tier' | 'tenant_slug' | 'organization_id'>
) {
  const id = /^artifact:([A-Za-z0-9_-]+)$/u.exec(ref)?.[1];
  if (!id)
    throw new ProjectDeliverableDecisionError(
      'requirements',
      'Invalid registered artifact reference'
    );
  const artifact = loadArtifactRecord(id);
  if (
    !artifact ||
    artifact.artifact_id !== id ||
    artifact.storage_class === 'tmp' ||
    recordTierOf(artifact) !== scope.tier ||
    artifact.project_id !== scope.project_id ||
    artifact.organization_id !== scope.organization_id ||
    artifact.tenant_slug !== scope.tenant_slug
  ) {
    throw new ProjectDeliverableDecisionError(
      'requirements',
      'Artifact unavailable in this project scope'
    );
  }
  return artifact;
}

export interface DeliverableArtifactVersion {
  artifact_ref: string;
  record_sha256: string;
  content_sha256?: string;
}

export function snapshotDeliverableArtifact(
  artifactRef: string,
  artifact: ArtifactRecord
): DeliverableArtifactVersion {
  return {
    artifact_ref: artifactRef,
    record_sha256: createHash('sha256')
      .update(
        JSON.stringify([
          artifact.artifact_id,
          artifact.kind,
          artifact.storage_class,
          artifact.path ?? null,
          artifact.external_ref ?? null,
          artifact.mission_id ?? null,
        ])
      )
      .digest('hex'),
    ...(artifact.path
      ? {
          content_sha256: createHash('sha256')
            .update(safeReadFileSnapshot(artifact.path, 64 * 1024 * 1024))
            .digest('hex'),
        }
      : {}),
  };
}
