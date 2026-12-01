import { beforeEach, describe, expect, it, vi } from 'vitest';

const LOGIN_HANDLE = 'SMAT-22222222-2222-2222-2222-222222222222';
const PLAIN_HANDLE = 'SMAT-11111111-1111-1111-1111-111111111111';
const LOGIN_LEASE = 'DLL-33333333-3333-3333-3333-333333333333';

const mocks = vi.hoisted(() => ({
  loadSealedMaterialPublic: vi.fn(),
  withSealedMaterial: vi.fn(),
  assertDesktopLoginLease: vi.fn(),
}));

vi.mock('@agent/core/secret/sealed-material', () => ({
  loadSealedMaterialPublic: mocks.loadSealedMaterialPublic,
  withSealedMaterial: mocks.withSealedMaterial,
}));
vi.mock('./desktop-login-lease.js', () => ({
  assertDesktopLoginLease: mocks.assertDesktopLoginLease,
  desktopSealTarget: (application: string) => `desktop:${application}`,
  DESKTOP_LOGIN_ROLE: 'login',
}));

import { fillFocusedInputFromSealedHandle } from './desktop-sealed-fill.js';

const sinks = { keystroke: vi.fn(), paste: vi.fn() };
const loginWindow = { application: 'LoginWindow', role: 'AXSecureTextField' };

describe('desktop sealed fill (DESK-03 / DESK-04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadSealedMaterialPublic.mockImplementation((handle: string) =>
      handle === LOGIN_HANDLE
        ? { handle_id: handle, scope: { target: 'desktop:LoginWindow', role: 'login' } }
        : { handle_id: handle, scope: { target: 'desktop:LoginWindow' } }
    );
    mocks.withSealedMaterial.mockImplementation(
      (_handle: string, _scope: unknown, sink: (plaintext: string) => unknown) =>
        sink('s3cret-value')
    );
    mocks.assertDesktopLoginLease.mockImplementation(
      (leaseId: string, expected: { application: string }) => {
        if (leaseId !== LOGIN_LEASE) throw new Error(`[DESKTOP_LOGIN_LEASE_NOT_FOUND] ${leaseId}`);
        if (expected.application !== 'LoginWindow') {
          throw new Error(`[DESKTOP_LOGIN_LEASE_SCOPE] lease ${leaseId} is for LoginWindow`);
        }
        return { lease_id: leaseId };
      }
    );
  });

  it('keeps DESK-03 behaviour for a role-less handle: no lease, app-scoped open, keystroke', () => {
    const result = fillFocusedInputFromSealedHandle(
      { sealed_handle: PLAIN_HANDLE },
      loginWindow,
      sinks
    );
    expect(mocks.withSealedMaterial).toHaveBeenCalledWith(
      PLAIN_HANDLE,
      { target: 'desktop:LoginWindow' },
      expect.any(Function)
    );
    expect(mocks.assertDesktopLoginLease).not.toHaveBeenCalled();
    expect(sinks.keystroke).toHaveBeenCalledWith('s3cret-value');
    expect(JSON.stringify(result)).not.toContain('s3cret-value');
  });

  it('refuses a login-role handle without a lease before opening or typing', () => {
    expect(() =>
      fillFocusedInputFromSealedHandle({ sealed_handle: LOGIN_HANDLE }, loginWindow, sinks)
    ).toThrow(/DESKTOP_LOGIN_LEASE_REQUIRED/);
    expect(mocks.withSealedMaterial).not.toHaveBeenCalled();
    expect(sinks.keystroke).not.toHaveBeenCalled();
    expect(sinks.paste).not.toHaveBeenCalled();
  });

  it('types a login-role handle under a live lease, pinned to role login', () => {
    const result = fillFocusedInputFromSealedHandle(
      { sealed_handle: LOGIN_HANDLE, login_lease_id: LOGIN_LEASE },
      loginWindow,
      sinks
    );
    expect(mocks.assertDesktopLoginLease).toHaveBeenCalledWith(LOGIN_LEASE, {
      application: 'LoginWindow',
    });
    expect(mocks.withSealedMaterial).toHaveBeenCalledWith(
      LOGIN_HANDLE,
      { target: 'desktop:LoginWindow', role: 'login' },
      expect.any(Function)
    );
    expect(sinks.keystroke).toHaveBeenCalledWith('s3cret-value');
    expect(result.context.sealed_fill).toMatchObject({
      handle_id: LOGIN_HANDLE,
      target: 'desktop:LoginWindow',
      login_lease_id: LOGIN_LEASE,
      input_strategy: 'keystroke',
    });
    expect(JSON.stringify(result)).not.toContain('s3cret-value');
  });

  it('refuses a lease presented for a different focused application', () => {
    expect(() =>
      fillFocusedInputFromSealedHandle(
        { sealed_handle: LOGIN_HANDLE, login_lease_id: LOGIN_LEASE },
        { application: 'Notes', role: 'AXTextArea' },
        sinks
      )
    ).toThrow(/DESKTOP_LOGIN_LEASE_SCOPE/);
    expect(mocks.withSealedMaterial).not.toHaveBeenCalled();
    expect(sinks.keystroke).not.toHaveBeenCalled();
  });

  it('uses the paste sink only when asked to', () => {
    fillFocusedInputFromSealedHandle(
      { sealed_handle: LOGIN_HANDLE, login_lease_id: LOGIN_LEASE, input_strategy: 'paste' },
      loginWindow,
      sinks
    );
    expect(sinks.paste).toHaveBeenCalledWith('s3cret-value');
    expect(sinks.keystroke).not.toHaveBeenCalled();
  });
});
