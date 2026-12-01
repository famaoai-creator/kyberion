import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeLstat, safeReadFile, safeReaddir } from '@agent/core/secure-io';

/**
 * SEC-06 — only `withSealedMaterial*` decrypts sealed material.
 *
 * The plaintext of a sealed-material (SMAT) card is reachable through one
 * door: the `onMaterial` sink of `withSealedMaterial` / `withSealedMaterialAsync`
 * (audited and masked there). This pins that as three structural facts:
 *   1. `sealed-material.ts` exports no function that returns plaintext;
 *   2. its decrypt primitive is called from exactly one place (`openCard`),
 *      and `openCard` only from the audited wrapper;
 *   3. no other module that loads sealed-material, or touches its card store
 *      or seal key, decrypts by hand — except the allowlisted legacy BCRD
 *      migration, which decrypts a pre-SEC-02 inline envelope (not an SMAT card).
 */

const MODULE = 'libs/core/secret/sealed-material.ts';
const SCAN_ROOTS = ['libs', 'scripts', 'presence'];

/** Exports allowed on the sealed-material module. None returns a plaintext. */
const EXPORT_ALLOWLIST = [
  'SEALED_MATERIAL_KIND',
  'SEALED_MATERIAL_ROOT',
  'listSealedMaterialPublic',
  'loadSealedMaterialPublic',
  'overrideSealedMaterialAuditForTests',
  'overrideSealedMaterialKeyForTests',
  'overrideSealedMaterialRootForTests',
  'revokeSealedMaterial',
  'sealMaterial',
  'sealedMaterialPartition',
  'withSealedMaterial',
  'withSealedMaterialAsync',
];

/** Modules outside sealed-material that may call `createDecipheriv`, with the reason. */
const DECIPHER_ALLOWLIST: Record<string, string> = {
  'libs/shared-vision/src/browser-site-credentials.ts':
    'SEC-02 legacy BCRD inline envelope, re-sealed into sealed-material on first open',
};

const SOURCE_FILE = /\.(?:ts|tsx|mts)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

function read(relative: string): string {
  return safeReadFile(pathResolver.rootResolve(relative), { encoding: 'utf8' }) as string;
}

function listSourceFiles(relativeDir: string): string[] {
  const files: string[] = [];
  for (const entry of safeReaddir(pathResolver.rootResolve(relativeDir))) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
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

/** Names exported by a module source (functions, consts, types included). */
export function exportedNames(source: string): string[] {
  const code = stripComments(source);
  const names = new Set<string>();
  for (const match of code.matchAll(
    /\bexport\s+(?:async\s+)?(?:function|const|let|class|type|interface)\s+(\w+)/g
  )) {
    names.add(match[1] ?? '');
  }
  return [...names].sort();
}

function callSites(source: string, name: string): number {
  return [...stripComments(source).matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))].length;
}

describe('sealed-material decrypt boundary (SEC-06)', () => {
  const source = read(MODULE);

  it('exports no plaintext-returning function (functions and consts on the allowlist only)', () => {
    const exported = exportedNames(source).filter(
      // Type-only exports carry no behaviour.
      (name) => !/^(Sealed\w+|SealedMaterial\w+)$/.test(name) || EXPORT_ALLOWLIST.includes(name)
    );
    expect(exported).toEqual([...EXPORT_ALLOWLIST].sort());
  });

  it('decrypts in one place and only reaches it through the audited sink wrappers', () => {
    // definition + one call
    expect(callSites(source, 'unsealPlaintext')).toBe(2);
    // definition + the audited wrapper's single call
    expect(callSites(source, 'openCard')).toBe(2);
    expect(callSites(source, 'openAudited')).toBe(3); // definition + sync + async sinks
    expect(stripComments(source).match(/\bcreateDecipheriv\s*\(/g)).toHaveLength(1);
  });

  it('keeps every other module away from the card store, seal key and hand-rolled decrypt', () => {
    const files = SCAN_ROOTS.flatMap(listSourceFiles).filter((file) => file !== MODULE);
    const offenders: string[] = [];
    const decipherUsers: string[] = [];
    for (const file of files) {
      const code = stripComments(read(file));
      const loadsSealed = /['"][^'"]*secret\/sealed-material(?:\.js)?['"]/.test(code);
      if (/\bSEALED_MATERIAL_ROOT(?:_PATH)?\b|\.seal-key|sealed-material\/cards/.test(code)) {
        // The path constant lives in foundation; consumers are the module + its catalog entry.
        if (file !== 'libs/core/foundation/runtime-state-roots.ts') {
          offenders.push(`${file}: touches the sealed-material store or key`);
        }
      }
      if (loadsSealed && /\bcreateDecipheriv\s*\(/.test(code)) decipherUsers.push(file);
    }
    for (const file of decipherUsers) {
      if (!(file in DECIPHER_ALLOWLIST)) offenders.push(`${file}: decrypts by hand`);
    }
    expect(offenders).toEqual([]);
  });

  it('the scanners can fail (a hand-rolled decrypt and a leaked export are detected)', () => {
    expect(
      exportedNames('export function revealPlaintext(h: string): string { return h; }')
    ).toEqual(['revealPlaintext']);
    expect(
      callSites('const p = unsealPlaintext(x); // unsealPlaintext(y)', 'unsealPlaintext')
    ).toBe(1);
    expect(
      /\bSEALED_MATERIAL_ROOT(?:_PATH)?\b|\.seal-key|sealed-material\/cards/.test(
        "readFile('active/shared/runtime/sealed-material/cards/x.json')"
      )
    ).toBe(true);
  });
});
