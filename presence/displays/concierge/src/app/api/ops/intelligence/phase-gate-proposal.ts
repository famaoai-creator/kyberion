import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { nowIso } from '@agent/core/foundation';
import type { TrackGateReadinessSummary, TrackNextWorkProposal } from '@agent/core/sdlc-gate-readiness';
import type { ProjectRecord } from '@agent/core/project/project-registry';
import type { ProjectTrackRecord } from '@agent/core/project/project-track-registry';
import {
  createWorkItemIfAbsent,
  getWorkItem,
  isProjectPhaseWorkItem,
} from '@agent/core/workforce/work-coordination';
import { workItemVisibleToViewer } from '@agent/core/workforce/work-visibility';
import { invalidateWorkspaceGraphCache } from '@agent/core/surface/surface-operation-registry';
import {
  strictViewerScopeOrganizationIds,
  strictViewerScopeProjectIds,
  withViewerExecutionContext,
  type ViewerContext,
} from '../../../../lib/ops/ops-viewer';

export function respondToPhaseGateProposal(input: {
  action: string;
  project: ProjectRecord;
  track: ProjectTrackRecord;
  proposal: TrackNextWorkProposal;
  readiness: TrackGateReadinessSummary;
  expectedDigest?: string;
  viewer: ViewerContext;
}): NextResponse {
  const { action, project, track, proposal, readiness, expectedDigest, viewer } = input;
  const candidate = proposal.proposed_work_item;
  if (
    !candidate?.itemId ||
    !candidate.parentItemId ||
    track.project_id !== project.project_id ||
    track.tenant_slug !== project.tenant_slug ||
    track.tier !== project.tier ||
    readiness.track_id !== track.track_id ||
    project.status !== 'active' ||
    track.status !== 'active'
  )
    return NextResponse.json(
      { error: 'The Project or Phase cannot accept new gate work' },
      { status: 409 }
    );
  const parent = withViewerExecutionContext(viewer, () => getWorkItem(candidate.parentItemId!));
  if (
    !parent ||
    !isProjectPhaseWorkItem(parent) ||
    parent.project_id !== project.project_id ||
    parent.context?.tenant_slug !== project.tenant_slug ||
    parent.context?.organization_id !== project.organization_id ||
    !workItemVisibleToViewer(parent, {
      ...viewer,
      organizationIds: strictViewerScopeOrganizationIds(viewer),
      projectIds: strictViewerScopeProjectIds(viewer),
    })
  )
    return NextResponse.json(
      { error: 'Phase work is unavailable in the viewer scope' },
      { status: 403 }
    );

  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        candidate,
        proposal.artifact_id,
        project.deliverables?.find((entry) => entry.deliverable_id === proposal.deliverable_id),
        proposal.target_path,
        proposal.template_ref,
        track.lifecycle_model,
        track.gate_profile_id,
        track.required_deliverable_ids,
        readiness.gates,
      ])
    )
    .digest('hex');
  if (expectedDigest === undefined) {
    return NextResponse.json({
      status: 'ok',
      action,
      proposal_digest: digest,
      artifact_id: proposal.artifact_id,
      proposed_work_item: { title: candidate.title, description: candidate.description },
      ts: nowIso(),
    });
  }
  if (expectedDigest !== digest)
    return NextResponse.json(
      { error: 'Gate work changed. Review the updated proposal.' },
      { status: 409 }
    );

  const itemId = candidate.itemId;
  const item = withViewerExecutionContext(viewer, () =>
    createWorkItemIfAbsent({ ...candidate, itemId, sourceRef: itemId })
  );
  invalidateWorkspaceGraphCache();
  return NextResponse.json({ status: 'ok', action, work_item_id: item.item_id, ts: nowIso() });
}
