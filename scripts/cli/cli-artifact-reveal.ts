import path from 'node:path';
import { isMacOS } from '@agent/core/platform';
import { osAutomationBridge } from '@agent/core/os-automation-bridge';
import { assertSafeRepositoryPath, safeLstat } from '@agent/core/secure-io';

export function revealLocalArtifact(root: string, target: string): void {
  if (!isMacOS()) throw new Error('open-artifact --reveal requires macOS');
  const location = assertSafeRepositoryPath(path.resolve(root, target), {
    rootDir: root,
    allowMissingLeaf: false,
    allowSymlinkLeaf: false,
  });
  const entry = safeLstat(location);
  if (!entry.isFile() && !entry.isDirectory()) {
    throw new Error('open-artifact --reveal requires a regular file or directory');
  }
  osAutomationBridge.revealFinderPath(location);
}
