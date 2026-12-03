import { afterEach, describe, expect, it } from 'vitest';
import {
  listEmailAccountProviders,
  registerEmailAccountProvider,
  isGmailAuthStatusReady,
  evaluateGmailAuthStatus,
  type EmailAccountDescriptor,
} from './email-account-catalog.js';

describe('email-account-catalog', () => {
  let dispose: (() => void) | undefined;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
  });

  it('registers a named account provider reversibly', () => {
    const descriptor: EmailAccountDescriptor = {
      id: `test-account-${process.pid}`,
      display_name: 'Test Account',
      status: 'needs_setup',
      selectable: true,
      reason: 'test',
      capabilities: ['list'],
    };
    dispose = registerEmailAccountProvider(descriptor, {
      provenance: 'generated',
      source: 'email-account-catalog.test.ts',
    });

    expect(listEmailAccountProviders()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: descriptor.id })])
    );
    expect(() => registerEmailAccountProvider(descriptor)).toThrow(/already registered/);

    dispose();
    dispose = undefined;
    expect(listEmailAccountProviders().some((entry) => entry.id === descriptor.id)).toBe(false);
  });

  it('reports ready only when the token is valid', () => {
    expect(
      evaluateGmailAuthStatus('{"encrypted_credentials_exists":true,"token_valid":true}')
    ).toMatchObject({ ready: true, code: 'ready' });
  });

  it('is not ready when credentials exist but the token is invalid_grant', () => {
    const result = evaluateGmailAuthStatus(
      '{"encrypted_credentials_exists":true,"token_valid":false,"token_error":"invalid_grant: Bad Request"}'
    );
    expect(result).toMatchObject({ ready: false, code: 'token_invalid' });
    expect(result.reason).toMatch(/invalid_grant/);
    expect(
      evaluateGmailAuthStatus('{"encrypted_credentials_exists":true,"token_valid":false}')
    ).toMatchObject({ ready: false, code: 'token_invalid' });
  });

  it('is not ready with token_unverified when only the credential file exists', () => {
    for (const raw of [
      '{"encrypted_credentials_exists":true}',
      '{"auth_method":"oauth","token_cache_exists":true,"token_valid":null}',
    ]) {
      const result = evaluateGmailAuthStatus(raw);
      expect(result).toMatchObject({ ready: false, code: 'token_unverified' });
      expect(result.reason).toMatch(/token_unverified/);
    }
  });

  it('fails closed for malformed or prototype-bearing Gmail auth status', () => {
    expect(isGmailAuthStatusReady('{"auth_method":"oauth","token_valid":true}')).toBe(true);
    expect(isGmailAuthStatusReady('{"auth_method":"none"}')).toBe(false);
    expect(isGmailAuthStatusReady('{bad json')).toBe(false);
    expect(
      isGmailAuthStatusReady('{"auth_method":"none","__proto__":{"token_cache_exists":true}}')
    ).toBe(false);
  });
});
