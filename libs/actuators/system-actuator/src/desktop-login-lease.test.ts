import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import {
  assertDesktopLoginLease,
  DESKTOP_LOGIN_ROLE,
  desktopSealTarget,
  overrideDesktopLoginLeaseRootForTests,
  releaseDesktopLoginLease,
  spawnDesktopLoginLease,
} from './desktop-login-lease.js';

const TEST_ROOT = 'active/shared/tmp/vitest-desktop-login-leases';
const T0 = new Date('2026-12-01T00:00:00.000Z');

describe('desktop login lease (DESK-04)', () => {
  beforeEach(() => {
    overrideDesktopLoginLeaseRootForTests(TEST_ROOT);
  });

  afterEach(() => {
    overrideDesktopLoginLeaseRootForTests(null);
    const root = pathResolver.rootResolve(TEST_ROOT);
    if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
  });

  it('spawns a login-role lease for one application and verifies it', () => {
    const lease = spawnDesktopLoginLease({ application: 'LoginWindow', ttl_ms: 60_000, now: T0 });
    expect(lease.lease_id).toMatch(/^DLL-/u);
    expect(lease.role).toBe(DESKTOP_LOGIN_ROLE);
    expect(lease.expires_at).toBe('2026-12-01T00:01:00.000Z');
    expect(
      assertDesktopLoginLease(lease.lease_id, {
        application: 'LoginWindow',
        now: new Date('2026-12-01T00:00:30.000Z'),
      }).lease_id
    ).toBe(lease.lease_id);
  });

  it('refuses an expired lease', () => {
    const lease = spawnDesktopLoginLease({ application: 'LoginWindow', ttl_ms: 1_000, now: T0 });
    expect(() =>
      assertDesktopLoginLease(lease.lease_id, {
        application: 'LoginWindow',
        now: new Date('2026-12-01T00:00:02.000Z'),
      })
    ).toThrow(/DESKTOP_LOGIN_LEASE_EXPIRED/u);
  });

  it('refuses a lease presented for another application', () => {
    const lease = spawnDesktopLoginLease({ application: 'LoginWindow', now: T0 });
    expect(() =>
      assertDesktopLoginLease(lease.lease_id, { application: 'Notes', now: T0 })
    ).toThrow(/DESKTOP_LOGIN_LEASE_SCOPE/u);
  });

  it('refuses a released or unknown lease and a malformed id', () => {
    const lease = spawnDesktopLoginLease({ application: 'LoginWindow', now: T0 });
    expect(releaseDesktopLoginLease(lease.lease_id)).toBe(true);
    expect(releaseDesktopLoginLease(lease.lease_id)).toBe(false);
    expect(() =>
      assertDesktopLoginLease(lease.lease_id, { application: 'LoginWindow', now: T0 })
    ).toThrow(/DESKTOP_LOGIN_LEASE_NOT_FOUND/u);
    expect(() => assertDesktopLoginLease('nope', { application: 'LoginWindow' })).toThrow(
      /DESKTOP_LOGIN_LEASE_INVALID/u
    );
  });

  it('requires an application and shares the DESK-03 seal target shape', () => {
    expect(() => spawnDesktopLoginLease({ application: '  ' })).toThrow(
      /DESKTOP_LOGIN_LEASE_INVALID/u
    );
    expect(desktopSealTarget('Mail')).toBe('desktop:Mail');
  });
});
