/**
 * Desktop login role lease (DESK-04).
 *
 * Mirrors the browser-operator `login` role lease (`spawnBrowserOperatorRole`
 * → `can_use_credentials`): a sealed handle whose card is scoped to role
 * `login` may only be typed into a desktop app while a live lease for that app
 * exists. The lease holds no secret — it is the *authority* to open a login
 * handle for one application, short-lived and revocable.
 *
 * Leases persist under the sealed-material runtime root (already registered in
 * the storage-retention catalog) so a lease spawned by one CLI/process is
 * visible to the actuator process that performs the fill.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { DESKTOP_LOGIN_LEASE_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeUnlinkSync,
} from '@agent/core/secure-io';

export const DESKTOP_LOGIN_LEASE_KIND = 'desktop-login-lease.v1' as const;
/** The only role a desktop login lease grants; sealed cards carry it in `scope.role`. */
export const DESKTOP_LOGIN_ROLE = 'login' as const;
export const DESKTOP_LOGIN_LEASE_DEFAULT_TTL_MS = 5 * 60_000;

const LEASE_ID_PATTERN = /^DLL-[0-9a-f-]{36}$/u;

let rootOverride: string | null = null;

/** Test hook: redirect lease storage under `active/shared/tmp/…`. */
export function overrideDesktopLoginLeaseRootForTests(root: string | null): void {
  rootOverride = root;
}

function leaseRootRel(): string {
  return rootOverride ?? DESKTOP_LOGIN_LEASE_ROOT_PATH;
}

export interface DesktopLoginLease {
  kind: typeof DESKTOP_LOGIN_LEASE_KIND;
  lease_id: string;
  role: typeof DESKTOP_LOGIN_ROLE;
  /** Application the lease is valid for (exact, case-sensitive match). */
  application: string;
  spawned_at: string;
  expires_at: string;
  released_at?: string;
}

/** Sealed-material scope target for a desktop application (shared with DESK-03). */
export function desktopSealTarget(application: string): string {
  return `desktop:${application}`;
}

function leaseDir(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(leaseRootRel()), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function leasePath(leaseId: string): string {
  if (!LEASE_ID_PATTERN.test(leaseId)) {
    throw new Error('[DESKTOP_LOGIN_LEASE_INVALID] malformed lease_id');
  }
  return assertSafeRepositoryPath(path.join(leaseDir(), `${leaseId}.json`), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

/** Spawn a login role lease for one application. */
export function spawnDesktopLoginLease(input: {
  application: string;
  ttl_ms?: number;
  now?: Date;
}): DesktopLoginLease {
  const application = input.application?.trim();
  if (!application) throw new Error('[DESKTOP_LOGIN_LEASE_INVALID] application required');
  const now = input.now ?? new Date();
  const ttl =
    typeof input.ttl_ms === 'number' && Number.isFinite(input.ttl_ms) && input.ttl_ms > 0
      ? input.ttl_ms
      : DESKTOP_LOGIN_LEASE_DEFAULT_TTL_MS;
  const lease: DesktopLoginLease = {
    kind: DESKTOP_LOGIN_LEASE_KIND,
    lease_id: `DLL-${randomUUID()}`,
    role: DESKTOP_LOGIN_ROLE,
    application,
    spawned_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttl).toISOString(),
  };
  safeMkdir(leaseDir(), { recursive: true });
  writeJson(leasePath(lease.lease_id), lease);
  return lease;
}

/** Release (revoke) a lease. Returns false when it does not exist. */
export function releaseDesktopLoginLease(leaseId: string): boolean {
  const file = leasePath(leaseId);
  if (!safeExistsSync(file)) return false;
  safeUnlinkSync(file);
  return true;
}

/**
 * Gate: the lease must exist, be unexpired and be for `application`. Throws
 * `[DESKTOP_LOGIN_LEASE_*]` otherwise — nothing has been typed at that point.
 */
export function assertDesktopLoginLease(
  leaseId: string,
  expected: { application: string; now?: Date }
): DesktopLoginLease {
  const lease = readJsonIfPresent<DesktopLoginLease>(leasePath(leaseId));
  if (!lease || lease.kind !== DESKTOP_LOGIN_LEASE_KIND || lease.lease_id !== leaseId) {
    throw new Error(`[DESKTOP_LOGIN_LEASE_NOT_FOUND] ${leaseId}`);
  }
  const now = expected.now ?? new Date();
  const expiresMs = Date.parse(lease.expires_at);
  if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
    throw new Error(`[DESKTOP_LOGIN_LEASE_EXPIRED] ${leaseId} expired at ${lease.expires_at}`);
  }
  if (lease.application !== expected.application) {
    throw new Error(
      `[DESKTOP_LOGIN_LEASE_SCOPE] lease ${leaseId} is for ${lease.application}, not ${expected.application}`
    );
  }
  return lease;
}
