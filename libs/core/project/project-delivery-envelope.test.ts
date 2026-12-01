import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertProjectDeliveryResourcesCurrent,
  issueProjectDeliveryEnvelope,
} from './project-delivery-envelope.js';
import {
  assertFactoryProjectGrantCurrent,
  verifyFactoryEnvelopeIntegrity,
} from '../governance/factory-delivery-envelope.js';

const { resolve, readProject, readPhase } = vi.hoisted(() => ({
  resolve: vi.fn(),
  readProject: vi.fn(),
  readPhase: vi.fn(),
}));
vi.mock('./project-registry.js', () => ({ loadProjectRecord: readProject }));
vi.mock('./project-track-registry.js', () => ({ loadProjectTrackRecord: readPhase }));
vi.mock('../governance/grant-resolver.js', () => ({ resolveStandingGrant: resolve }));

type Input = Parameters<typeof issueProjectDeliveryEnvelope>[0];
const input: Input = {
  project: {
    project_id: 'PRJ-DELIVERY',
    name: 'Delivery',
    summary: 'Release the approved changes',
    status: 'active',
    tier: 'confidential',
    tenant_slug: 'acme',
    organization_id: 'ORG-ACME',
    plan: {
      start_date: '2026-11-01',
      end_date: '2026-11-30',
      milestones: [],
      resources: { member_ids: [], nhi_ids: ['agent:delivery'], max_parallel: 1 },
      budget: { currency: 'JPY', amount_minor: 1000 },
    },
    deliverables: [
      {
        deliverable_id: 'release',
        accepting_actor_id: 'user:owner',
        source_edit_paths: ['libs/core/release.ts'],
      },
      {
        deliverable_id: 'followup',
        accepting_actor_id: 'user:owner',
        source_edit_paths: ['libs/core/followup.ts'],
      },
    ] as Input['project']['deliverables'],
  },
  mission: {
    mission_id: 'MSN-DELIVERY',
    tier: 'confidential',
    tenant_slug: 'acme',
    organization_id: 'ORG-ACME',
    relationships: {
      project: { project_id: 'PRJ-DELIVERY' },
      track: { track_id: 'TRK-RELEASE' },
    },
  } as Input['mission'],
  phase: {
    track_id: 'TRK-RELEASE',
    project_id: 'PRJ-DELIVERY',
    name: 'Release',
    summary: 'Release review',
    tier: 'confidential',
    tenant_slug: 'acme',
    status: 'active',
    track_type: 'release',
    lifecycle_model: 'sdlc',
  },
  deliverableIds: ['release'],
  grantId: 'GRT-DELIVERY',
  principalId: 'agent:delivery',
  developmentBranch: 'agent/factory-release',
  mergeMode: 'auto_low_risk',
};

beforeEach(() => {
  resolve.mockReset();
  resolve.mockReturnValue({ allowed: true, grant_id: input.grantId });
});

describe('Project delivery envelope compiler', () => {
  it('issues exact approved Deliverable paths and caps release merge mode', () => {
    const envelope = issueProjectDeliveryEnvelope(input);
    expect(envelope.allowed_paths).toEqual(['libs/core/release.ts']);
    expect(envelope.merge_mode).toBe('veto_window');
    expect(verifyFactoryEnvelopeIntegrity(envelope)).toBe(true);
    expect(resolve).toHaveBeenCalledWith('factory.project_delivery', {
      tenant_slug: 'acme',
      project_delivery: {
        grant_id: 'GRT-DELIVERY',
        organization_id: 'ORG-ACME',
        project_id: 'PRJ-DELIVERY',
        principal_id: 'agent:delivery',
        phase_id: 'TRK-RELEASE',
        paths: ['libs/core/release.ts'],
      },
    });
  });

  it('stops a live turn after the Project resource or Phase policy changes', () => {
    readProject.mockReturnValue(input.project);
    readPhase.mockReturnValue(input.phase);
    const envelope = issueProjectDeliveryEnvelope(input);
    const now = new Date('2026-11-15T12:00:00Z');
    expect(() => assertProjectDeliveryResourcesCurrent(envelope, now)).not.toThrow();
    expect(() => assertProjectDeliveryResourcesCurrent(envelope, new Date('2026-12-01'))).toThrow(
      /schedule/
    );
    readPhase.mockReturnValue({ ...input.phase, status: 'paused' });
    expect(() => assertProjectDeliveryResourcesCurrent(envelope, now)).toThrow(/current Phase/);
    readPhase.mockReturnValue({ ...input.phase, track_type: 'compliance' });
    expect(() => assertProjectDeliveryResourcesCurrent(envelope, now)).toThrow(/merge policy/);
    readProject.mockReturnValue({
      ...input.project,
      plan: { ...input.project.plan, resources: { ...input.project.plan!.resources, nhi_ids: [] } },
    });
    expect(() => assertProjectDeliveryResourcesCurrent(envelope, now)).toThrow(/resource plan/);
  });

  it('revalidates an already issued envelope against revocation and replacement Grants', () => {
    const envelope = issueProjectDeliveryEnvelope(input);
    resolve.mockReturnValue({ allowed: false, reason: 'Grant revoked' });
    expect(() => assertFactoryProjectGrantCurrent(envelope)).toThrow('Grant revoked');
    resolve.mockReturnValue({ allowed: true, grant_id: 'GRT-REPLACEMENT' });
    expect(() => assertFactoryProjectGrantCurrent(envelope)).toThrow(/no longer active/);
  });

  it('denies unsupported items, scope drift and inactive Grants', () => {
    expect(() => issueProjectDeliveryEnvelope({ ...input, deliverableIds: ['unknown'] })).toThrow(
      /no declared source paths/
    );
    expect(() =>
      issueProjectDeliveryEnvelope({ ...input, phase: { ...input.phase!, tenant_slug: 'other' } })
    ).toThrow(/active Phase/);
    expect(() => issueProjectDeliveryEnvelope({ ...input, principalId: 'agent:other' })).toThrow(
      /planned execution principal/
    );
    resolve.mockReturnValue({ allowed: false, reason: 'Grant expired' });
    expect(() => issueProjectDeliveryEnvelope(input)).toThrow(/Grant expired/);
  });
});
