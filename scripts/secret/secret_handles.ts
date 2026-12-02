/**
 * Sealed-handle CLI (SEC-07): `pnpm kyberion secret handles list|revoke <SMAT-id>`.
 *
 * Lists the public view of sealed-material handles (id, scope, expiry, label
 * metadata) and revokes one. A value is never read or printed; there is no
 * "show" verb by design.
 */
import {
  listSealedMaterialPublic,
  loadSealedMaterialPublic,
  revokeSealedMaterial,
  type SealedMaterialPublicView,
} from '@agent/core/secret/sealed-material';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';

export type SecretHandlesResult =
  | { action: 'list'; handles: SealedMaterialPublicView[] }
  | { action: 'revoke'; handle_id: string; revoked: boolean };

export function runSecretHandles(argv: string[]): SecretHandlesResult {
  const positional = argv.filter((token) => !token.startsWith('--'));
  // `secret handles list` routes here with the verb tokens still on argv.
  const tokens = positional[0] === 'handles' ? positional.slice(1) : positional;
  const [verb, handleId] = tokens;
  if (verb === 'list') {
    return { action: 'list', handles: listSealedMaterialPublic() };
  }
  if (verb === 'revoke') {
    if (!handleId) {
      throw new ScriptExitError(1, '[SECRET_HANDLES] usage: secret handles revoke <SMAT-id>');
    }
    try {
      if (!loadSealedMaterialPublic(handleId)) {
        return { action: 'revoke', handle_id: handleId, revoked: false };
      }
      return { action: 'revoke', handle_id: handleId, revoked: revokeSealedMaterial(handleId) };
    } catch (error) {
      throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
    }
  }
  throw new ScriptExitError(1, '[SECRET_HANDLES] usage: secret handles list | revoke <SMAT-id>');
}

export function formatSecretHandles(result: SecretHandlesResult): string {
  if (result.action === 'revoke') {
    return result.revoked
      ? `Revoked ${result.handle_id}`
      : `No sealed handle ${result.handle_id} (nothing revoked)`;
  }
  if (result.handles.length === 0) return 'No sealed handles.';
  return result.handles
    .map((handle) => {
      const label = handle.public_meta
        ? ` ${Object.entries(handle.public_meta)
            .map(([key, value]) => `${key}=${value}`)
            .join(' ')}`
        : '';
      const expiry = handle.expires_at ? ` expires=${handle.expires_at}` : '';
      return `${handle.handle_id}  target=${handle.scope.target}${
        handle.scope.role ? ` role=${handle.scope.role}` : ''
      }${handle.scope.tenant ? ` tenant=${handle.scope.tenant}` : ''}${expiry}${label}`;
    })
    .join('\n');
}

export const runSecretHandlesScript = defineScript({
  name: 'secret handles',
  flags: ['json', 'quiet'],
  run: async ({ argv, print, json }) => {
    const result = runSecretHandles(argv);
    print(json ? result : formatSecretHandles(result));
    return result;
  },
});

if (
  isDirectScript(import.meta.url, 'secret_handles.ts') ||
  isDirectScript(import.meta.url, 'secret_handles.js')
) {
  void runSecretHandlesScript();
}
