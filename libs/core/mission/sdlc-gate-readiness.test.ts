import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import {
  safeExistsSync,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeMkdir,
} from '../secure-io.js';
import {
  buildTrackGateReadinessSummary,
  buildTrackGateReadinessSummaries,
  buildTrackNextWorkProposal,
  materializeTrackArtifactSkeleton,
} from './sdlc-gate-readiness.js';

describe('sdlc-gate-readiness', () => {
  const symlinkRoot = pathResolver.active('projects/test-sdlc-skeleton-link');
  const externalRoot = pathResolver.sharedTmp('sdlc-skeleton-external');

  beforeEach(() => {
    process.env.MISSION_ROLE = 'mission_controller';
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.KYBERION_SUDO = 'true';
    safeRmSync(pathResolver.active('projects/test-sdlc-skeleton'), {
      recursive: true,
      force: true,
    });
    safeRmSync(symlinkRoot, { recursive: true, force: true });
    safeRmSync(externalRoot, { recursive: true, force: true });
  });

  afterEach(() => {
    safeRmSync(symlinkRoot, { recursive: true, force: true });
    safeRmSync(externalRoot, { recursive: true, force: true });
  });

  it('honors a registered profile and resolves legacy policy labels by lifecycle', () => {
    const track = {
      track_id: 'TRK-INCIDENT',
      project_id: 'PRJ-INCIDENT',
      name: 'Incident',
      summary: 'Contain and remediate',
      status: 'active',
      track_type: 'incident',
      lifecycle_model: 'incident_response',
      tier: 'public',
    } as const;
    const readiness = (gate_profile_id?: string) =>
      buildTrackGateReadinessSummary({ track: { ...track, gate_profile_id }, artifacts: [] });
    expect(readiness('incident').current_gate_id).toBe('gate-incident-severity');
    expect(readiness('strict').current_gate_id).toBe('gate-incident-severity');
    expect(readiness('sdlc').current_gate_id).toBe('gate-requirements-baseline');
    expect(readiness('unregistered')).toMatchObject({
      current_gate_id: 'gate-profile-unavailable',
      ready: false,
      next_required_artifacts: [],
    });
    expect(
      buildTrackGateReadinessSummaries({
        tracks: [track, { ...track, track_id: 'TRK-EXPLICIT-SDLC', gate_profile_id: 'sdlc' }],
        artifacts: [],
      }).map((entry) => entry.current_gate_id)
    ).toEqual(['gate-incident-severity', 'gate-requirements-baseline']);
  });

  it('marks the current gate from missing required artifacts', () => {
    const summary = buildTrackGateReadinessSummary({
      track: {
        track_id: 'TRK-SDLC-1',
        project_id: 'PRJ-SDLC-1',
        name: 'Primary Delivery',
        summary: 'Main delivery lane',
        status: 'active',
        track_type: 'delivery',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      artifacts: [
        {
          artifact_id: 'ART-REQ-1',
          project_id: 'PRJ-SDLC-1',
          track_id: 'TRK-SDLC-1',
          kind: 'requirements-definition',
          storage_class: 'repo',
        },
        {
          artifact_id: 'ART-RTM-1',
          project_id: 'PRJ-SDLC-1',
          track_id: 'TRK-SDLC-1',
          kind: 'requirements-traceability-matrix',
          storage_class: 'repo',
        },
      ],
    });

    expect(summary.total_gate_count).toBeGreaterThan(0);
    expect(summary.current_gate_id).toBe('gate-requirements-baseline');
    expect(summary.current_phase).toBe('define');
    expect(summary.gates[0]?.present_artifacts).toEqual([
      'requirements-definition',
      'requirements-traceability-matrix',
    ]);
    expect(summary.next_required_artifacts[0]?.artifact_id).toBe('slo-sli-definition');
    expect(summary.next_required_artifacts[0]?.template_ref).toBe(
      'knowledge/public/templates/blueprints/slo-sli-definition.md'
    );
  });

  it('creates a deterministic next-work proposal from missing artifacts', () => {
    const readiness = buildTrackGateReadinessSummary({
      track: {
        track_id: 'TRK-SDLC-2',
        project_id: 'PRJ-SDLC-2',
        name: 'Release 2',
        summary: 'Release lane',
        status: 'active',
        track_type: 'release',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      artifacts: [],
    });

    const request: Parameters<typeof buildTrackNextWorkProposal>[0] = {
      project: {
        project_id: 'PRJ-SDLC-2',
        name: 'Payments Modernization',
        summary: 'Project',
        status: 'active',
        tier: 'public',
        plan: {
          start_date: '2026-12-01',
          end_date: '2026-12-31',
          milestones: [],
          budget: { currency: 'JPY', amount_minor: 1000 },
          resources: { member_ids: [], nhi_ids: [], max_parallel: 1 },
        },
      },
      track: {
        track_id: 'TRK-SDLC-2',
        project_id: 'PRJ-SDLC-2',
        name: 'Release 2',
        summary: 'Release lane',
        status: 'active',
        track_type: 'release',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      readiness,
    };
    const proposal = buildTrackNextWorkProposal(request);

    expect(proposal?.proposed_work_item).toMatchObject({
      parentItemId: 'project-phase:PRJ-SDLC-2:TRK-SDLC-2',
      context: { project_id: 'PRJ-SDLC-2', work_shape: 'solution_project' },
    });
    expect(proposal?.seed_id).toBe('MSD-TRK-SDLC-2-REQUIREMENTS-DEFINITION');
    expect(proposal?.target_path).toBe('tracks/TRK-SDLC-2/02_define/requirements-definition.md');
    expect(proposal?.work_loop.context?.track_id).toBe('TRK-SDLC-2');
    expect(proposal?.work_loop.outcome_design?.outcome_ids).toEqual(['requirements-definition']);
    const delivery = {
      ...request,
      track: { ...request.track, required_deliverable_ids: ['DEL-RELEASE'] },
      project: {
        ...request.project,
        deliverables: [{
          deliverable_id: 'DEL-RELEASE',
          accepting_actor_id: 'user:owner',
          outcome: {
            outcome_id: 'OUT-RELEASE',
            requested_result: 'Verify the release report',
            deliverable_kind: 'report' as const,
            success_criteria: ['Report covers the release'],
            expected_artifacts: [],
            evidence_required: true,
            verification_method: 'human_acceptance' as const,
          },
        }],
      },
      readiness: { ...readiness, missing_deliverable_ids: ['DEL-RELEASE'], next_required_artifacts: [] },
    };
    const candidate = buildTrackNextWorkProposal(delivery);
    expect(candidate).toMatchObject({
      deliverable_id: 'DEL-RELEASE',
      target_path: '',
      proposed_work_item: {
        parentItemId: 'project-phase:PRJ-SDLC-2:TRK-SDLC-2',
        metadata: { deliverable_id: 'DEL-RELEASE', acceptance_criteria: ['Report covers the release'] },
      },
    });
    expect(buildTrackNextWorkProposal(delivery)?.proposed_work_item?.itemId)
      .toBe(candidate?.proposed_work_item?.itemId);
    expect(buildTrackNextWorkProposal({
      ...delivery,
      readiness: { ...delivery.readiness, missing_deliverable_ids: [] },
      artifactId: 'DEL-RELEASE',
    })).toBeNull();
  });

  it('materializes a blueprint skeleton into the governed project root', () => {
    const readiness = buildTrackGateReadinessSummary({
      track: {
        track_id: 'TRK-SDLC-3',
        project_id: 'PRJ-SDLC-3',
        name: 'Release 3',
        summary: 'Release lane',
        status: 'active',
        track_type: 'release',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      artifacts: [],
    });

    const proposal = buildTrackNextWorkProposal({
      project: {
        project_id: 'PRJ-SDLC-3',
        name: 'Payments Modernization',
        summary: 'Project',
        status: 'active',
        tier: 'public',
      },
      track: {
        track_id: 'TRK-SDLC-3',
        project_id: 'PRJ-SDLC-3',
        name: 'Release 3',
        summary: 'Release lane',
        status: 'active',
        track_type: 'release',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      readiness,
    });

    const logicalPath = materializeTrackArtifactSkeleton({
      projectRootPath: 'active/projects/test-sdlc-skeleton',
      proposal: proposal!,
    });
    const resolvedPath = pathResolver.resolve(`active/projects/test-sdlc-skeleton/${logicalPath}`);
    expect(logicalPath).toBe('tracks/TRK-SDLC-3/02_define/requirements-definition.md');
    expect(safeExistsSync(resolvedPath)).toBe(true);
    expect(String(safeReadFile(resolvedPath, { encoding: 'utf8' }) || '')).toContain(
      'Instantiated from knowledge/public/templates/blueprints/requirements-definition.md'
    );
  });

  it('rejects a project root that is replaced by a symlink', () => {
    const readiness = buildTrackGateReadinessSummary({
      track: {
        track_id: 'TRK-SDLC-4',
        project_id: 'PRJ-SDLC-4',
        name: 'Release 4',
        summary: 'Release lane',
        status: 'active',
        track_type: 'release',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      artifacts: [],
    });
    const proposal = buildTrackNextWorkProposal({
      project: {
        project_id: 'PRJ-SDLC-4',
        name: 'Payments Modernization',
        summary: 'Project',
        status: 'active',
        tier: 'public',
      },
      track: {
        track_id: 'TRK-SDLC-4',
        project_id: 'PRJ-SDLC-4',
        name: 'Release 4',
        summary: 'Release lane',
        status: 'active',
        track_type: 'release',
        lifecycle_model: 'sdlc',
        tier: 'public',
      },
      readiness,
    });
    safeMkdir(externalRoot, { recursive: true });
    safeSymlinkSync(externalRoot, symlinkRoot, 'dir');

    expect(() =>
      materializeTrackArtifactSkeleton({
        projectRootPath: symlinkRoot,
        proposal: proposal!,
      })
    ).toThrow(/RESOURCE_PATH_SYMLINK/);
  });
});
