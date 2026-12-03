import { afterAll, describe, expect, it, vi } from 'vitest';
vi.mock('../authn/stance-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../authn/stance-resolver.js')>();
  const { customerRootWithSodOverlay } =
    await import('../governance/__tests__/sod-overlay-state.js');
  return { ...actual, stanceRoot: customerRootWithSodOverlay(actual.stanceRoot) };
});
import {
  clearSeparationOfDuties,
  setSeparationOfDuties,
  useSeparationOfDutiesOverlay,
} from '../governance/__tests__/sod-overlay.js';

import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeReadFile, safeReaddir, safeRmSync } from '@agent/core/secure-io';
import { decideApprovalRequest } from '../governance/approval-store.js';
import { auditChain } from '../governance/audit-chain.js';
import { loadArtifactRecord } from '../workforce/artifact-record.js';
import {
  clearWorkCoordinationNamespace,
  listWorkItems,
  setWorkCoordinationNamespace,
} from '../workforce/work-coordination.js';

// mission_controller is a separate ceremony (and needs an onboarded environment);
// here only the discussion's side of the hand-off is under test.
vi.mock('../surface/surface-mission-proposals.js', () => ({
  issueChronosMissionFromProposal: vi.fn(async () => ({
    missionId: 'MSN-DISCUSSION-TEST',
    tier: 'confidential',
    missionType: 'development',
    persona: 'Ecosystem Architect',
    startOutput: '',
    orchestrationStatus: 'queued' as const,
  })),
}));

const charter = vi.hoisted(() => ({
  value: null as null | { charterId: string; responsible: string },
  calls: [] as Array<Record<string, unknown>>,
}));
vi.mock('../governance/delegated-decision-charter.js', () => ({
  decideUnderCharter: (args: Record<string, unknown>) => {
    charter.calls.push(args);
    return charter.value;
  },
}));

const { ensureDiscussionRunning } = await import('./discussion-engine.js');
const { issueMissionForDiscussion, withLiveMissionStatus } =
  await import('./discussion-mission.js');
const { reviewDiscussion } = await import('./discussion-review.js');
const { ScriptedDiscussionSpeaker } = await import('./discussion-speaker.js');
const { createDiscussionRoom, DiscussionUserError, readDiscussionRoom } =
  await import('./discussion-store.js');
const { issueChronosMissionFromProposal } = await import('../surface/surface-mission-proposals.js');

const ROLE = 'chronos_localadmin';
const ID = 'test-mission-handoff';
const SOD_ID = 'test-mission-handoff-sod';
const CHARTER_ID = 'test-mission-handoff-charter';

afterAll(() => {
  withExecutionContext('mission_controller', () => {
    const previous = process.env.KYBERION_SUDO;
    process.env.KYBERION_SUDO = 'true';
    try {
      const artifactDir = pathResolver.shared('runtime/artifacts');
      if (safeExistsSync(artifactDir)) {
        for (const name of safeReaddir(artifactDir)) {
          const file = `${artifactDir}/${name}`;
          if (
            [ID, SOD_ID, CHARTER_ID].some((id) =>
              String(safeReadFile(file, { encoding: 'utf8' })).includes(`"discussion_id": "${id}"`)
            )
          ) {
            safeRmSync(file, { force: true });
          }
        }
      }
      for (const id of [ID, SOD_ID, CHARTER_ID]) {
        const dir = pathResolver.shared(`runtime/discussions/${id}`);
        if (safeExistsSync(dir)) safeRmSync(dir, { recursive: true, force: true });
      }
    } finally {
      if (previous === undefined) delete process.env.KYBERION_SUDO;
      else process.env.KYBERION_SUDO = previous;
    }
  });
});

// Per-test overlay file for switching separation of duties on/off.
useSeparationOfDutiesOverlay(
  pathResolver.sharedTmp(`sod-overlay-discussion-mission-${process.pid}.json`)
);

describe('approved decision → mission', () => {
  it('starts the mission only after a human approves, and threads the id through the outputs', async () => {
    withExecutionContext(ROLE, () =>
      createDiscussionRoom({
        id: ID,
        goal: 'Adopt staged rollout',
        scope: { tenant_slug: 'demo', organization_id: 'org-m', project_id: 'proj-m' },
        config: { turn_delay_ms: 0, speaker: 'scripted', locale: 'en' },
      })
    );
    await withExecutionContext(ROLE, () =>
      ensureDiscussionRunning(ID, {
        speaker: new ScriptedDiscussionSpeaker(),
        sleep: async () => undefined,
      })
    );
    setWorkCoordinationNamespace(`discussion-mission-${Date.now()}`);
    try {
      const result = withExecutionContext(ROLE, () =>
        reviewDiscussion(ID, 'reviewer', { verdict: 'accept', request_mission: true })
      );
      expect(result.mission_error).toBeUndefined();
      const approvalId = result.mission_approval_id!;
      expect(approvalId).toBeTruthy();

      // Still pending → refused with a message a person can act on.
      const pending = withExecutionContextAsync(ROLE, () =>
        issueMissionForDiscussion(ID, 'reviewer')
      );
      await expect(pending).rejects.toBeInstanceOf(DiscussionUserError);
      await expect(pending).rejects.toThrow(/not been approved/u);
      expect(issueChronosMissionFromProposal).not.toHaveBeenCalled();
      // The tenant's charter was asked, and named nothing.
      expect(charter.calls.at(-1)).toMatchObject({
        decisionType: 'discussion_mission_start',
        scope: { kind: 'organization', tenant_slug: 'demo' },
      });

      withExecutionContext('mission_controller', () =>
        decideApprovalRequest('mission_controller', {
          channel: 'chronos',
          requestId: approvalId,
          decision: 'approved',
          decidedBy: 'user:owner',
          decidedByRole: 'owner',
          authMethod: 'surface_session',
          decidedByType: 'human',
          authenticated: true,
        })
      );
      expect(withLiveMissionStatus(readDiscussionRoom(ID)!).outcomes.mission?.approval_status).toBe(
        'approved'
      );

      const issued = await withExecutionContextAsync(ROLE, () =>
        issueMissionForDiscussion(ID, 'reviewer')
      );
      expect(issued.mission_id).toBe('MSN-DISCUSSION-TEST');
      expect(issueChronosMissionFromProposal).toHaveBeenCalledTimes(1);
      expect(issueChronosMissionFromProposal).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: {
            tenant_slug: 'demo',
            organization_id: 'org-m',
            project_id: 'proj-m',
            tier: 'confidential',
          },
        })
      );

      const room = readDiscussionRoom(ID)!;
      expect(room.outcomes.mission?.mission_id).toBe('MSN-DISCUSSION-TEST');
      const items = withExecutionContext(ROLE, () => listWorkItems({}));
      for (const itemId of Object.values(room.outcomes.work_items)) {
        expect(items.find((i) => i.item_id === itemId)?.context?.mission_id).toBe(
          'MSN-DISCUSSION-TEST'
        );
      }
      expect(loadArtifactRecord(room.outcomes.brief!.artifact_id)?.mission_id).toBe(
        'MSN-DISCUSSION-TEST'
      );

      // A second start is refused.
      await expect(
        withExecutionContextAsync(ROLE, () => issueMissionForDiscussion(ID, 'reviewer'))
      ).rejects.toThrow(/already started/u);
    } finally {
      clearWorkCoordinationNamespace();
    }
  });
});

describe('accepted decision → mission under a charter', () => {
  it('starts the mission without a human decision when the tenant charter names it', async () => {
    withExecutionContext(ROLE, () =>
      createDiscussionRoom({
        id: CHARTER_ID,
        goal: 'Adopt staged rollout',
        scope: { tenant_slug: 'demo', organization_id: 'org-m', project_id: 'proj-m' },
        config: { turn_delay_ms: 0, speaker: 'scripted', locale: 'en' },
      })
    );
    await withExecutionContext(ROLE, () =>
      ensureDiscussionRunning(CHARTER_ID, {
        speaker: new ScriptedDiscussionSpeaker(),
        sleep: async () => undefined,
      })
    );
    setWorkCoordinationNamespace(`discussion-mission-charter-${Date.now()}`);
    try {
      withExecutionContext(ROLE, () =>
        reviewDiscussion(CHARTER_ID, 'reviewer', { verdict: 'accept', request_mission: true })
      );
      charter.value = { charterId: 'chr-demo-1', responsible: 'user:owner' };
      const issued = await withExecutionContextAsync(ROLE, () =>
        issueMissionForDiscussion(CHARTER_ID, 'reviewer')
      );
      expect(issued.mission_id).toBe('MSN-DISCUSSION-TEST');
      expect(readDiscussionRoom(CHARTER_ID)!.outcomes.mission?.mission_id).toBe(
        'MSN-DISCUSSION-TEST'
      );
    } finally {
      charter.value = null;
      clearWorkCoordinationNamespace();
    }
  });
});

describe('approved decision → mission, separation of duties', () => {
  it('refuses to start a mission from a self-approval once separation of duties is on', async () => {
    withExecutionContext(ROLE, () =>
      createDiscussionRoom({
        id: SOD_ID,
        goal: 'Adopt staged rollout',
        scope: { tenant_slug: 'demo', organization_id: 'org-m', project_id: 'proj-m' },
        config: { turn_delay_ms: 0, speaker: 'scripted', locale: 'en' },
      })
    );
    await withExecutionContext(ROLE, () =>
      ensureDiscussionRunning(SOD_ID, {
        speaker: new ScriptedDiscussionSpeaker(),
        sleep: async () => undefined,
      })
    );
    setWorkCoordinationNamespace(`discussion-mission-sod-${Date.now()}`);
    vi.mocked(issueChronosMissionFromProposal).mockClear();
    try {
      setSeparationOfDuties(false);
      const result = withExecutionContext(ROLE, () =>
        reviewDiscussion(SOD_ID, 'reviewer', { verdict: 'accept', request_mission: true })
      );
      const approvalId = result.mission_approval_id!;
      // Still pending with SoD on: the normal "not approved yet" path, no SoD audit.
      setSeparationOfDuties(true);
      const auditSpy = vi.spyOn(auditChain, 'record');
      try {
        await expect(
          withExecutionContextAsync(ROLE, () => issueMissionForDiscussion(SOD_ID, 'reviewer'))
        ).rejects.toThrow(/not been approved/u);
        expect(auditSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({ operation: 'separation_of_duties' })
        );
      } finally {
        auditSpy.mockRestore();
      }
      setSeparationOfDuties(false);
      // The reviewer who requested the mission also approves it (allowed while off).
      withExecutionContext('mission_controller', () =>
        decideApprovalRequest('mission_controller', {
          channel: 'chronos',
          requestId: approvalId,
          decision: 'approved',
          decidedBy: 'reviewer',
          decidedByRole: 'owner',
          authMethod: 'surface_session',
          decidedByType: 'human',
          authenticated: true,
        })
      );
      setSeparationOfDuties(true);
      expect(
        withLiveMissionStatus(readDiscussionRoom(SOD_ID)!).outcomes.mission?.approval_status
      ).toBe('unknown');
      await expect(
        withExecutionContextAsync(ROLE, () => issueMissionForDiscussion(SOD_ID, 'reviewer'))
      ).rejects.toThrow(/Separation of duties/u);
      expect(issueChronosMissionFromProposal).not.toHaveBeenCalled();
    } finally {
      clearSeparationOfDuties();
      clearWorkCoordinationNamespace();
    }
  });
});
