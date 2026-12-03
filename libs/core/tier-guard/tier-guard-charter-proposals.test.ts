import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { validateWritePermission } from '../tier-guard.js';
import * as pathResolver from '../path-resolver.js';
import { withExecutionContext } from '../authority.js';

vi.mock('../governance/audit-chain.js', () => ({ auditChain: { record: vi.fn() } }));

const ROOT = pathResolver.rootDir();
const ENV_KEYS = ['KYBERION_TENANT', 'KYBERION_BASE_ROLE', 'MISSION_ROLE', 'KYBERION_SUDO'];

/**
 * `kyberion charter propose --tenant <slug>` drafts an organization charter
 * as mission_controller bound to that tenant. Drafting grants nothing, so the
 * role may write the tenant's charter-proposals/ — and nothing that would
 * make the charter take effect.
 */
describe('tier-guard tenant charter proposals', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const target = (tenant: string, rel: string) =>
    path.join(ROOT, `knowledge/confidential/${tenant}/${rel}`);

  it("lets the tenant-bound draft write its own tenant's pending proposal only", () => {
    withExecutionContext(
      'mission_controller',
      () => {
        expect(
          validateWritePermission(target('acme-corp', 'charter-proposals/pending.json')).allowed
        ).toBe(true);
        expect(
          validateWritePermission(target('other-tenant', 'charter-proposals/pending.json')).allowed
        ).toBe(false);
        expect(validateWritePermission(target('acme-corp', 'charters/active.json')).allowed).toBe(
          false
        );
      },
      undefined,
      'acme-corp'
    );
  });

  it('grants nothing tenant-scoped without a tenant binding', () => {
    withExecutionContext('mission_controller', () => {
      expect(
        validateWritePermission(target('acme-corp', 'charter-proposals/pending.json')).allowed
      ).toBe(false);
    });
  });
});
