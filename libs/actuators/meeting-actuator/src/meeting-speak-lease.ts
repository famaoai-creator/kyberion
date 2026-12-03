/**
 * Meeting speak lease (MEET-04) — single speaker authority per mission.
 *
 * Mirrors the browser-operator nested-role lease (`spawnBrowserOperatorRole`
 * → `can_use_credentials`) and the desktop login lease: only a spawned
 * `meeting-speak` role may drive `speak` / TTS into a meeting. A planner or a
 * listener holds no such lease and is refused before anything is spoken.
 *
 * The lease holds no speech content — it is the *authority* to speak for one
 * mission, short-lived and revocable. At most one live lease exists per
 * mission, so there is exactly one speaker. Leases persist under
 * `active/shared/runtime/meeting/speak-leases` (declared in the storage
 * retention catalog) so a lease spawned by one CLI/process is visible to the
 * actuator process that speaks. Spawn / release are audited with the mission,
 * lease and role only; speech text never reaches the lease or its audit.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { auditChain } from '@agent/core/governance/audit-chain';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { MEETING_SPEAK_LEASE_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import { withLockSync } from '@agent/core/foundation/lock-utils';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
} from '@agent/core/secure-io';

export const MEETING_SPEAK_LEASE_KIND = 'meeting-speak-lease.v1' as const;
/** The only role that may speak into a meeting. */
export const MEETING_SPEAK_ROLE = 'meeting-speak' as const;
/** Roles that never speak (named so the refusal reads clearly). */
export const MEETING_NON_SPEAKING_ROLES = ['planner', 'listener'] as const;
export const MEETING_SPEAK_LEASE_DEFAULT_TTL_MS = 15 * 60_000;
export const MEETING_SPEAK_LEASE_ROOT = MEETING_SPEAK_LEASE_ROOT_PATH;

const LEASE_ID_PATTERN = /^MSL-[0-9a-f-]{36}$/u;
const MISSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

let rootOverride: string | null = null;

/** Test hook: redirect lease storage under `active/shared/tmp/…`. */
export function overrideMeetingSpeakLeaseRootForTests(root: string | null): void {
  rootOverride = root;
}

function leaseRootRel(): string {
  return rootOverride ?? MEETING_SPEAK_LEASE_ROOT;
}

export interface MeetingSpeakLease {
  kind: typeof MEETING_SPEAK_LEASE_KIND;
  lease_id: string;
  role: typeof MEETING_SPEAK_ROLE;
  mission_id: string;
  spawned_at: string;
  expires_at: string;
  released_at?: string;
}

function leaseDir(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(leaseRootRel()), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function leasePath(leaseId: string): string {
  if (!LEASE_ID_PATTERN.test(leaseId)) {
    throw new Error('[MEETING_SPEAK_LEASE_INVALID] malformed lease_id');
  }
  return assertSafeRepositoryPath(path.join(leaseDir(), `${leaseId}.json`), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function normalizeMission(missionId: string | undefined): string {
  const mission = missionId?.trim().toUpperCase() ?? '';
  if (!mission || !MISSION_ID_PATTERN.test(mission)) {
    throw new Error('[MEETING_SPEAK_LEASE_INVALID] a valid mission_id is required');
  }
  return mission;
}

function readLease(leaseId: string): MeetingSpeakLease | null {
  const lease = readJsonIfPresent<MeetingSpeakLease>(leasePath(leaseId));
  if (!lease || lease.kind !== MEETING_SPEAK_LEASE_KIND || lease.lease_id !== leaseId) return null;
  return lease;
}

function isLive(lease: MeetingSpeakLease, now: Date): boolean {
  if (lease.released_at) return false;
  const expiresMs = Date.parse(lease.expires_at);
  return !(Number.isFinite(expiresMs) && expiresMs <= now.getTime());
}

function auditLease(
  action: 'meeting.speak_lease_spawn' | 'meeting.speak_lease_release',
  lease: MeetingSpeakLease
): void {
  auditChain.record({
    agentId: 'meeting-actuator',
    action,
    operation: lease.lease_id,
    result: 'allowed',
    metadata: { mission_id: lease.mission_id, role: lease.role, lease_id: lease.lease_id },
  });
}

/** List every lease record on disk (live, expired and released). */
export function listMeetingSpeakLeases(): MeetingSpeakLease[] {
  const dir = leaseDir();
  if (!safeExistsSync(dir)) return [];
  return safeReaddir(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJsonIfPresent<MeetingSpeakLease>(path.join(dir, name)))
    .filter(
      (lease): lease is MeetingSpeakLease =>
        Boolean(lease) && lease?.kind === MEETING_SPEAK_LEASE_KIND
    );
}

/**
 * Spawn the `meeting-speak` lease for a mission. A mission has a single
 * speaker: spawning while another live lease exists is refused.
 */
export function spawnMeetingSpeakLease(input: {
  mission_id: string;
  ttl_ms?: number;
  now?: Date;
}): MeetingSpeakLease {
  const mission = normalizeMission(input.mission_id);
  const now = input.now ?? new Date();
  const ttl =
    typeof input.ttl_ms === 'number' && Number.isFinite(input.ttl_ms) && input.ttl_ms > 0
      ? input.ttl_ms
      : MEETING_SPEAK_LEASE_DEFAULT_TTL_MS;
  safeMkdir(leaseDir(), { recursive: true });
  const lease = withLockSync(`meeting-speak-lease-${mission}`, () => {
    const live = listMeetingSpeakLeases().find(
      (existing) => existing.mission_id === mission && isLive(existing, now)
    );
    if (live) {
      throw new Error(
        `[MEETING_SPEAK_LEASE_HELD] mission ${mission} already has a live speaker lease ${live.lease_id}; release it first`
      );
    }
    const created: MeetingSpeakLease = {
      kind: MEETING_SPEAK_LEASE_KIND,
      lease_id: `MSL-${randomUUID()}`,
      role: MEETING_SPEAK_ROLE,
      mission_id: mission,
      spawned_at: now.toISOString(),
      expires_at: new Date(now.getTime() + ttl).toISOString(),
    };
    writeJson(leasePath(created.lease_id), created);
    return created;
  });
  auditLease('meeting.speak_lease_spawn', lease);
  return lease;
}

/** Release a lease. Returns false when it does not exist or is already released. */
export function releaseMeetingSpeakLease(leaseId: string, now: Date = new Date()): boolean {
  const lease = readLease(leaseId);
  if (!lease || lease.released_at) return false;
  const released: MeetingSpeakLease = { ...lease, released_at: now.toISOString() };
  writeJson(leasePath(leaseId), released);
  auditLease('meeting.speak_lease_release', released);
  return true;
}

export interface MeetingSpeakLeaseCheck {
  lease_id?: string;
  /** Role the caller acts as; anything but `meeting-speak` is refused. */
  role?: string;
  mission_id?: string;
  now?: Date;
}

/**
 * Gate for `speak` / TTS. Throws `[MEETING_SPEAK_*]` — nothing has been spoken
 * at that point. Messages carry ids and roles only, never speech text.
 */
export function assertMeetingSpeakLease(check: MeetingSpeakLeaseCheck): MeetingSpeakLease {
  const role = check.role?.trim();
  if (role && role !== MEETING_SPEAK_ROLE) {
    throw new Error(
      `[MEETING_SPEAK_ROLE_DENIED] role '${role}' may not speak; only a spawned ${MEETING_SPEAK_ROLE} lease can`
    );
  }
  const leaseId = check.lease_id?.trim();
  if (!leaseId) {
    throw new Error(
      `[MEETING_SPEAK_LEASE_REQUIRED] speak needs a live ${MEETING_SPEAK_ROLE} lease (speak_lease_id)`
    );
  }
  const lease = readLease(leaseId);
  if (!lease) throw new Error(`[MEETING_SPEAK_LEASE_NOT_FOUND] ${leaseId}`);
  if (lease.released_at) {
    throw new Error(`[MEETING_SPEAK_LEASE_RELEASED] ${leaseId} released at ${lease.released_at}`);
  }
  const now = check.now ?? new Date();
  if (!isLive(lease, now)) {
    throw new Error(`[MEETING_SPEAK_LEASE_EXPIRED] ${leaseId} expired at ${lease.expires_at}`);
  }
  const mission = check.mission_id?.trim().toUpperCase();
  if (!mission || mission !== lease.mission_id) {
    throw new Error(
      `[MEETING_SPEAK_LEASE_SCOPE] lease ${leaseId} is for mission ${lease.mission_id}, not ${mission || '(none)'}`
    );
  }
  return lease;
}
