#!/usr/bin/env node
// Source imports on purpose: clean runs BEFORE build on a fresh checkout, so
// @agent/core's dist entry points do not exist yet (CI chicken-and-egg).
// Keep ALL imports source-side here — never mix source and dist registries.
import * as path from 'node:path';
import { withExecutionContext } from '../libs/core/authority.js';
import { safeExistsSync, safeLstat, safeReaddir, safeRmSync } from '../libs/core/secure-io.js';
import { pathResolver } from '../libs/core/path-resolver.js';
import {
  isScriptTestEmit,
  OWNED_BUILD_DIRECTORIES,
  OWNED_BUILD_METADATA,
} from './build-output-layout.js';
import { findSensitivePathMatch } from '../libs/core/sensitive-path-policy.js';
import { getRegisteredEnvText, setRegisteredEnv } from '../libs/core/foundation/env.js';

function removeIfExists(targetPath: string): void {
  if (!isProjectGeneratedFile(targetPath)) return;
  safeRmSync(targetPath, { recursive: true, force: true });
}

function isProjectGeneratedFile(filePath: string): boolean {
  const root = path.resolve(pathResolver.rootDir());
  const candidate = path.resolve(filePath);
  const relative = path.relative(root, candidate);
  if (
    relative !== '' &&
    (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
  ) {
    return false;
  }
  return findSensitivePathMatch(candidate) === null;
}

function withBuildOutputCleanup(cleanup: () => void): void {
  withExecutionContext('mission_controller', () => {
    const previousSudo = getRegisteredEnvText('KYBERION_SUDO');
    setRegisteredEnv('KYBERION_SUDO', 'true');
    try {
      cleanup();
    } finally {
      setRegisteredEnv('KYBERION_SUDO', previousSudo);
    }
  });
}

/** Clean must remain runnable before any workspace package has been built. */
export function runClean(rootDir = pathResolver.rootDir()): void {
  withBuildOutputCleanup(() => {
    for (const output of [...OWNED_BUILD_DIRECTORIES, ...OWNED_BUILD_METADATA]) {
      removeIfExists(path.resolve(rootDir, output));
    }
  });
}

/** Drop only the four historical compiler emits for each script test. */
export function pruneScriptTestEmits(rootDir = pathResolver.rootDir()): void {
  const dist = path.join(rootDir, 'dist');
  const scripts = path.join(dist, 'scripts');
  if (
    !isProjectGeneratedFile(scripts) ||
    !safeExistsSync(dist) ||
    !safeLstat(dist).isDirectory() ||
    !safeExistsSync(scripts) ||
    !safeLstat(scripts).isDirectory()
  )
    return;

  withBuildOutputCleanup(() => {
    const pending = [scripts];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      for (const name of safeReaddir(directory)) {
        const file = path.join(directory, name);
        const stat = safeLstat(file);
        if (stat.isDirectory()) pending.push(file);
        else if (stat.isFile() && isScriptTestEmit(name)) safeRmSync(file, { force: true });
      }
    }
  });
}
