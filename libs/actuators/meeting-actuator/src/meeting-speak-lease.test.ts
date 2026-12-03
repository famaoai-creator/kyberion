import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditChain } from '@agent/core/governance/audit-chain';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import {
  assertMeetingSpeakLease,
  listMeetingSpeakLeases,
  MEETING_SPEAK_ROLE,
  overrideMeetingSpeakLeaseRootForTests,
  releaseMeetingSpeakLease,
  spawnMeetingSpeakLease,
} from './meeting-speak-lease.js';

const TEST_ROOT = 'active/shared/tmp/vitest-meeting-speak-leases';
const T0 = new Date('2026-12-01T00:00:00.000Z');
const MISSION = 'MSN-SPEAK-LEASE-001';

describe('meeting speak lease (MEET-04)', () => {
  let record: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    overrideMeetingSpeakLeaseRootForTests(TEST_ROOT);
    record = vi.spyOn(auditChain, 'record').mockReturnValue({ id: 'audit' } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    overrideMeetingSpeakLeaseRootForTests(null);
    const root = pathResolver.rootResolve(TEST_ROOT);
    if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
  });

  it('spawns a meeting-speak lease for one mission and verifies it', () => {
    const lease = spawnMeetingSpeakLease({ mission_id: MISSION, ttl_ms: 60_000, now: T0 });
    expect(lease.lease_id).toMatch(/^MSL-/u);
    expect(lease.role).toBe(MEETING_SPEAK_ROLE);
    expect(lease.expires_at).toBe('2026-12-01T00:01:00.000Z');
    expect(
      assertMeetingSpeakLease({
        lease_id: lease.lease_id,
        role: MEETING_SPEAK_ROLE,
        mission_id: MISSION,
        now: new Date('2026-12-01T00:00:30.000Z'),
      }).lease_id
    ).toBe(lease.lease_id);
  });

  it('refuses planner and listener roles, a missing lease and an unknown lease', () => {
    const lease = spawnMeetingSpeakLease({ mission_id: MISSION, now: T0 });
    for (const role of ['planner', 'listener']) {
      expect(() =>
        assertMeetingSpeakLease({ lease_id: lease.lease_id, role, mission_id: MISSION, now: T0 })
      ).toThrow(/MEETING_SPEAK_ROLE_DENIED/u);
    }
    expect(() => assertMeetingSpeakLease({ mission_id: MISSION, now: T0 })).toThrow(
      /MEETING_SPEAK_LEASE_REQUIRED/u
    );
    expect(() =>
      assertMeetingSpeakLease({
        lease_id: `MSL-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`,
        mission_id: MISSION,
      })
    ).toThrow(/MEETING_SPEAK_LEASE_NOT_FOUND/u);
    expect(() => assertMeetingSpeakLease({ lease_id: '../x', mission_id: MISSION })).toThrow(
      /MEETING_SPEAK_LEASE_INVALID/u
    );
  });

  it('refuses an expired lease and a lease presented for another mission', () => {
    const lease = spawnMeetingSpeakLease({ mission_id: MISSION, ttl_ms: 1_000, now: T0 });
    expect(() =>
      assertMeetingSpeakLease({
        lease_id: lease.lease_id,
        mission_id: MISSION,
        now: new Date('2026-12-01T00:00:02.000Z'),
      })
    ).toThrow(/MEETING_SPEAK_LEASE_EXPIRED/u);
    expect(() =>
      assertMeetingSpeakLease({ lease_id: lease.lease_id, mission_id: 'MSN-OTHER', now: T0 })
    ).toThrow(/MEETING_SPEAK_LEASE_SCOPE/u);
    expect(() => assertMeetingSpeakLease({ lease_id: lease.lease_id, now: T0 })).toThrow(
      /MEETING_SPEAK_LEASE_SCOPE/u
    );
  });

  it('keeps a single speaker per mission until the lease is released or expires', () => {
    const first = spawnMeetingSpeakLease({ mission_id: MISSION, ttl_ms: 60_000, now: T0 });
    expect(() => spawnMeetingSpeakLease({ mission_id: MISSION, now: T0 })).toThrow(
      /MEETING_SPEAK_LEASE_HELD/u
    );
    // another mission is independent
    expect(spawnMeetingSpeakLease({ mission_id: 'MSN-OTHER-001', now: T0 }).lease_id).not.toBe(
      first.lease_id
    );
    expect(releaseMeetingSpeakLease(first.lease_id, T0)).toBe(true);
    expect(releaseMeetingSpeakLease(first.lease_id, T0)).toBe(false);
    expect(() =>
      assertMeetingSpeakLease({ lease_id: first.lease_id, mission_id: MISSION, now: T0 })
    ).toThrow(/MEETING_SPEAK_LEASE_RELEASED/u);
    const second = spawnMeetingSpeakLease({ mission_id: MISSION, ttl_ms: 1_000, now: T0 });
    // an expired lease no longer holds the seat
    expect(
      spawnMeetingSpeakLease({
        mission_id: MISSION,
        now: new Date('2026-12-01T00:00:05.000Z'),
      }).lease_id
    ).not.toBe(second.lease_id);
    expect(listMeetingSpeakLeases().length).toBe(4);
  });

  it('audits spawn and release with ids only', () => {
    const lease = spawnMeetingSpeakLease({ mission_id: MISSION, now: T0 });
    releaseMeetingSpeakLease(lease.lease_id, T0);
    const entries = record.mock.calls.map((call) => call[0]);
    expect(entries.map((entry) => entry.action)).toEqual([
      'meeting.speak_lease_spawn',
      'meeting.speak_lease_release',
    ]);
    expect(entries[0].metadata).toEqual({
      mission_id: MISSION,
      role: MEETING_SPEAK_ROLE,
      lease_id: lease.lease_id,
    });
  });

  it('requires a valid mission to spawn', () => {
    expect(() => spawnMeetingSpeakLease({ mission_id: '' })).toThrow(
      /MEETING_SPEAK_LEASE_INVALID/u
    );
    expect(() => spawnMeetingSpeakLease({ mission_id: '../etc' })).toThrow(
      /MEETING_SPEAK_LEASE_INVALID/u
    );
  });
});
