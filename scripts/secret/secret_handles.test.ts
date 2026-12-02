import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import {
  loadSealedMaterialPublic,
  overrideSealedMaterialAuditForTests,
  overrideSealedMaterialKeyForTests,
  overrideSealedMaterialRootForTests,
  sealMaterial,
} from '@agent/core/secret/sealed-material';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import { formatSecretHandles, runSecretHandles } from './secret_handles.js';

const TEST_ROOT = 'active/shared/tmp/vitest-secret-handles-cli';

describe('secret handles CLI (SEC-07)', () => {
  beforeEach(() => {
    overrideSealedMaterialKeyForTests(randomBytes(32));
    overrideSealedMaterialRootForTests(TEST_ROOT);
    overrideSealedMaterialAuditForTests(() => undefined);
  });
  afterEach(() => {
    overrideSealedMaterialAuditForTests(null);
    overrideSealedMaterialKeyForTests(null);
    overrideSealedMaterialRootForTests(null);
    const root = pathResolver.rootResolve(TEST_ROOT);
    if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
  });

  it('lists public views without values and revokes by handle id', () => {
    const view = sealMaterial({
      plaintext: 'cli-handle-plaintext',
      scope: { target: 'https://example.com', role: 'login' },
      created_by: 'test',
      public_meta: { username: 'alice' },
    });
    const listed = runSecretHandles(['handles', 'list']);
    expect(listed.action).toBe('list');
    const text = formatSecretHandles(listed);
    expect(text).toContain(view.handle_id);
    expect(text).toContain('username=alice');
    expect(JSON.stringify(listed)).not.toContain('cli-handle-plaintext');
    expect(text).not.toContain('cli-handle-plaintext');

    const revoked = runSecretHandles(['handles', 'revoke', view.handle_id]);
    expect(revoked).toEqual({ action: 'revoke', handle_id: view.handle_id, revoked: true });
    expect(loadSealedMaterialPublic(view.handle_id)).toBeNull();
    expect(
      runSecretHandles(['handles', 'revoke', view.handle_id]) as { revoked: boolean }
    ).toMatchObject({ revoked: false });
    expect(formatSecretHandles(runSecretHandles(['handles', 'list']))).toBe('No sealed handles.');
  });

  it('rejects a missing id, a malformed id and an unknown verb', () => {
    expect(() => runSecretHandles(['handles', 'revoke'])).toThrow(/usage/);
    expect(() => runSecretHandles(['handles', 'revoke', '../../etc/passwd'])).toThrow(
      /malformed handle_id/
    );
    expect(() => runSecretHandles(['handles', 'show'])).toThrow(/usage/);
  });
});
