import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../foundation/hash.js';

/**
 * TR-01: the operations console (served by Concierge since
 * MSN-KYBERION-SERVER-20261104) runs under SYSTEM_ROLE=concierge, which cannot
 * read the personal tier. The chronos-access token registry is read through the
 * dedicated `chronos_token_registry_reader` role, whose only grant is that one
 * file. These tests run the real secure-io / tier-guard / secret-guard stack
 * against a hermetic KYBERION_ROOT with a copy of the checked-in governance
 * policies (knowledge/product/governance, schemas) and holds its own personal tier.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ENV_KEYS = [
  'KYBERION_ROOT',
  'SYSTEM_ROLE',
  'MISSION_ROLE',
  'KYBERION_BASE_ROLE',
  'MISSION_ID',
  'KYBERION_SECRET_ENCRYPTION',
  'KYBERION_TENANT',
] as const;
const REGISTRY_RELATIVE = 'knowledge/personal/connections/chronos-access.json';

let root = '';
const original: Record<string, string | undefined> = {};

function runtimeToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex');
  return { token, hash: sha256Hex(token) };
}

type LoadedModules = {
  authority: typeof import('../authority.js');
  registry: typeof import('../authn/chronos-access-registry.js');
  tierGuard: typeof import('../tier-guard.js');
  secureIo: typeof import('../secure-io.js');
};

// Imported ONCE per file, after KYBERION_ROOT is set (path-resolver binds the
// root at import time). Re-importing the secure-io / tier-guard / authority
// stack per test with vi.resetModules() repeated its module initialisation
// every test (operations-hygiene-runbook §5). Per-test state is reset through
// the modules' own seam (resetRoleAssumptionPolicyCache) in loadModules().
let modules: LoadedModules;

async function loadModules(): Promise<LoadedModules> {
  modules.authority.resetRoleAssumptionPolicyCache();
  return modules;
}

describe('TR-01 chronos_token_registry_reader', () => {
  let issued: { token: string; hash: string };

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kyberion-chronos-token-reader-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"hermetic"}\n');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# hermetic\n');
    fs.mkdirSync(path.join(root, 'knowledge', 'personal', 'connections'), { recursive: true });
    fs.mkdirSync(path.join(root, 'knowledge', 'personal', 'tenants'), { recursive: true });
    // Copied, not linked: secure-io refuses symlinked governance paths
    // (policy engine, seam provider selection).
    for (const dir of ['governance', 'schemas']) {
      fs.cpSync(
        path.join(REPO_ROOT, 'knowledge', 'product', dir),
        path.join(root, 'knowledge', 'product', dir),
        { recursive: true }
      );
    }
    issued = runtimeToken();
    fs.writeFileSync(
      path.join(root, REGISTRY_RELATIVE),
      JSON.stringify({
        tokens: [{ token_hash: issued.hash, role: 'readonly', tenant_slugs: ['acme-corp'] }],
      })
    );
    fs.writeFileSync(
      path.join(root, 'knowledge/personal/connections/other-service.json'),
      '{"api":"placeholder"}\n'
    );
    fs.writeFileSync(path.join(root, 'knowledge/personal/tenants/acme-corp.json'), '{}\n');
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.KYBERION_ROOT = root;
    modules = {
      authority: await import('../authority.js'),
      registry: await import('../authn/chronos-access-registry.js'),
      tierGuard: await import('../tier-guard.js'),
      secureIo: await import('../secure-io.js'),
    };
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Per-test isolation: no test inherits a role/persona left by another;
    // afterAll restores the values saved in beforeAll.
    for (const key of ENV_KEYS) {
      if (key !== 'KYBERION_ROOT') delete process.env[key];
    }
    process.env.SYSTEM_ROLE = 'concierge';
  });

  it('reads the registry under the ambient concierge role through the self-bound connections grant', async () => {
    const { registry } = await loadModules();
    // secretGuard.loadConnectionDocument re-enters the declared
    // personal_connections_store grant itself, so ambient callers reach the
    // connection document: the grant's declared scope, not the caller's tier
    // permission, is the boundary now.
    const registrations = registry.readChronosTokenRegistrations();
    expect(registrations).not.toBeNull();
    expect(registry.findChronosTokenRegistration(issued.token, registrations ?? [])).toMatchObject({
      role: 'readonly',
      tenant_slugs: ['acme-corp'],
    });
  });

  it('reads the registry under SYSTEM_ROLE=concierge through the reader role', async () => {
    const { authority, registry } = await loadModules();
    const registrations = authority.withStoreGrant(
      registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE,
      () => registry.readChronosTokenRegistrations()
    );
    expect(registrations).not.toBeNull();
    expect(registry.findChronosTokenRegistration(issued.token, registrations ?? [])).toMatchObject({
      role: 'readonly',
      tenant_slugs: ['acme-corp'],
    });
  });

  it('authenticates from system scope without exposing other personal connections to a tenant', async () => {
    const { authority, registry, secureIo } = await loadModules();
    process.env.KYBERION_TENANT = 'acme-corp';
    expect(() =>
      authority.withStoreGrant(registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE, () =>
        registry.readChronosTokenRegistrations()
      )
    ).toThrow('CREDENTIAL_CONNECTION_DENIED');
    const registrations = authority.withStoreGrant(
      registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE,
      () => {
        expect(() =>
          secureIo.withSensitivePathMediation(() =>
            secureIo.safeReadFile(
              path.join(root, 'knowledge/personal/connections/other-service.json')
            )
          )
        ).toThrow();
        return registry.readChronosTokenRegistrations();
      },
      { tenantSlug: '' }
    );
    expect(registry.findChronosTokenRegistration(issued.token, registrations ?? [])?.role).toBe(
      'readonly'
    );
    expect(authority.resolveIdentityContext().tenantSlug).toBe('acme-corp');
  });

  it('may be assumed only by the surfaces that read the registry', async () => {
    const { authority, registry } = await loadModules();
    for (const systemRole of ['concierge']) {
      expect(
        authority.isRoleAssumptionAllowed(systemRole, registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE),
        systemRole
      ).toBe(true);
    }
    // computer_surface / presence_studio pass `registrations: null` to the
    // authn seam and never read the registry.
    // The Chronos compatibility app only redirects to Concierge.
    for (const systemRole of [
      'chronos_mirror_v2',
      'computer_surface',
      'presence_studio',
      'slack_bridge',
    ]) {
      expect(
        authority.isRoleAssumptionAllowed(systemRole, registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE),
        systemRole
      ).toBe(false);
    }
  });

  it('grants nothing beyond reading that single file', async () => {
    const { authority, registry, tierGuard } = await loadModules();
    const abs = (relative: string) => path.join(root, relative);
    const verdicts = authority.withStoreGrant(registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE, () => ({
      persona: authority.resolveIdentityContext().baseRole,
      readRegistry: tierGuard.validateReadPermission(abs(REGISTRY_RELATIVE)).allowed,
      readOtherConnection: tierGuard.validateReadPermission(
        abs('knowledge/personal/connections/other-service.json')
      ).allowed,
      readSibling: tierGuard.validateReadPermission(
        abs('knowledge/personal/connections/chronos-access.json.bak')
      ).allowed,
      readTenant: tierGuard.validateReadPermission(abs('knowledge/personal/tenants/acme-corp.json'))
        .allowed,
      readConfidential: tierGuard.validateReadPermission(
        abs('knowledge/confidential/acme-corp/notes.md')
      ).allowed,
      writeRegistry: tierGuard.validateWritePermission(abs(REGISTRY_RELATIVE)).allowed,
      writePersonal: tierGuard.validateWritePermission(abs('knowledge/personal/notes.md')).allowed,
      writeChronosCoordination: tierGuard.validateWritePermission(
        abs('active/shared/coordination/chronos/state.json')
      ).allowed,
      writeProduct: tierGuard.validateWritePermission(
        abs('knowledge/product/governance/security-policy.json')
      ).allowed,
    }));
    expect(verdicts).toEqual({
      persona: 'worker',
      readRegistry: true,
      readOtherConnection: false,
      readSibling: false,
      readTenant: false,
      readConfidential: false,
      writeRegistry: false,
      writePersonal: false,
      writeChronosCoordination: false,
      writeProduct: false,
    });
  });

  it('decrypts an encrypted-at-rest registry under the reader role (persona worker)', async () => {
    const { authority, registry } = await loadModules();
    const encryption = await import('../secret/secret-encryption.js');
    const registryPath = path.join(root, REGISTRY_RELATIVE);
    const plaintext = fs.readFileSync(registryPath, 'utf8');
    encryption.overrideSecretEncryptionKeyForTests(randomBytes(32));
    try {
      const envelope = encryption.encryptConnectionDocument(
        JSON.parse(plaintext) as Record<string, unknown>
      );
      expect(encryption.isEncryptedConnectionEnvelope(envelope)).toBe(true);
      fs.writeFileSync(registryPath, `${JSON.stringify(envelope)}\n`);
      expect(fs.readFileSync(registryPath, 'utf8')).not.toContain(issued.hash);

      const result = authority.withStoreGrant(registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE, () => ({
        persona: authority.resolveIdentityContext().baseRole,
        registrations: registry.readChronosTokenRegistrations(),
      }));
      expect(result.persona).toBe('worker');
      expect(
        registry.findChronosTokenRegistration(issued.token, result.registrations ?? [])
      ).toMatchObject({ role: 'readonly', tenant_slugs: ['acme-corp'] });
    } finally {
      encryption.overrideSecretEncryptionKeyForTests(null);
      fs.writeFileSync(registryPath, plaintext);
    }
  });

  it('reads the registry as the reader role through the authn seam (deps.registrations unset)', async () => {
    process.env.SYSTEM_ROLE = 'concierge';
    process.env.KYBERION_TENANT = 'acme-corp';
    // No vi.resetModules(): nothing else in this file loads surface-authn, so
    // its first import below binds the mocked registry while authority stays
    // the shared instance. A second module generation here would re-register
    // its own role validator and root-scope provider in the process-global
    // execution-scope registry and break the tests that run after it.
    const rolesDuringRead: Array<string | undefined> = [];
    vi.doMock('../authn/chronos-access-registry.js', async () => {
      const actual = await vi.importActual<typeof import('../authn/chronos-access-registry.js')>(
        '../authn/chronos-access-registry.js'
      );
      const { resolveRole } = await import('../authority.js');
      return {
        ...actual,
        readChronosTokenRegistrations: () => {
          rolesDuringRead.push(resolveRole());
          return actual.readChronosTokenRegistrations();
        },
      };
    });
    try {
      const authority = await import('../authority.js');
      authority.resetRoleAssumptionPolicyCache();
      const { resolveAuthnSurfaceViewerScope } = await import('../surface/surface-authn.js');
      // No `registrations` key: the registry-token provider reads the registry.
      const { scope, principal } = resolveAuthnSurfaceViewerScope({
        token: issued.token,
        local: false,
        serverTenant: 'acme-corp',
        surface: 'concierge',
      });
      expect(principal.provider).toBe('registry-token');
      expect(scope).toMatchObject({
        role: 'readonly',
        tenantSlugs: ['acme-corp'],
        source: 'token',
      });
      expect(rolesDuringRead.length).toBeGreaterThan(0);
      expect(new Set(rolesDuringRead)).toEqual(new Set(['chronos_token_registry_reader']));
      expect(authority.resolveRole()).toBe('concierge');
    } finally {
      vi.doUnmock('../authn/chronos-access-registry.js');
    }
  });

  it('stores a registration through the governed writer via the self-bound connections grant', async () => {
    const { authority, registry } = await loadModules();
    // issueChronosAccessToken -> secretGuard.storeConnectionDocument re-enters
    // the declared personal_connections_store grant itself, so the write no
    // longer depends on the outer scope's write surface.
    authority.withStoreGrant(registry.CHRONOS_TOKEN_REGISTRY_READER_ROLE, () =>
      registry.issueChronosAccessToken({ role: 'readonly', tenantSlugs: ['acme-corp'] })
    );
    const stored = JSON.parse(fs.readFileSync(path.join(root, REGISTRY_RELATIVE), 'utf8')) as {
      tokens: unknown[];
    };
    expect(stored.tokens).toHaveLength(2);
  });
});
