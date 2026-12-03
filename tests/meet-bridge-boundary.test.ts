import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeLstat, safeReadFile, safeReaddir } from '@agent/core/secure-io';

/**
 * MEET-05 — meet ≠ bridge.
 *
 * Meet Copilot (`tools/meet-copilot-extension`) and the meeting join drivers
 * speak to the coordinator over their own local WebSocket control channel.
 * Browser Bridge (`tools/adf-replay-extension`) is a different product: a
 * native-messaging mailbox for operator-delegated page work. Merging the two
 * would give a meeting driver the bridge's page authority, so the boundary is
 * pinned here as an import boundary (comments that merely compare the two
 * extensions are fine; imports, requires and importScripts are not).
 */

const FORBIDDEN_SPECIFIER =
  /browser-bridge-mailbox|browser-bridge-readiness|browser-bridge-host|adf-replay-extension/;

const MEETING_ROOTS = [
  'tools/meet-copilot-extension',
  'libs/core/meeting',
  'libs/actuators/meeting-actuator/src',
  'libs/actuators/meeting-browser-driver/src',
  'scripts/meeting',
];

const SOURCE_FILE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

function listSourceFiles(relativeDir: string): string[] {
  const absoluteDir = pathResolver.rootResolve(relativeDir);
  const files: string[] = [];
  for (const entry of safeReaddir(absoluteDir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const relative = path.posix.join(relativeDir, entry);
    const stat = safeLstat(pathResolver.rootResolve(relative));
    if (stat.isDirectory()) files.push(...listSourceFiles(relative));
    else if (stat.isFile() && SOURCE_FILE.test(entry) && !TEST_FILE.test(entry)) {
      files.push(relative);
    }
  }
  return files;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
}

/** Module specifiers a file actually loads (static/dynamic import, require, importScripts). */
export function loadedSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const specifiers: string[] = [];
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimportScripts\s*\(([^)]*)\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) specifiers.push(match[1] ?? '');
  }
  return specifiers;
}

describe('meet ≠ bridge import boundary (MEET-05)', () => {
  const files = MEETING_ROOTS.flatMap(listSourceFiles);

  it('scans the meet-copilot extension, meeting core, actuator, drivers and CLIs', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        'tools/meet-copilot-extension/background.js',
        'libs/core/meeting/meeting-participation-coordinator.ts',
        'libs/core/meeting/driver-modules/chrome-extension.ts',
        'libs/actuators/meeting-actuator/src/meeting-session.ts',
        'scripts/meeting/meeting_participate.ts',
      ])
    );
  });

  it('never loads browser-bridge-mailbox, bridge readiness/host, or adf-replay-extension code', () => {
    const offenders = files.flatMap((file) =>
      loadedSpecifiers(safeReadFile(pathResolver.rootResolve(file), { encoding: 'utf8' }) as string)
        .filter((specifier) => FORBIDDEN_SPECIFIER.test(specifier))
        .map((specifier) => `${file} → ${specifier}`)
    );
    expect(offenders).toEqual([]);
  });

  it('keeps Native Messaging out of Meet Copilot (it uses its own WebSocket control channel)', () => {
    const manifest = JSON.parse(
      safeReadFile(pathResolver.rootResolve('tools/meet-copilot-extension/manifest.json'), {
        encoding: 'utf8',
      }) as string
    ) as { permissions?: string[] };
    expect(manifest.permissions ?? []).not.toContain('nativeMessaging');
    const nativeCalls = files
      .filter((file) => file.startsWith('tools/meet-copilot-extension/'))
      .filter((file) =>
        /\b(?:connectNative|sendNativeMessage)\b/.test(
          stripComments(
            safeReadFile(pathResolver.rootResolve(file), { encoding: 'utf8' }) as string
          )
        )
      );
    expect(nativeCalls).toEqual([]);
  });

  it('detects a forbidden import (the scanner can fail)', () => {
    const sample = [
      '// mirrors tools/adf-replay-extension/built-in-ai.js',
      "import { x } from '@agent/shared-vision/browser-bridge-mailbox';",
      "const y = require('../adf-replay-extension/background.js');",
      "importScripts('../adf-replay-extension/bridge-inbox.js');",
    ].join('\n');
    const bad = loadedSpecifiers(sample).filter((specifier) => FORBIDDEN_SPECIFIER.test(specifier));
    expect(bad).toHaveLength(3);
    expect(
      loadedSpecifiers('// from tools/adf-replay-extension\nimport a from "./local.js";').filter(
        (specifier) => FORBIDDEN_SPECIFIER.test(specifier)
      )
    ).toEqual([]);
  });
});
