import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { validateReadPermission, validateWritePermission } from '../tier-guard.js';
import * as pathResolver from '../path-resolver.js';
// Install the full identity resolver the production read path uses.
import { withExecutionContext, withStoreGrant } from '../authority.js';

// Disclosure grants and tier-guard denials record to the audit chain; keep it hermetic.
vi.mock('../governance/audit-chain.js', async (original) => {
  const actual = await original<typeof import('../governance/audit-chain.js')>();
  return {
    ...actual,
    auditChain: {
      ...actual.auditChain,
      record: vi.fn(),
      recordDurable: vi.fn(),
      recordDeferrable: vi.fn(),
    },
  };
});

const ROOT = pathResolver.rootDir();
const GRANT = 'host_session_recall_reader';
const ENV_KEYS = [
  'KYBERION_TENANT',
  'KYBERION_BASE_ROLE',
  'MISSION_ROLE',
  'SYSTEM_ROLE',
  'KYBERION_SUDO',
  'MISSION_ID',
  'KYBERION_TENANT_SCOPE_REQUIRED',
  'KYBERION_ENTITY_GOVERNANCE',
] as const;

const at = (relative: string): string => path.join(ROOT, relative);

describe('tier-guard host_session_recall_reader store grant (MSN-MEMORY-REACH B1b)', () => {
  // Opened as knowledge/host-session-recall.ts opens it: bound to the session's tenant.
  const itGrant = (name: string, body: () => void) =>
    it(name, () => withStoreGrant(GRANT, body, { tenantSlug: 'acme-corp' }));
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.KYBERION_TENANT = 'acme-corp';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  itGrant("reads the bound tenant's profile, promoted lanes and charters", () => {
    for (const relative of [
      'knowledge/personal/tenants/acme-corp.json',
      'knowledge/confidential/acme-corp/evolution/wisdom/mem-1.md',
      'knowledge/confidential/acme-corp/charters/chr-1.json',
    ])
      expect(validateReadPermission(at(relative)), relative).toEqual({ allowed: true });
  });

  itGrant('refuses another tenant, confidential/common and every other personal file', () => {
    for (const relative of [
      'knowledge/confidential/other-corp/evolution/wisdom/mem-1.md',
      'knowledge/personal/tenants/other-corp.json',
      'knowledge/confidential/common/evolution/wisdom/mem-1.md',
      'knowledge/personal/my-identity.json',
      'knowledge/personal/owners/someone/wisdom/generated/mem-1.md',
    ])
      expect(validateReadPermission(at(relative)).allowed, relative).toBe(false);
  });

  itGrant('reads nothing else of the bound tenant: secrets, entity subtrees, sources', () => {
    for (const relative of [
      'knowledge/confidential/acme-corp/connections/peer-network.json',
      'knowledge/confidential/acme-corp/organizations/org-x/evolution/wisdom/mem-1.md',
      'knowledge/confidential/acme-corp/projects/prj-x/notes.md',
      'knowledge/confidential/acme-corp/sources/contract.md',
      'knowledge/confidential/acme-corp/locale.json',
    ])
      expect(validateReadPermission(at(relative)).allowed, relative).toBe(false);
  });

  itGrant('writes nothing, not even inside its own tenant', () => {
    for (const relative of [
      'knowledge/personal/tenants/acme-corp.json',
      'knowledge/confidential/acme-corp/evolution/wisdom/mem-1.md',
    ])
      expect(validateWritePermission(at(relative)).allowed, relative).toBe(false);
  });

  it('cannot be opened for a tenant other than the active one', () => {
    expect(() => withStoreGrant(GRANT, () => true, { tenantSlug: 'other-corp' })).toThrow(
      /ROLE_TENANT_SCOPE_MISMATCH/
    );
  });

  it('is not an authority role: assuming the name is refused', () => {
    expect(() => withExecutionContext(GRANT, () => true, undefined, 'acme-corp')).toThrow(
      /ROLE_ASSUMPTION_DENIED|STORE_GRANT/
    );
  });
});
