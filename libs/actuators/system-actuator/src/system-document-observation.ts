import { macosAutomationBridge } from '@agent/core/macos-automation-bridge';
import { pathResolver } from '@agent/core/path-resolver';
import { assertSafeRepositoryPath, safeLstat } from '@agent/core/secure-io';

export function observeScopedMacOSDocument(file: unknown) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new Error('macos_observe_document requires path');
  }
  const filePath = assertSafeRepositoryPath(pathResolver.rootResolve(file), {
    allowMissingLeaf: false,
    allowSymlinkLeaf: false,
  });
  if (!safeLstat(filePath).isFile()) {
    throw new Error('macos_observe_document requires a regular file');
  }
  return macosAutomationBridge.observeDocument(filePath);
}
