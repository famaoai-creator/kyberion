import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import {
  safeExistsSync,
  safeReadFile,
  safeRmSync,
  safeUnlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import {
  listSealedMaterialPublic,
  loadSealedMaterialPublic,
  overrideSealedMaterialAuditForTests,
  overrideSealedMaterialKeyForTests,
  overrideSealedMaterialRootForTests,
  revokeSealedMaterial,
  sealMaterial,
  sealedMaterialPartition,
  withSealedMaterial,
  withSealedMaterialAsync,
  type SealedMaterialAuditEvent,
} from './sealed-material.js';
import { redactActiveSecretsForHostLog } from './secret-guard.js';
import * as secretEncryption from './secret-encryption.js';

const TEST_ROOT = 'active/shared/tmp/vitest-sealed-material';

describe('sealed-material (SEC-01)', () => {
  beforeEach(() => {
    overrideSealedMaterialKeyForTests(randomBytes(32));
    overrideSealedMaterialRootForTests(TEST_ROOT);
  });

  afterEach(() => {
    overrideSealedMaterialKeyForTests(null);
    overrideSealedMaterialRootForTests(null);
    vi.restoreAllMocks();
    const root = pathResolver.rootResolve(TEST_ROOT);
    if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
  });

  it('refuses file-key fallback when KYBERION_SECRET_ENCRYPTION=keychain has no key (P0)', () => {
    overrideSealedMaterialKeyForTests(null);
    vi.spyOn(secretEncryption, 'resolveSecretEncryptionMode').mockReturnValue('keychain');
    vi.spyOn(secretEncryption, 'resolveSecretEncryptionKeyForSeal').mockReturnValue(null);
    expect(() =>
      sealMaterial({
        plaintext: 'must-not-seal',
        scope: { target: 'https://example.com' },
        created_by: 'test',
      })
    ).toThrow(/refusing file-key fallback/);
  });

  it('seals plaintext and opens it only inside onMaterial', () => {
    const view = sealMaterial({
      plaintext: 's3cret-value',
      scope: { target: 'https://example.com', role: 'login' },
      created_by: 'test',
      public_meta: { username: 'alice' },
    });
    expect(view.handle_id).toMatch(/^SMAT-/);
    expect(loadSealedMaterialPublic(view.handle_id)?.public_meta?.username).toBe('alice');
    const cardFile = pathResolver.rootResolve(
      path.posix.join(TEST_ROOT, 'cards', 'shared', `${view.handle_id}.json`)
    );
    const raw = String(safeReadFile(cardFile, { encoding: 'utf8' }));
    expect(raw).not.toContain('s3cret-value');

    const seen = withSealedMaterial(
      view.handle_id,
      { target: 'https://example.com', role: 'login' },
      (plaintext, publicView) => {
        expect(plaintext).toBe('s3cret-value');
        expect(publicView.handle_id).toBe(view.handle_id);
        return 'ok';
      }
    );
    expect(seen).toBe('ok');
  });

  it('refuses scope mismatch, expiry, and returns null after revoke', () => {
    const view = sealMaterial({
      plaintext: 'x',
      scope: { target: 'origin-a', tenant: 'acme' },
      created_by: 'test',
      ttl_ms: 1_000,
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(() => withSealedMaterial(view.handle_id, { target: 'origin-b' }, () => 'no')).toThrow(
      /SEALED_MATERIAL_SCOPE/
    );
    expect(() =>
      withSealedMaterial(
        view.handle_id,
        { target: 'origin-a', tenant: 'acme' },
        () => 'no',
        new Date('2026-12-01T00:00:02.000Z')
      )
    ).toThrow(/SEALED_MATERIAL_EXPIRED/);
    expect(revokeSealedMaterial(view.handle_id)).toBe(true);
    expect(loadSealedMaterialPublic(view.handle_id)).toBeNull();
  });

  describe('SEC-04 audit on open', () => {
    const events: SealedMaterialAuditEvent[] = [];
    beforeEach(() => {
      events.length = 0;
      overrideSealedMaterialAuditForTests((event) => events.push(event));
    });
    afterEach(() => overrideSealedMaterialAuditForTests(null));

    it('audits allowed and refused opens by handle and scope, never by value', () => {
      const view = sealMaterial({
        plaintext: 'audit-plaintext-value',
        scope: { target: 'origin-a', tenant: 'acme', role: 'login' },
        created_by: 'test',
      });
      withSealedMaterial(view.handle_id, { target: 'origin-a', tenant: 'acme' }, () => 'ok');
      expect(() =>
        withSealedMaterial(view.handle_id, { target: 'origin-b', tenant: 'acme' }, () => 'no')
      ).toThrow(/SEALED_MATERIAL_SCOPE/);
      expect(() =>
        withSealedMaterial('SMAT-00000000-0000-0000-0000-000000000000', { target: 'x' }, () => 'no')
      ).toThrow(/SEALED_MATERIAL_NOT_FOUND/);

      expect(events.map((e) => [e.action, e.result, e.reason])).toEqual([
        ['sealed_material.open', 'allowed', undefined],
        ['sealed_material.open', 'denied', '[SEALED_MATERIAL_SCOPE]'],
        ['sealed_material.open', 'denied', '[SEALED_MATERIAL_NOT_FOUND]'],
      ]);
      expect(events[0].handle_id).toBe(view.handle_id);
      expect(events[0].scope).toMatchObject({ target: 'origin-a', tenant: 'acme', role: 'login' });
      expect(JSON.stringify(events)).not.toContain('audit-plaintext-value');
    });

    it('audits revoke and does not open when the audit sink fails (fail closed)', () => {
      const view = sealMaterial({
        plaintext: 'revoke-me-value',
        scope: { target: 't' },
        created_by: 'test',
      });
      overrideSealedMaterialAuditForTests(() => {
        throw new Error('[AUDIT_CHAIN_PERSIST_FAILED] disk full');
      });
      let reached = false;
      expect(() =>
        withSealedMaterial(view.handle_id, { target: 't' }, () => {
          reached = true;
        })
      ).toThrow(/AUDIT_CHAIN_PERSIST_FAILED|disk full/);
      expect(reached).toBe(false);
      overrideSealedMaterialAuditForTests((event) => events.push(event));
      expect(revokeSealedMaterial(view.handle_id)).toBe(true);
      expect(events.at(-1)).toMatchObject({
        action: 'sealed_material.revoke',
        result: 'completed',
      });
    });
  });

  describe('SEC-05 active-secret masker for the sink duration', () => {
    beforeEach(() => overrideSealedMaterialAuditForTests(() => undefined));
    afterEach(() => overrideSealedMaterialAuditForTests(null));

    it('masks the plaintext in host logs while the sink runs, and only then', async () => {
      const secret = 'masker-secret-value-9f3a';
      const view = sealMaterial({ plaintext: secret, scope: { target: 't' }, created_by: 'test' });
      const during = withSealedMaterial(view.handle_id, { target: 't' }, () =>
        redactActiveSecretsForHostLog(`login with ${secret}`)
      );
      expect(during).toBe('login with [REDACTED_SECRET]');
      expect(redactActiveSecretsForHostLog(`login with ${secret}`)).toContain(secret);

      const asyncDuring = await withSealedMaterialAsync(
        view.handle_id,
        { target: 't' },
        async () => {
          await Promise.resolve();
          return redactActiveSecretsForHostLog(secret);
        }
      );
      expect(asyncDuring).toBe('[REDACTED_SECRET]');
      expect(redactActiveSecretsForHostLog(secret)).toBe(secret);
    });

    it('releases the masker when the sink throws', () => {
      const secret = 'thrown-sink-secret-71bc';
      const view = sealMaterial({ plaintext: secret, scope: { target: 't' }, created_by: 'test' });
      expect(() =>
        withSealedMaterial(view.handle_id, { target: 't' }, () => {
          throw new Error('sink failed');
        })
      ).toThrow('sink failed');
      expect(redactActiveSecretsForHostLog(secret)).toBe(secret);
    });
  });

  it('SEC-07 lists public views only and revoke removes the card', () => {
    overrideSealedMaterialAuditForTests(() => undefined);
    try {
      const a = sealMaterial({
        plaintext: 'list-value-aaaa',
        scope: { target: 'a' },
        created_by: 't',
        now: new Date('2026-12-01T00:00:00Z'),
      });
      const b = sealMaterial({
        plaintext: 'list-value-bbbb',
        scope: { target: 'b' },
        created_by: 't',
        now: new Date('2026-12-01T00:00:01Z'),
      });
      const listed = listSealedMaterialPublic();
      expect(listed.map((v) => v.handle_id)).toEqual([a.handle_id, b.handle_id]);
      expect(JSON.stringify(listed)).not.toContain('list-value');
      revokeSealedMaterial(a.handle_id);
      expect(listSealedMaterialPublic().map((v) => v.handle_id)).toEqual([b.handle_id]);
    } finally {
      overrideSealedMaterialAuditForTests(null);
    }
  });
  describe('tenant partition (BR-P3-02 / SEC-02)', () => {
    const cardFile = (partition: string, handleId: string) =>
      pathResolver.rootResolve(path.posix.join(TEST_ROOT, 'cards', partition, `${handleId}.json`));

    it('stores a tenant card under cards/<tenant>/ and an untenanted one under cards/shared/', () => {
      const acme = sealMaterial({
        plaintext: 'acme-secret',
        scope: { target: 'https://a.example', tenant: 'acme', role: 'login' },
        created_by: 'test',
      });
      const shared = sealMaterial({
        plaintext: 'shared-secret',
        scope: { target: 'https://a.example', role: 'login' },
        created_by: 'test',
      });
      expect(safeExistsSync(cardFile('acme', acme.handle_id))).toBe(true);
      expect(safeExistsSync(cardFile('shared', shared.handle_id))).toBe(true);
      expect(safeExistsSync(cardFile('shared', acme.handle_id))).toBe(false);
    });

    it("never opens another tenant's card, nor a tenant card without naming its tenant", () => {
      const acme = sealMaterial({
        plaintext: 'acme-secret',
        scope: { target: 'https://a.example', tenant: 'acme' },
        created_by: 'test',
      });
      const sink = vi.fn(() => 'opened');
      for (const scope of [
        { target: 'https://a.example', tenant: 'globex' },
        { target: 'https://a.example' },
      ]) {
        expect(() => withSealedMaterial(acme.handle_id, scope, sink)).toThrow(
          /SEALED_MATERIAL_SCOPE.*tenant mismatch/
        );
      }
      expect(sink).not.toHaveBeenCalled();
      expect(
        withSealedMaterial(acme.handle_id, { target: 'https://a.example', tenant: 'acme' }, sink)
      ).toBe('opened');
    });

    it('a shared card is not opened under a tenant either', () => {
      const shared = sealMaterial({
        plaintext: 'shared-secret',
        scope: { target: 'https://a.example' },
        created_by: 'test',
      });
      expect(() =>
        withSealedMaterial(
          shared.handle_id,
          { target: 'https://a.example', tenant: 'acme' },
          () => 1
        )
      ).toThrow(/SEALED_MATERIAL_SCOPE/);
    });

    it('refuses a tenant that is not a tenant slug (tier / partition / path names)', () => {
      for (const tenant of ['personal', 'shared', 'confidential', '../x', 'a/b']) {
        expect(() =>
          sealMaterial({ plaintext: 'x', scope: { target: 't', tenant }, created_by: 'test' })
        ).toThrow(/SEALED_MATERIAL_INVALID/);
      }
      expect(() => sealedMaterialPartition('Acme ')).not.toThrow();
      expect(sealedMaterialPartition(undefined)).toBe('shared');
    });

    it('lists the operator view over all partitions, or one tenant plus shared', () => {
      const acme = sealMaterial({
        plaintext: 'a',
        scope: { target: 't', tenant: 'acme' },
        created_by: 'x',
      });
      const globex = sealMaterial({
        plaintext: 'g',
        scope: { target: 't', tenant: 'globex' },
        created_by: 'x',
      });
      const shared = sealMaterial({ plaintext: 's', scope: { target: 't' }, created_by: 'x' });
      const ids = (views: { handle_id: string }[]) => views.map((v) => v.handle_id).sort();
      expect(ids(listSealedMaterialPublic())).toEqual(
        [acme.handle_id, globex.handle_id, shared.handle_id].sort()
      );
      expect(ids(listSealedMaterialPublic({ tenant: 'acme' }))).toEqual(
        [acme.handle_id, shared.handle_id].sort()
      );
      // Operator lookups by handle still reach every partition; revoke removes it.
      expect(loadSealedMaterialPublic(globex.handle_id)?.scope.tenant).toBe('globex');
      expect(revokeSealedMaterial(globex.handle_id)).toBe(true);
      expect(safeExistsSync(cardFile('globex', globex.handle_id))).toBe(false);
    });

    it('migrates a pre-partition flat card into its own partition on first open', () => {
      const view = sealMaterial({
        plaintext: 'legacy-secret',
        scope: { target: 't', tenant: 'acme' },
        created_by: 'x',
      });
      const flat = pathResolver.rootResolve(
        path.posix.join(TEST_ROOT, 'cards', `${view.handle_id}.json`)
      );
      // Reproduce the old layout: move the card out of its partition.
      safeWriteFile(
        flat,
        safeReadFile(cardFile('acme', view.handle_id), { encoding: 'utf8' }) as string
      );
      safeUnlinkSync(cardFile('acme', view.handle_id));
      // Another tenant cannot trigger the migration or read it.
      expect(() =>
        withSealedMaterial(view.handle_id, { target: 't', tenant: 'globex' }, () => 1)
      ).toThrow(/tenant mismatch/);
      expect(safeExistsSync(flat)).toBe(true);
      expect(listSealedMaterialPublic().map((v) => v.handle_id)).toEqual([view.handle_id]);
      expect(withSealedMaterial(view.handle_id, { target: 't', tenant: 'acme' }, (p) => p)).toBe(
        'legacy-secret'
      );
      expect(safeExistsSync(flat)).toBe(false);
      expect(safeExistsSync(cardFile('acme', view.handle_id))).toBe(true);
    });
  });
});
