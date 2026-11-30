import { beforeEach, describe, expect, it, vi } from 'vitest';
import { respondToPhaseGateProposal } from './phase-gate-proposal';

const h = vi.hoisted(() => ({
  create: vi.fn(),
  visible: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('@agent/core/workforce/work-coordination', () => ({
  createWorkItemIfAbsent: h.create,
  getWorkItem: () => ({
    project_id: 'PRJ-A',
    context: { tenant_slug: 'acme', organization_id: 'ORG-A' },
  }),
  isProjectPhaseWorkItem: () => true,
}));
vi.mock('@agent/core/workforce/work-visibility', () => ({
  workItemVisibleToViewer: h.visible,
}));
vi.mock('@agent/core/surface/surface-operation-registry', () => ({
  invalidateWorkspaceGraphCache: h.invalidate,
}));
vi.mock('../../../../lib/ops/ops-viewer', () => ({
  strictViewerScopeOrganizationIds: () => ['ORG-A'],
  strictViewerScopeProjectIds: () => ['PRJ-A'],
  withViewerExecutionContext: (_viewer: unknown, run: () => unknown) => run(),
}));

type Input = Parameters<typeof respondToPhaseGateProposal>[0];
function request(): Input {
  return {
    action: 'create_track_seed',
    project: {
      project_id: 'PRJ-A',
      status: 'active',
      tier: 'confidential',
      tenant_slug: 'acme',
      organization_id: 'ORG-A',
      name: 'Project',
      summary: 'Prepare launch',
    },
    track: {
      track_id: 'TRK-A',
      project_id: 'PRJ-A',
      status: 'active',
      tier: 'confidential',
      tenant_slug: 'acme',
      name: 'Launch',
      summary: 'Prepare launch',
      track_type: 'release',
      lifecycle_model: 'sdlc',
    },
    readiness: {
      track_id: 'TRK-A',
      ready_gate_count: 0,
      total_gate_count: 1,
      ready: false,
      next_required_artifacts: [{ artifact_id: 'requirements-definition' }],
      gates: [{
        gate_id: 'define',
        phase: 'define',
        required_artifacts: ['requirements-definition'],
        present_artifacts: [],
        missing_artifacts: ['requirements-definition'],
        ready: false,
      }],
    },
    proposal: {
      artifact_id: 'requirements-definition',
      target_path: 'tracks/TRK-A/requirements-definition.md',
      proposed_work_item: {
        itemId: 'phase-gate:stable',
        parentItemId: 'project-phase:PRJ-A:TRK-A',
        title: 'Prepare requirements',
        description: 'Document release requirements',
      },
    } as Input['proposal'],
    viewer: {} as Input['viewer'],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.visible.mockReturnValue(true);
  h.create.mockReturnValue({ item_id: 'phase-gate:stable' });
});

describe('Phase gate work confirmation', () => {
  it('previews without a write and commits the same scoped item on retry', async () => {
    const input = request();
    const preview = await respondToPhaseGateProposal(input).json();
    expect(h.create).not.toHaveBeenCalled();
    expect(preview.proposal_digest).toMatch(/^[a-f0-9]{64}$/u);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const applied = respondToPhaseGateProposal({
        ...input,
        expectedDigest: preview.proposal_digest,
      });
      expect(await applied.json()).toMatchObject({ work_item_id: 'phase-gate:stable' });
    }
    expect(h.create.mock.calls[0]).toEqual(h.create.mock.calls[1]);
    expect(h.create).toHaveBeenCalledWith(
      expect.objectContaining({
        parentItemId: 'project-phase:PRJ-A:TRK-A',
        itemId: 'phase-gate:stable',
      })
    );
    expect(h.invalidate).toHaveBeenCalledTimes(2);
  });

  it('refuses stale confirmation and denied custody before any write', async () => {
    const input = request();
    const preview = await respondToPhaseGateProposal(input).json();
    const confirmation = { ...input, expectedDigest: preview.proposal_digest };
    input.track.gate_profile_id = 'changed';
    expect(respondToPhaseGateProposal(confirmation).status).toBe(409);
    delete input.track.gate_profile_id;
    input.readiness.gates[0]!.present_artifacts.push('late-evidence');
    expect(respondToPhaseGateProposal(confirmation).status).toBe(409);
    h.visible.mockReturnValue(false);
    expect(respondToPhaseGateProposal(confirmation).status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });
});
