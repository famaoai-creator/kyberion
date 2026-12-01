import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Base64Url } from '../foundation/hash.js';
import { generateKeyPairSync, sign } from 'node:crypto';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeRmSync, safeWriteFile, safeExistsSync } from '../secure-io.js';
import {
  completeOidcLogin,
  loginTransactionCookieName,
  resetOidcLoginCachesForTests,
  resolveOidcLoginConfig,
  resolveOidcRedirectOrigin,
  startOidcLogin,
  type OidcLoginDeps,
  type OidcLoginFetchRequest,
} from './oidc-browser-login.js';
import {
  handleSurfaceAuthRoute,
  resetSurfaceAuthRateLimitForTests,
  startSurfaceIdentityLink,
} from './surface-auth-routes.js';
import { mintBrowserSessionToken, verifyBrowserSessionToken } from '../authn/authn-providers.js';
import { resolveAuthnPrincipal } from '../authn/authn-principal-resolver.js';
import { readMemberProfile } from '../organization/member-registry.js';
import {
  SURFACE_SESSION_COOKIE,
  extractSurfaceSessionToken,
  parseCookieHeader,
} from './surface-session-cookie.js';

// Hermetic: never read the checkout's real connection documents (session key, SSO settings).
vi.mock('../secret/secret-guard.js', () => ({
  secretGuard: { loadConnectionDocument: () => ({}) },
}));

const ISSUER = 'https://idp.example.com';
const CLIENT_ID = 'kyberion-client';
const TMP_DIR = `active/shared/tmp/oidc-browser-login-tests-${process.pid}`;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = {
  ...(publicKey.export({ format: 'jwk' }) as object),
  kid: 'k1',
  use: 'sig',
  alg: 'RS256',
};

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function idToken(claims: Record<string, unknown>, kid = 'k1'): string {
  const head = b64({ alg: 'RS256', kid, typ: 'JWT' });
  const body = b64(claims);
  const signature = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString(
    'base64url'
  );
  return `${head}.${body}.${signature}`;
}

let memberRoot = '';
let counter = 0;

function seedMember(external: { issuer: string; subject: string } | null, status = 'active'): void {
  memberRoot = pathResolver.rootResolve(`${TMP_DIR}/members-${++counter}`);
  const dir = `${memberRoot}/knowledge/personal/members`;
  safeMkdir(dir, { recursive: true });
  safeWriteFile(
    `${dir}/carol.json`,
    JSON.stringify({
      member_id: 'carol',
      display_name: 'Carol',
      status,
      memberships: [{ tenant_slug: 'acme-corp', role: 'viewer' }],
      access_registrations: [],
      external_identities: external ? [external] : [],
      created_at: '2026-09-30T00:00:00.000Z',
      updated_at: '2026-09-30T00:00:00.000Z',
    })
  );
}

interface IdpState {
  nonceFor: Map<string, string>;
  tokenClaims: (nonce: string) => Record<string, unknown>;
  calls: OidcLoginFetchRequest[];
  failToken: boolean;
}

function makeIdp(): { state: IdpState; fetchJson: NonNullable<OidcLoginDeps['fetchJson']> } {
  const state: IdpState = {
    nonceFor: new Map(),
    calls: [],
    failToken: false,
    tokenClaims: (nonce) => ({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: 'idp-subject-1',
      nonce,
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  };
  const fetchJson = async (request: OidcLoginFetchRequest): Promise<unknown> => {
    state.calls.push(request);
    if (request.url === `${ISSUER}/.well-known/openid-configuration`) {
      return {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      };
    }
    if (request.url === `${ISSUER}/jwks`) return { keys: [jwk] };
    if (request.url === `${ISSUER}/token`) {
      if (state.failToken) throw new Error('invalid_grant');
      const code = request.form?.code ?? '';
      const nonce = state.nonceFor.get(code) ?? '';
      return { id_token: idToken(state.tokenClaims(nonce)) };
    }
    throw new Error(`unexpected url ${request.url}`);
  };
  return { state, fetchJson };
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    KYBERION_OIDC_ISSUER: ISSUER,
    KYBERION_OIDC_CLIENT_ID: CLIENT_ID,
    KYBERION_OIDC_CLIENT_SECRET: 'client-secret',
    KYBERION_SESSION_SECRET: 'session-secret-for-tests-0123456789abcdef',
    KYBERION_OIDC_PUBLIC_BASE_URL: 'https://desk.example.com',
    ...extra,
  };
}

async function runLogin(
  deps: OidcLoginDeps,
  idp: ReturnType<typeof makeIdp>,
  options: { next?: string; tamperState?: boolean; linkMemberId?: string } = {}
) {
  const started = await startOidcLogin(
    {
      surfaceId: 'concierge',
      requestOrigin: 'https://desk.example.com',
      loopback: false,
      next: options.next,
      linkMemberId: options.linkMemberId,
    },
    deps
  );
  if (started.ok === false) throw new Error('start failed');
  const url = new URL(started.location);
  const code = 'code-1';
  idp.state.nonceFor.set(code, url.searchParams.get('nonce') ?? '');
  return {
    url,
    started,
    result: await completeOidcLogin(
      {
        surfaceId: 'concierge',
        query: { code, state: options.tamperState ? 'other' : url.searchParams.get('state') },
        transactionCookie: started.transactionCookie.value,
      },
      deps
    ),
  };
}

beforeEach(() => resetOidcLoginCachesForTests());
afterAll(() => {
  const dir = pathResolver.rootResolve(TMP_DIR);
  if (safeExistsSync(dir)) safeRmSync(dir, { recursive: true, force: true });
});

describe('resolveOidcLoginConfig', () => {
  it('reports exactly what an operator still has to set', () => {
    const { config, missing } = resolveOidcLoginConfig({ env: {} });
    expect(config).toBeNull();
    expect(missing).toEqual([
      'KYBERION_OIDC_ISSUER',
      'KYBERION_OIDC_CLIENT_ID',
      'KYBERION_SESSION_SECRET (>= 32 bytes)',
    ]);
  });

  it('falls back to stored settings only when the environment sets neither issuer nor client id', () => {
    const stored = {
      issuer: 'https://idp.stored.example',
      client_id: 'stored-client',
      client_secret: 'stored-secret',
      provider_label: 'Stored IdP',
      public_base_url: 'https://desk.stored.example',
    };
    const sessionOnly = { KYBERION_SESSION_SECRET: baseEnv().KYBERION_SESSION_SECRET };
    const fromStore = resolveOidcLoginConfig({ env: sessionOnly, storedSettings: () => stored });
    expect(fromStore.config).toMatchObject({
      issuer: 'https://idp.stored.example',
      clientId: 'stored-client',
      clientSecret: 'stored-secret',
      providerLabel: 'Stored IdP',
      scopes: 'openid',
      publicBaseUrl: 'https://desk.stored.example',
    });
    // Environment wins as a whole set: a stored secret never mixes in.
    const fromEnv = resolveOidcLoginConfig({
      env: { ...sessionOnly, KYBERION_OIDC_ISSUER: ISSUER },
      storedSettings: () => stored,
    });
    expect(fromEnv.config).toBeNull();
    expect(fromEnv.missing).toEqual(['KYBERION_OIDC_CLIENT_ID']);
    // An injected env without a stored lookup stays hermetic.
    expect(resolveOidcLoginConfig({ env: sessionOnly }).config).toBeNull();
  });

  it('requires a declared public origin off loopback and never trusts Host there', () => {
    const { config } = resolveOidcLoginConfig({
      env: { ...baseEnv(), KYBERION_OIDC_PUBLIC_BASE_URL: '' },
    });
    expect(config).not.toBeNull();
    expect(
      resolveOidcRedirectOrigin(config!, {
        surfaceId: 'concierge',
        requestOrigin: 'https://evil.example',
        loopback: false,
      })
    ).toBeNull();
    expect(
      resolveOidcRedirectOrigin(config!, {
        surfaceId: 'concierge',
        requestOrigin: 'http://127.0.0.1:3050',
        loopback: true,
      })
    ).toBe('http://127.0.0.1:3050');
  });

  it('reuses a loopback-NAMED request origin even when the peer is not proven loopback (Next.js)', () => {
    const { config } = resolveOidcLoginConfig({
      env: { ...baseEnv(), KYBERION_OIDC_PUBLIC_BASE_URL: '' },
    });
    for (const origin of ['http://localhost:3050', 'http://127.0.0.1:3000', 'http://[::1]:3331']) {
      expect(
        resolveOidcRedirectOrigin(config!, {
          surfaceId: 'concierge',
          requestOrigin: origin,
          loopback: false,
        })
      ).toBe(origin);
    }
    // A foreign Host header must never pick the redirect target.
    for (const origin of [
      'https://evil.example',
      'http://localhost.evil.example',
      'http://evil.example:3050',
    ]) {
      expect(
        resolveOidcRedirectOrigin(config!, {
          surfaceId: 'concierge',
          requestOrigin: origin,
          loopback: false,
        })
      ).toBeNull();
    }
  });

  it('prefers a per-surface public origin and rejects plain http off loopback', () => {
    const env = baseEnv({
      KYBERION_OIDC_PUBLIC_BASE_URLS:
        'concierge=https://desk.example.com,chronos-mirror-v2=http://ops.example.com',
    });
    const { config } = resolveOidcLoginConfig({ env });
    expect(
      resolveOidcRedirectOrigin(config!, {
        surfaceId: 'concierge',
        requestOrigin: '',
        loopback: false,
      })
    ).toBe('https://desk.example.com');
    expect(
      resolveOidcRedirectOrigin(config!, {
        surfaceId: 'chronos-mirror-v2',
        requestOrigin: '',
        loopback: false,
      })
    ).toBeNull();
  });
});

describe('OIDC browser login (mock IdP)', () => {
  it('start builds a PKCE+state+nonce authorize URL and a signed transaction cookie', async () => {
    const idp = makeIdp();
    const started = await startOidcLogin(
      {
        surfaceId: 'concierge',
        requestOrigin: 'https://desk.example.com',
        loopback: false,
        next: '/settings',
      },
      { env: baseEnv(), fetchJson: idp.fetchJson }
    );
    if (started.ok === false) throw new Error('start failed');
    const url = new URL(started.location);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe('https://desk.example.com/auth/callback');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBeTruthy();
    expect(started.transactionCookie.name).toBe(loginTransactionCookieName('concierge'));
    expect(started.transactionCookie.value.startsWith('kyt1.')).toBe(true);
  });

  it('mints a session for an id_token whose iss+sub is bound to an active member', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    const idp = makeIdp();
    const deps: OidcLoginDeps = {
      env: baseEnv(),
      fetchJson: idp.fetchJson,
      memberRegistry: { rootDir: memberRoot },
    };
    const { url, result } = await runLogin(deps, idp, { next: '/settings' });
    if (result.ok === false) throw new Error(`expected ok, got ${JSON.stringify(result.view)}`);
    expect(result.next).toBe('/settings');
    expect(result.memberId).toBe('carol');
    const payload = verifyBrowserSessionToken(result.sessionToken, { env: baseEnv() });
    expect(payload).toMatchObject({ idp_iss: ISSUER, sub: 'idp-subject-1' });
    // PKCE verifier must have been sent, and matches the challenge.
    const tokenCall = idp.state.calls.find((c) => c.url === `${ISSUER}/token`)!;
    expect(tokenCall.form?.client_secret).toBe('client-secret');
    expect(sha256Base64Url(tokenCall.form!.code_verifier!)).toBe(
      url.searchParams.get('code_challenge')
    );
    expect(tokenCall.form?.redirect_uri).toBe('https://desk.example.com/auth/callback');
  });

  it('gives an unbound IdP account NO session and shows its identifiers instead', async () => {
    seedMember(null);
    const idp = makeIdp();
    const { result } = await runLogin(
      { env: baseEnv(), fetchJson: idp.fetchJson, memberRegistry: { rootDir: memberRoot } },
      idp
    );
    expect(result).toMatchObject({
      ok: false,
      status: 403,
      view: { kind: 'unbound', issuer: ISSUER, subject: 'idp-subject-1' },
    });
  });

  describe('self-link (linkMemberId sealed into the transaction)', () => {
    const linkDeps = (audit = vi.fn()): OidcLoginDeps => ({
      env: baseEnv(),
      memberRegistry: { rootDir: memberRoot },
      audit,
    });
    const seedOther = (identity: { issuer: string; subject: string }) =>
      safeWriteFile(
        `${memberRoot}/knowledge/personal/members/dave.json`,
        JSON.stringify({
          member_id: 'dave',
          display_name: 'Dave',
          status: 'active',
          memberships: [],
          access_registrations: [],
          external_identities: [identity],
          created_at: '2026-09-30T00:00:00.000Z',
          updated_at: '2026-09-30T00:00:00.000Z',
        })
      );

    it('binds an unbound identity to the sealed member and signs it in', async () => {
      seedMember(null);
      const idp = makeIdp();
      const audit = vi.fn();
      const { result } = await runLogin({ ...linkDeps(audit), fetchJson: idp.fetchJson }, idp, {
        linkMemberId: 'carol',
      });
      expect(result).toMatchObject({ ok: true, memberId: 'carol', linked: true });
      expect(readMemberProfile('carol', { rootDir: memberRoot })?.external_identities).toEqual([
        { issuer: ISSUER, subject: 'idp-subject-1' },
      ]);
      const events = audit.mock.calls.map(([event]) => event);
      expect(events).toContainEqual(
        expect.objectContaining({ metadata: { link_member_id: 'carol' } })
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          result: 'completed',
          metadata: expect.objectContaining({ member_id: 'carol', linked: true }),
        })
      );
      expect(JSON.stringify(events)).not.toContain('idp-subject-1');
    });

    it('signs in normally when the identity is already bound to the same member', async () => {
      seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
      const idp = makeIdp();
      const { result } = await runLogin({ ...linkDeps(), fetchJson: idp.fetchJson }, idp, {
        linkMemberId: 'carol',
      });
      expect(result).toMatchObject({ ok: true, memberId: 'carol' });
      expect(result).not.toHaveProperty('linked');
    });

    it('refuses (no session) when the identity belongs to another member', async () => {
      seedMember(null);
      seedOther({ issuer: ISSUER, subject: 'idp-subject-1' });
      const idp = makeIdp();
      const { result } = await runLogin({ ...linkDeps(), fetchJson: idp.fetchJson }, idp, {
        linkMemberId: 'carol',
      });
      expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code: 'link_failed' } });
      expect(readMemberProfile('carol', { rootDir: memberRoot })?.external_identities).toEqual([]);
    });

    it('never re-binds an identity held by a suspended member', async () => {
      seedMember(null);
      seedOther({ issuer: ISSUER, subject: 'idp-subject-1' });
      const davePath = `${memberRoot}/knowledge/personal/members/dave.json`;
      const dave = readMemberProfile('dave', { rootDir: memberRoot })!;
      safeWriteFile(davePath, JSON.stringify({ ...dave, status: 'suspended' }));
      const idp = makeIdp();
      const linkIdentity = vi.fn();
      const { result } = await runLogin(
        { ...linkDeps(), fetchJson: idp.fetchJson, linkIdentity },
        idp,
        { linkMemberId: 'carol' }
      );
      expect(result).toMatchObject({ ok: false, view: { kind: 'suspended' } });
      expect(linkIdentity).not.toHaveBeenCalled();
    });

    it('keeps raw subjects and other member ids out of audit when the write fails', async () => {
      seedMember(null);
      const idp = makeIdp();
      const audit = vi.fn();
      const linkIdentity = vi.fn(() => {
        throw new Error(
          "external identity 'https://idp.example.com#idp-subject-1' is already bound to member 'dave'"
        );
      });
      const { result } = await runLogin(
        { ...linkDeps(audit), fetchJson: idp.fetchJson, linkIdentity },
        idp,
        { linkMemberId: 'carol' }
      );
      expect(result).toMatchObject({ ok: false, view: { code: 'link_failed' } });
      const logged = JSON.stringify(audit.mock.calls);
      expect(logged).not.toContain('idp-subject-1');
      expect(logged).not.toContain('dave');
    });

    it('a forged transaction cannot carry a link intent', async () => {
      seedMember(null);
      const idp = makeIdp();
      const started = await startOidcLogin(
        {
          surfaceId: 'concierge',
          requestOrigin: 'https://desk.example.com',
          loopback: false,
        },
        { env: baseEnv(), fetchJson: idp.fetchJson }
      );
      if (started.ok === false) throw new Error('start failed');
      const [prefixAndPayload, signature] =
        started.transactionCookie.value.split('.').length === 2
          ? started.transactionCookie.value.split('.')
          : [
              started.transactionCookie.value.slice(
                0,
                started.transactionCookie.value.lastIndexOf('.')
              ),
              started.transactionCookie.value.slice(
                started.transactionCookie.value.lastIndexOf('.') + 1
              ),
            ];
      const payload = JSON.parse(
        Buffer.from(prefixAndPayload!.slice('kyt1.'.length), 'base64url').toString('utf8')
      );
      const forged = `kyt1.${Buffer.from(JSON.stringify({ ...payload, link: 'carol' })).toString('base64url')}.${signature}`;
      const url = new URL(started.location);
      idp.state.nonceFor.set('code-f', url.searchParams.get('nonce') ?? '');
      const result = await completeOidcLogin(
        {
          surfaceId: 'concierge',
          query: { code: 'code-f', state: url.searchParams.get('state') },
          transactionCookie: forged,
        },
        { ...linkDeps(), fetchJson: idp.fetchJson }
      );
      expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code: 'expired' } });
      expect(readMemberProfile('carol', { rootDir: memberRoot })?.external_identities).toEqual([]);
    });

    it('refuses to link to a suspended or missing member', async () => {
      seedMember(null, 'suspended');
      const idp = makeIdp();
      const suspended = await runLogin({ ...linkDeps(), fetchJson: idp.fetchJson }, idp, {
        linkMemberId: 'carol',
      });
      expect(suspended.result).toMatchObject({
        ok: false,
        view: { kind: 'failed', code: 'link_failed' },
      });
      expect(readMemberProfile('carol', { rootDir: memberRoot })?.external_identities).toEqual([]);
      const other = makeIdp();
      const missing = await runLogin({ ...linkDeps(), fetchJson: other.fetchJson }, other, {
        linkMemberId: 'nobody',
      });
      expect(missing.result).toMatchObject({ ok: false, view: { code: 'link_failed' } });
    });

    it('rejects an invalid link member id at start', async () => {
      const started = await startOidcLogin(
        {
          surfaceId: 'concierge',
          requestOrigin: 'https://desk.example.com',
          loopback: false,
          linkMemberId: 'ext-abc',
        },
        { env: baseEnv(), fetchJson: makeIdp().fetchJson }
      );
      expect(started).toMatchObject({ ok: false, view: { kind: 'failed', code: 'link_failed' } });
    });
  });

  it('refuses a member that is suspended', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' }, 'suspended');
    const idp = makeIdp();
    const { result } = await runLogin(
      { env: baseEnv(), fetchJson: idp.fetchJson, memberRegistry: { rootDir: memberRoot } },
      idp
    );
    expect(result).toMatchObject({ ok: false, view: { kind: 'suspended' } });
  });

  it.each([['a wrong state', { tamperState: true }, 'state_mismatch']])(
    'rejects %s',
    async (_label, options, code) => {
      seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
      const idp = makeIdp();
      const { result } = await runLogin(
        { env: baseEnv(), fetchJson: idp.fetchJson, memberRegistry: { rootDir: memberRoot } },
        idp,
        options
      );
      expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code } });
    }
  );

  it('rejects a nonce mismatch, wrong audience, wrong issuer and a forged signature', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    for (const mutate of [
      (c: Record<string, unknown>) => ({ ...c, nonce: 'replayed' }),
      (c: Record<string, unknown>) => ({ ...c, aud: 'someone-else' }),
      (c: Record<string, unknown>) => ({ ...c, iss: 'https://evil.example' }),
      (c: Record<string, unknown>) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 10 }),
    ]) {
      resetOidcLoginCachesForTests();
      const idp = makeIdp();
      const original = idp.state.tokenClaims;
      idp.state.tokenClaims = (nonce) => mutate(original(nonce));
      const { result } = await runLogin(
        { env: baseEnv(), fetchJson: idp.fetchJson, memberRegistry: { rootDir: memberRoot } },
        idp
      );
      expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code: 'token_invalid' } });
    }
    // Forged: valid claims, signature from a different key.
    resetOidcLoginCachesForTests();
    const idp = makeIdp();
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = (nonce: string) => {
      const head = b64({ alg: 'RS256', kid: 'k1' });
      const body = b64(idp.state.tokenClaims(nonce));
      return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), other.privateKey).toString('base64url')}`;
    };
    const wrapped: typeof idp.fetchJson = async (request) => {
      if (request.url === `${ISSUER}/token`) {
        const nonce = idp.state.nonceFor.get(request.form?.code ?? '') ?? '';
        return { id_token: forged(nonce) };
      }
      return idp.fetchJson(request);
    };
    const { result } = await runLogin(
      { env: baseEnv(), fetchJson: wrapped, memberRegistry: { rootDir: memberRoot } },
      idp
    );
    expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code: 'token_invalid' } });
  });

  it('reports a token exchange failure and an expired/missing transaction', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    const idp = makeIdp();
    idp.state.failToken = true;
    const { result } = await runLogin(
      { env: baseEnv(), fetchJson: idp.fetchJson, memberRegistry: { rootDir: memberRoot } },
      idp
    );
    expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code: 'exchange_failed' } });
    const missing = await completeOidcLogin(
      { surfaceId: 'concierge', query: { code: 'x', state: 'y' }, transactionCookie: null },
      { env: baseEnv(), fetchJson: idp.fetchJson }
    );
    expect(missing).toMatchObject({ ok: false, view: { kind: 'failed', code: 'expired' } });
  });

  it('a transaction cookie from another surface cannot complete this one', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    const idp = makeIdp();
    const deps: OidcLoginDeps = {
      env: baseEnv(),
      fetchJson: idp.fetchJson,
      memberRegistry: { rootDir: memberRoot },
    };
    const started = await startOidcLogin(
      {
        surfaceId: 'chronos-mirror-v2',
        requestOrigin: 'https://desk.example.com',
        loopback: false,
      },
      deps
    );
    if (started.ok === false) throw new Error('start failed');
    const url = new URL(started.location);
    idp.state.nonceFor.set('c', url.searchParams.get('nonce') ?? '');
    const result = await completeOidcLogin(
      {
        surfaceId: 'concierge',
        query: { code: 'c', state: url.searchParams.get('state') },
        transactionCookie: started.transactionCookie.value,
      },
      deps
    );
    expect(result).toMatchObject({ ok: false, view: { kind: 'failed', code: 'state_mismatch' } });
  });

  it('does not start when SSO is not configured and says what is missing', async () => {
    const started = await startOidcLogin(
      { surfaceId: 'concierge', requestOrigin: 'http://127.0.0.1:3050', loopback: true },
      { env: {} }
    );
    expect(started).toMatchObject({ ok: false, view: { kind: 'unconfigured' } });
  });
});

describe('handleSurfaceAuthRoute', () => {
  const req = (over: Partial<Parameters<typeof handleSurfaceAuthRoute>[0]>) => ({
    surfaceId: 'concierge',
    surfaceLabel: 'Concierge',
    method: 'GET',
    pathname: '/login',
    searchParams: new URLSearchParams(),
    requestOrigin: 'https://desk.example.com',
    loopback: false,
    ...over,
  });

  it('ignores paths outside the login flow', async () => {
    expect(
      await handleSurfaceAuthRoute(req({ pathname: '/api/me' }), { env: baseEnv() })
    ).toBeNull();
  });

  it('serves an explanatory page (not JSON) when SSO is unconfigured', async () => {
    const res = await handleSurfaceAuthRoute(req({}), { env: {} });
    expect(res?.status).toBe(200);
    expect(res?.headers['Content-Type']).toContain('text/html');
    expect(res?.body).toContain('KYBERION_OIDC_ISSUER');
    expect(res?.headers['Content-Security-Policy']).toContain("default-src 'none'");
    expect(res?.body).not.toContain('/setup/first-run');
  });

  it('offers first-run setup only when the adapter says it is open', async () => {
    const unconfigured = await handleSurfaceAuthRoute(
      req({ firstRunSetupHref: '/setup/first-run' }),
      { env: {} }
    );
    expect(unconfigured?.body).toContain('href="/setup/first-run"');
    const ready = await handleSurfaceAuthRoute(req({ firstRunSetupHref: '/setup/first-run' }), {
      env: baseEnv(),
    });
    expect(ready?.body).toContain('href="/setup/first-run"');
  });

  it('renders the sign-in button with a safe next and localizes to Japanese', async () => {
    const res = await handleSurfaceAuthRoute(
      req({
        searchParams: new URLSearchParams({ next: '//evil.example/x' }),
        acceptLanguage: 'ja-JP,ja;q=0.9',
      }),
      { env: baseEnv() }
    );
    expect(res?.body).toContain('でサインイン');
    expect(res?.body).toContain('href="/auth/start"');
    expect(res?.body).not.toContain('evil.example');
  });

  it('hops /auth/start to the callback origin so the transaction cookie lands on the IdP return host', async () => {
    const start = await handleSurfaceAuthRoute(
      req({
        pathname: '/auth/start',
        requestOrigin: 'http://127.0.0.1:3000',
        searchParams: new URLSearchParams({ next: '/settings' }),
      }),
      { env: baseEnv({ KYBERION_OIDC_PUBLIC_BASE_URL: 'http://localhost:3000' }) }
    );
    expect(start?.status).toBe(302);
    expect(start?.headers.Location).toBe('http://localhost:3000/auth/start?next=%2Fsettings');
    expect(start?.setCookies).toEqual([]);
  });

  it('keeps a loopback browser on its own host (127.0.0.1 is not rewritten to localhost)', async () => {
    const idp = makeIdp();
    const start = await handleSurfaceAuthRoute(
      req({ pathname: '/auth/start', requestOrigin: 'http://127.0.0.1:3000', loopback: true }),
      {
        env: { ...baseEnv(), KYBERION_OIDC_PUBLIC_BASE_URL: '' },
        fetchJson: idp.fetchJson,
      }
    );
    expect(start?.status).toBe(302);
    const authorize = new URL(start!.headers.Location!);
    expect(authorize.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:3000/auth/callback');
    expect(start!.setCookies).toHaveLength(1);
  });

  it('completes the whole flow: start → callback sets an HttpOnly session cookie and redirects to next', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    const idp = makeIdp();
    const deps: OidcLoginDeps = {
      env: baseEnv(),
      fetchJson: idp.fetchJson,
      memberRegistry: { rootDir: memberRoot },
    };
    const start = await handleSurfaceAuthRoute(
      req({ pathname: '/auth/start', searchParams: new URLSearchParams({ next: '/settings' }) }),
      deps
    );
    expect(start?.status).toBe(302);
    const authorize = new URL(start!.headers.Location!);
    idp.state.nonceFor.set('code-9', authorize.searchParams.get('nonce') ?? '');
    const txCookie = start!.setCookies[0]!;
    expect(txCookie).toContain('HttpOnly');
    expect(txCookie).toContain('Secure');
    const cookieHeader = txCookie.split(';')[0]!;
    const callback = await handleSurfaceAuthRoute(
      req({
        pathname: '/auth/callback',
        searchParams: new URLSearchParams({
          code: 'code-9',
          state: authorize.searchParams.get('state') ?? '',
        }),
        cookieHeader,
      }),
      deps
    );
    expect(callback?.status).toBe(302);
    expect(callback?.headers.Location).toBe('/settings');
    const session = callback!.setCookies.find((c) => c.startsWith(`${SURFACE_SESSION_COOKIE}=`))!;
    expect(session).toContain('HttpOnly');
    expect(session).toContain('SameSite=Lax');
    expect(session).toContain('Secure');
    const token = extractSurfaceSessionToken(session.split(';')[0]);
    expect(verifyBrowserSessionToken(token, { env: baseEnv() })?.sub).toBe('idp-subject-1');
    // The transaction cookie is cleared.
    expect(
      callback!.setCookies.some((c) => c.includes('Max-Age=0') && c.startsWith('kyberion_oidc_tx_'))
    ).toBe(true);
  });

  it('self-link: startSurfaceIdentityLink → callback binds through the injected writer', async () => {
    seedMember(null);
    const idp = makeIdp();
    const linkIdentity = vi.fn(
      (memberId: string, identity: { issuer: string; subject: string }) => {
        const member = readMemberProfile(memberId, { rootDir: memberRoot })!;
        safeWriteFile(
          `${memberRoot}/knowledge/personal/members/${memberId}.json`,
          JSON.stringify({ ...member, external_identities: [identity] })
        );
      }
    );
    const deps: OidcLoginDeps = {
      env: baseEnv(),
      fetchJson: idp.fetchJson,
      memberRegistry: { rootDir: memberRoot },
      linkIdentity,
    };
    const start = await startSurfaceIdentityLink(
      {
        surfaceId: 'concierge',
        requestOrigin: 'https://desk.example.com',
        loopback: false,
        linkMemberId: 'carol',
        next: '/setup/sso?linked=1',
      },
      deps
    );
    if (start.ok === false) throw new Error('link start failed');
    const txCookie = start.setCookies[0]!;
    expect(txCookie).toContain('HttpOnly');
    expect(txCookie).toContain('Secure');
    expect(txCookie).toContain('SameSite=Lax');
    const authorize = new URL(start.location);
    idp.state.nonceFor.set('code-l', authorize.searchParams.get('nonce') ?? '');
    const callback = await handleSurfaceAuthRoute(
      req({
        pathname: '/auth/callback',
        searchParams: new URLSearchParams({
          code: 'code-l',
          state: authorize.searchParams.get('state') ?? '',
        }),
        cookieHeader: txCookie.split(';')[0]!,
      }),
      deps
    );
    expect(callback?.status).toBe(302);
    expect(callback?.headers.Location).toBe('/setup/sso?linked=1');
    expect(linkIdentity).toHaveBeenCalledWith('carol', {
      issuer: ISSUER,
      subject: 'idp-subject-1',
    });
    expect(callback!.setCookies.some((c) => c.startsWith(`${SURFACE_SESSION_COOKIE}=`))).toBe(true);
  });

  it('unbound and suspended screens offer a way out and tell the admin where to bind', async () => {
    const { renderSurfaceLoginPage } = await import('./surface-login-pages.js');
    const unbound = renderSurfaceLoginPage({
      surfaceLabel: 'Concierge',
      locale: 'en',
      view: { kind: 'unbound', issuer: 'https://idp.example', subject: '<b>x</b>' },
    });
    expect(unbound).toContain('href="/login"');
    expect(unbound).toContain('Organization and members');
    expect(unbound).not.toContain('<b>x</b>');
    const suspended = renderSurfaceLoginPage({
      surfaceLabel: 'Concierge',
      locale: 'en',
      view: { kind: 'suspended' },
    });
    expect(suspended).toContain('href="/login"');
  });

  it('logout clears the session cookie', async () => {
    const res = await handleSurfaceAuthRoute(req({ pathname: '/logout' }), { env: baseEnv() });
    expect(res?.status).toBe(302);
    expect(res?.headers.Location).toBe('/login?signedout=1');
    expect(parseCookieHeader(res!.setCookies[0])[SURFACE_SESSION_COOKIE]).toBe('');
    expect(res!.setCookies[0]).toContain('Max-Age=0');
  });
});

describe('browser-session authn provider', () => {
  const env = baseEnv();

  function mint(subject: string, ttlSeconds = 600, now?: number) {
    return mintBrowserSessionToken(
      { idpIssuer: ISSUER, subject, ttlSeconds },
      { env, ...(now ? { now } : {}) }
    ).token;
  }
  const resolveSession = (token: string, extra: Record<string, unknown> = {}) =>
    resolveAuthnPrincipal(
      { credential: { type: 'bearer', token } },
      {
        providerIds: ['browser-session'],
        deps: { env, memberRegistry: { rootDir: memberRoot }, ...extra },
      }
    );

  it('resolves a bound member and re-reads the registry on every request', () => {
    seedMember({ issuer: ISSUER, subject: 's1' });
    const resolution = resolveSession(mint('s1'));
    expect(resolution.principal).toMatchObject({
      memberId: 'carol',
      provider: 'browser-session',
      source: 'oidc',
      role: 'readonly',
      tenantSlugs: ['acme-corp'],
    });
    // Suspension takes effect on the next request even though the cookie is unchanged.
    const token = mint('s1');
    seedMember({ issuer: ISSUER, subject: 's1' }, 'suspended');
    expect(() => resolveSession(token)).toThrow(/suspended/);
  });

  it('rejects an unbound subject instead of degrading to the ext- path', () => {
    seedMember(null);
    expect(() => resolveSession(mint('nobody'))).toThrow(/not a bound member/);
  });

  it('rejects a tampered signature and an expired session', () => {
    seedMember({ issuer: ISSUER, subject: 's1' });
    const token = mint('s1');
    const tampered = `${token.slice(0, -4)}AAAA`;
    expect(() => resolveSession(tampered)).toThrow(/invalid or expired/);
    const expired = mint('s1', 60, Date.now() - 3_600_000);
    expect(() => resolveSession(expired)).toThrow(/invalid or expired/);
  });

  it('rejects a token signed with a different secret', () => {
    seedMember({ issuer: ISSUER, subject: 's1' });
    const foreign = mintBrowserSessionToken(
      { idpIssuer: ISSUER, subject: 's1', ttlSeconds: 600 },
      { env: { ...env, KYBERION_SESSION_SECRET: 'another-secret-another-secret-0123456789' } }
    ).token;
    expect(() => resolveSession(foreign)).toThrow(/invalid or expired/);
  });

  it('is not eligible without a signing key (falls through instead of judging)', () => {
    expect(() =>
      resolveAuthnPrincipal(
        { credential: { type: 'bearer', token: 'kys1.a.b' } },
        { providerIds: ['browser-session'], deps: { env: {} } }
      )
    ).toThrow();
  });
});

describe('Google / Microsoft Entra specifics', () => {
  it("accepts Google's scheme-less iss spelling but binds against the configured issuer", async () => {
    seedMember({ issuer: 'https://accounts.google.com', subject: 'g-1' });
    resetOidcLoginCachesForTests();
    const google = 'https://accounts.google.com';
    const fetchJson: NonNullable<OidcLoginDeps['fetchJson']> = async (request) => {
      if (request.url === `${google}/.well-known/openid-configuration`) {
        return {
          issuer: google,
          authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
          token_endpoint: 'https://oauth2.googleapis.com/token',
          jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        };
      }
      if (request.url === 'https://www.googleapis.com/oauth2/v3/certs') return { keys: [jwk] };
      if (request.url === 'https://oauth2.googleapis.com/token') {
        return {
          id_token: idToken({
            iss: 'accounts.google.com',
            aud: CLIENT_ID,
            sub: 'g-1',
            nonce: nonceBox.value,
            exp: Math.floor(Date.now() / 1000) + 600,
          }),
        };
      }
      throw new Error(`unexpected ${request.url}`);
    };
    const nonceBox = { value: '' };
    const deps: OidcLoginDeps = {
      env: baseEnv({ KYBERION_OIDC_ISSUER: google }),
      fetchJson,
      memberRegistry: { rootDir: memberRoot },
    };
    const started = await startOidcLogin(
      { surfaceId: 'concierge', requestOrigin: 'https://desk.example.com', loopback: false },
      deps
    );
    if (started.ok === false) throw new Error('start failed');
    const url = new URL(started.location);
    nonceBox.value = url.searchParams.get('nonce') ?? '';
    const result = await completeOidcLogin(
      {
        surfaceId: 'concierge',
        query: { code: 'c', state: url.searchParams.get('state') },
        transactionCookie: started.transactionCookie.value,
      },
      deps
    );
    expect(result).toMatchObject({ ok: true, memberId: 'carol' });
  });

  it('explains that Entra /common cannot be used (templated issuer in discovery)', async () => {
    resetOidcLoginCachesForTests();
    const common = 'https://login.microsoftonline.com/common/v2.0';
    const fetchJson: NonNullable<OidcLoginDeps['fetchJson']> = async () => ({
      issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
      authorization_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      token_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      jwks_uri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
    });
    const audited: string[] = [];
    const started = await startOidcLogin(
      { surfaceId: 'concierge', requestOrigin: 'https://desk.example.com', loopback: false },
      {
        env: baseEnv({ KYBERION_OIDC_ISSUER: common }),
        fetchJson,
        audit: (event) => audited.push(event.reason ?? ''),
      }
    );
    expect(started).toMatchObject({ ok: false, view: { kind: 'failed', code: 'idp_error' } });
    expect(audited.join(' ')).toContain('tenant-specific issuer');
  });
});

describe('review hardening', () => {
  const env = baseEnv();

  it('a session whose IdP sub looks like user:<member> cannot name a member without a binding', async () => {
    // carol exists and is active, but bound to a DIFFERENT subject.
    seedMember({ issuer: ISSUER, subject: 'someone-else' });
    const token = mintBrowserSessionToken(
      { idpIssuer: ISSUER, subject: 'user:carol', ttlSeconds: 600 },
      { env }
    ).token;
    expect(() =>
      resolveAuthnPrincipal(
        { credential: { type: 'bearer', token } },
        { providerIds: ['browser-session'], deps: { env, memberRegistry: { rootDir: memberRoot } } }
      )
    ).toThrow(/not a bound member/);
    // ...and the login callback refuses to mint one in the first place.
    const idp = makeIdp();
    idp.state.tokenClaims = (nonce) => ({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: 'user:carol',
      nonce,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const { result } = await runLogin(
      { env, fetchJson: idp.fetchJson, memberRegistry: { rootDir: memberRoot } },
      idp
    );
    expect(result).toMatchObject({ ok: false, view: { kind: 'unbound' } });
  });

  it('treats a short session secret as not configured', () => {
    const weak = baseEnv({ KYBERION_SESSION_SECRET: 'too-short' });
    expect(resolveOidcLoginConfig({ env: weak }).missing).toContain(
      'KYBERION_SESSION_SECRET (>= 32 bytes)'
    );
    expect(() =>
      mintBrowserSessionToken({ idpIssuer: ISSUER, subject: 's', ttlSeconds: 60 }, { env: weak })
    ).toThrow(/no browser session signing key/);
  });

  it('rejects an id_token with a foreign azp, and any non-RS256/ES256 alg', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    const idpAzp = makeIdp();
    const original = idpAzp.state.tokenClaims;
    idpAzp.state.tokenClaims = (nonce) => ({ ...original(nonce), azp: 'another-client' });
    const azp = await runLogin(
      { env, fetchJson: idpAzp.fetchJson, memberRegistry: { rootDir: memberRoot } },
      idpAzp
    );
    expect(azp.result).toMatchObject({
      ok: false,
      view: { kind: 'failed', code: 'token_invalid' },
    });

    resetOidcLoginCachesForTests();
    const idpAlg = makeIdp();
    const hs = (nonce: string) => {
      const head = b64({ alg: 'HS256', kid: 'k1' });
      const body = b64(idpAlg.state.tokenClaims(nonce));
      return `${head}.${body}.sig`;
    };
    const wrapped: typeof idpAlg.fetchJson = async (request) =>
      request.url === `${ISSUER}/token`
        ? { id_token: hs(idpAlg.state.nonceFor.get(request.form?.code ?? '') ?? '') }
        : idpAlg.fetchJson(request);
    const alg = await runLogin(
      {
        env: { ...env, KYBERION_OIDC_ALLOW_HS256: '1' },
        fetchJson: wrapped,
        memberRegistry: { rootDir: memberRoot },
      },
      idpAlg
    );
    expect(alg.result).toMatchObject({
      ok: false,
      view: { kind: 'failed', code: 'token_invalid' },
    });
  });

  it('marks cookies Secure from the declared public origin even when the request origin is http (TLS proxy)', async () => {
    seedMember({ issuer: ISSUER, subject: 'idp-subject-1' });
    const idp = makeIdp();
    const deps: OidcLoginDeps = {
      env,
      fetchJson: idp.fetchJson,
      memberRegistry: { rootDir: memberRoot },
    };
    const start = await handleSurfaceAuthRoute(
      {
        surfaceId: 'concierge',
        surfaceLabel: 'Concierge',
        method: 'GET',
        pathname: '/auth/start',
        searchParams: new URLSearchParams(),
        requestOrigin: 'http://internal-app:3050',
        loopback: false,
      },
      deps
    );
    expect(start?.setCookies[0]).toContain('Secure');
    const logout = await handleSurfaceAuthRoute(
      {
        surfaceId: 'concierge',
        surfaceLabel: 'Concierge',
        method: 'GET',
        pathname: '/logout',
        searchParams: new URLSearchParams(),
        requestOrigin: 'http://internal-app:3050',
        loopback: false,
      },
      deps
    );
    expect(logout?.setCookies[0]).toContain('Secure');
  });
});

describe('follow-ups: rate limit, 405, retry link, cross-site logout', () => {
  const base = {
    surfaceId: 'concierge',
    surfaceLabel: 'Concierge',
    method: 'GET',
    pathname: '/login',
    searchParams: new URLSearchParams(),
    requestOrigin: 'https://desk.example.com',
    loopback: false,
  };
  const env = baseEnv();
  beforeEach(() => resetSurfaceAuthRateLimitForTests());

  it('rate-limits a client after the per-client budget and sends Retry-After', async () => {
    // Small injected limits keep this off wall-clock-sensitive loop counts:
    // hundreds of route calls pass locally and still hit the 30s CI timeout
    // on a loaded shared runner (kyberion-development-practices §2).
    resetSurfaceAuthRateLimitForTests(undefined, { client_limit: 4 });
    let last;
    for (let i = 0; i < 5; i++) {
      last = await handleSurfaceAuthRoute(
        { ...base, clientKey: '203.0.113.9' },
        { env, now: 1_000 }
      );
    }
    expect(last?.status).toBe(429);
    expect(last?.headers['Retry-After']).toBe('60');
    // another client is unaffected, and the window resets.
    const other = await handleSurfaceAuthRoute(
      { ...base, clientKey: '203.0.113.10' },
      { env, now: 1_000 }
    );
    expect(other?.status).toBe(200);
    const later = await handleSurfaceAuthRoute(
      { ...base, clientKey: '203.0.113.9' },
      { env, now: 70_000 }
    );
    expect(later?.status).toBe(200);
  });

  it('caps the whole surface so rotating client keys cannot mint fresh budgets', async () => {
    resetSurfaceAuthRateLimitForTests(undefined, { surface_limit: 8 });
    let denied = 0;
    for (let i = 0; i < 12; i++) {
      const res = await handleSurfaceAuthRoute(
        { ...base, clientKey: `k-${i}` },
        { env, now: 2_000 }
      );
      if (res?.status === 429) denied += 1;
    }
    expect(denied).toBeGreaterThan(0);
  });

  it('exempts loopback from the surface and per-client ceilings', async () => {
    resetSurfaceAuthRateLimitForTests(undefined, { client_limit: 2, surface_limit: 4 });
    for (let i = 0; i < 12; i++) {
      const res = await handleSurfaceAuthRoute(
        { ...base, loopback: true, clientKey: '127.0.0.1' },
        { env, now: 4_000 }
      );
      expect(res?.status).toBe(200);
    }
  });

  it('applies only the surface ceiling to an indistinguishable shared caller', async () => {
    resetSurfaceAuthRateLimitForTests(undefined, { client_limit: 3, surface_limit: 8 });
    // Past the per-client budget the shared caller is still served (no
    // per-client cap on an unknown caller)...
    let last;
    for (let i = 0; i < 7; i++) {
      last = await handleSurfaceAuthRoute({ ...base, clientKey: 'shared' }, { env, now: 5_000 });
    }
    expect(last?.status).toBe(200);
    // ...until the whole-surface ceiling.
    for (let i = 0; i < 5; i++) {
      last = await handleSurfaceAuthRoute({ ...base, clientKey: 'shared' }, { env, now: 5_000 });
    }
    expect(last?.status).toBe(429);
  });

  it('evicts the least recently used bucket, so key rotation cannot reset a hot client', async () => {
    resetSurfaceAuthRateLimitForTests(50, { client_limit: 4 });
    const hot = { ...base, clientKey: '198.51.100.7' };
    for (let i = 0; i < 4; i++) await handleSurfaceAuthRoute(hot, { env, now: 6_000 });
    // Rotate far more keys than the tracker holds; the hot client keeps being touched.
    for (let i = 0; i < 70; i++) {
      await handleSurfaceAuthRoute(
        { ...base, surfaceId: `other-${i % 20}`, clientKey: `rot-${i}` },
        { env, now: 6_000 }
      );
      if (i % 5 === 0) await handleSurfaceAuthRoute(hot, { env, now: 6_000 });
    }
    expect((await handleSurfaceAuthRoute(hot, { env, now: 6_000 }))?.status).toBe(429);
  });

  it('does not rate-limit when the adapter supplies no client key (Express surfaces limit at the HTTP layer)', async () => {
    resetSurfaceAuthRateLimitForTests(undefined, { surface_limit: 4 });
    for (let i = 0; i < 8; i++) {
      const res = await handleSurfaceAuthRoute(base, { env, now: 3_000 });
      expect(res?.status).toBe(200);
    }
  });

  it('answers a wrong method with 405, Allow and an accurate message (not "expired")', async () => {
    const res = await handleSurfaceAuthRoute(
      { ...base, method: 'DELETE', pathname: '/auth/start' },
      { env }
    );
    expect(res?.status).toBe(405);
    expect(res?.headers.Allow).toBe('GET, HEAD');
    expect(res?.body).toContain('not supported');
    expect(res?.body).not.toContain('expired');
  });

  it('keeps next and lang on the retry link after a failure', async () => {
    const res = await handleSurfaceAuthRoute(
      {
        ...base,
        pathname: '/auth/callback',
        searchParams: new URLSearchParams({
          next: '/settings',
          lang: 'ja',
          error: 'access_denied',
        }),
      },
      { env }
    );
    expect(res?.body).toContain('href="/login?next=%2Fsettings&amp;lang=ja"');
    // an unsafe next never survives
    const unsafe = await handleSurfaceAuthRoute(
      {
        ...base,
        pathname: '/auth/callback',
        searchParams: new URLSearchParams({ next: '//evil.example', error: 'x' }),
      },
      { env }
    );
    expect(unsafe?.body).toContain('href="/login"');
  });

  it('ignores a cross-site logout but honours a same-site one', async () => {
    const cross = await handleSurfaceAuthRoute(
      { ...base, pathname: '/logout', secFetchSite: 'cross-site' },
      { env }
    );
    expect(cross?.status).toBe(403);
    expect(cross?.body).toContain('another site');
    expect(cross?.setCookies).toEqual([]);
    const same = await handleSurfaceAuthRoute(
      { ...base, pathname: '/logout', secFetchSite: 'same-origin' },
      { env }
    );
    expect(same?.setCookies[0]).toContain('Max-Age=0');
    const none = await handleSurfaceAuthRoute({ ...base, pathname: '/logout' }, { env });
    expect(none?.setCookies[0]).toContain('Max-Age=0');
  });

  it('rejects a same-site (sibling subdomain) logout and falls back to Origin/Referer without Sec-Fetch-Site', async () => {
    const sibling = await handleSurfaceAuthRoute(
      { ...base, pathname: '/logout', secFetchSite: 'same-site' },
      { env }
    );
    expect(sibling?.setCookies).toEqual([]);
    const foreign = await handleSurfaceAuthRoute(
      { ...base, pathname: '/logout', referrerOrigin: 'https://evil.example.net/page' },
      { env }
    );
    expect(foreign?.status).toBe(403);
    expect(foreign?.setCookies).toEqual([]);
    const own = await handleSurfaceAuthRoute(
      { ...base, pathname: '/logout', referrerOrigin: 'https://desk.example.com/settings' },
      { env }
    );
    expect(own?.setCookies[0]).toContain('Max-Age=0');
    const typed = await handleSurfaceAuthRoute(
      { ...base, pathname: '/logout', secFetchSite: 'none' },
      { env }
    );
    expect(typed?.setCookies[0]).toContain('Max-Age=0');
  });
});
