import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import { findSourceShadows } from '../scripts/check/check_source_shadows.js';
import { pruneScriptTestEmits, runClean } from '../scripts/clean.js';
import {
  OWNED_BUILD_DIRECTORIES,
  OWNED_BUILD_METADATA,
  PACKAGE_BUILD_OUTPUTS,
  SCRIPT_TEST_SOURCE_GLOB,
} from '../scripts/build-output-layout.js';

const root = pathResolver.sharedTmp('build-output-ownership-test');
function write(file: string, contents = 'fixture\n'): void {
  const target = path.join(root, file);
  safeMkdir(path.dirname(target), { recursive: true });
  safeWriteFile(target, contents);
}
function readJson(file: string) {
  return JSON.parse(safeReadFile(pathResolver.rootResolve(file), { encoding: 'utf8' }) as string);
}
afterEach(() => safeRmSync(root, { recursive: true, force: true }));

describe('single-owner build contract', () => {
  it('keeps language options separate from emission ownership', () => {
    const options = readJson('tsconfig.base.json').compilerOptions;
    for (const key of [
      'outDir',
      'rootDir',
      'tsBuildInfoFile',
      'incremental',
      'composite',
      'paths',
    ]) {
      expect(options).not.toHaveProperty(key);
    }
    for (const { id } of PACKAGE_BUILD_OUTPUTS) {
      const config = readJson(id + '/tsconfig.json');
      expect(config.compilerOptions.outDir).toMatch(/^\.?\/?dist$/);
      expect(config.compilerOptions.tsBuildInfoFile).toBe('./dist/.tsbuildinfo');
      expect(config.compilerOptions.composite).toBe(true);
      // `tsc -b` through a core reference re-emits libs/core/dist, so such a
      // package must restore the core dist scope afterwards. A package with no
      // core reference (the core-free kernel) never touches libs/core/dist.
      const buildsCore =
        id === 'libs/core' ||
        (config.references ?? []).some(
          (ref: { path: string }) => path.posix.join(id, ref.path) === 'libs/core'
        );
      if (buildsCore) {
        expect(readJson(id + '/package.json').scripts.build).toContain(
          'write_core_dist_scope.mjs --run'
        );
      }
    }
  });

  it('keeps @agent/kernel free of any @agent/core dependency', () => {
    const pkg = readJson('libs/kernel/package.json');
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).not.toHaveProperty('@agent/core');
    expect(readJson('libs/kernel/tsconfig.json').references ?? []).toEqual([]);
  });

  it('ships every owned package dist in each CI build artifact', () => {
    // Downstream CI jobs restore compiler outputs from the build artifact instead of
    // rebuilding; a package dist missing from the upload list fails at runtime there.
    for (const workflow of ['ci.yml', 'pr-validation.yml', 'cross-os.yml']) {
      const text = safeReadFile(pathResolver.rootResolve('.github/workflows/' + workflow), {
        encoding: 'utf8',
      }) as string;
      const uploaded = [...text.matchAll(/^\s+((?:libs|presence)\/[^\s]*\/dist\/)$/gm)].map(
        (match) => new RegExp('^' + match[1].replace(/\*/g, '[^/]+').replace(/\/$/, '') + '$')
      );
      for (const { id } of PACKAGE_BUILD_OUTPUTS) {
        expect(
          uploaded.some((pattern) => pattern.test(id + '/dist')),
          workflow + ' uploads ' + id + '/dist'
        ).toBe(true);
      }
    }
  });

  it('uses one dependency graph for package and runtime entrypoints', () => {
    const packages = readJson('tsconfig.packages.json');
    const runtime = readJson('tsconfig.json');
    expect(runtime.references).toEqual(packages.references);
    expect(runtime.compilerOptions.paths).not.toHaveProperty('@agent/core');
    expect(Object.keys(runtime.compilerOptions.paths)).toEqual([
      '@actuator/service',
      '@actuator/system',
      '@actuator/meeting-browser-driver',
    ]);
    expect(readJson('tsconfig.actuators.json')).toEqual({
      files: [],
      references: [{ path: './tsconfig.json' }],
    });
    expect(readJson('package.json').scripts['build:actuators']).toBe('pnpm run build:repo');
    for (const name of ['media', 'nerve', 'network', 'vision']) {
      const pkg = readJson('libs/shared-' + name + '/package.json');
      expect(pkg.main).toBe('./dist/index.js');
      expect(pkg.types).toBe('./dist/index.d.ts');
    }
  });

  it('removes obsolete owned emits and incremental records without traversing other trees', () => {
    for (const directory of OWNED_BUILD_DIRECTORIES) write(directory + '/obsolete.js');
    for (const file of OWNED_BUILD_METADATA) write(file);
    const keep = [
      '.worktrees/other/dist/keep.js',
      'libs/user-owned/dist/keep.js',
      'active/shared/tmp/user.tsbuildinfo',
      'libs/core/handwritten.js',
      'coverage/user-note.txt',
    ];
    for (const file of keep) write(file);
    runClean(root);
    for (const directory of OWNED_BUILD_DIRECTORIES)
      expect(safeExistsSync(path.join(root, directory))).toBe(false);
    for (const file of OWNED_BUILD_METADATA)
      expect(safeExistsSync(path.join(root, file))).toBe(false);
    for (const file of keep) expect(safeExistsSync(path.join(root, file))).toBe(true);
  });

  it('excludes script tests only from the emitting compiler project', () => {
    const runtime = readJson('tsconfig.json');
    const typecheck = readJson('tsconfig.typecheck.json');
    expect(runtime.exclude).toContain(SCRIPT_TEST_SOURCE_GLOB);
    expect(typecheck.extends).toBe('./tsconfig.json');
    expect(typecheck.compilerOptions).toEqual({ noEmit: true, incremental: false });
    expect(typecheck.exclude).toEqual(
      runtime.exclude.filter((glob: string) => glob !== SCRIPT_TEST_SOURCE_GLOB)
    );
    expect(readJson('package.json').scripts.typecheck).toContain('-p tsconfig.typecheck.json');
  });

  it('prunes only historical script test output on incremental builds', () => {
    const obsolete = ['.js', '.js.map', '.d.ts', '.d.ts.map'].map(
      (suffix) => 'dist/scripts/tmp/example.test' + suffix
    );
    const keep = [
      'dist/scripts/example.js',
      'dist/scripts/example.test.json',
      'dist/presence/example.test.js',
      'scripts/example.test.ts',
      'dist/.tsbuildinfo',
    ];
    for (const file of [...obsolete, ...keep]) write(file);
    pruneScriptTestEmits(root);
    for (const file of obsolete) expect(safeExistsSync(path.join(root, file))).toBe(false);
    for (const file of keep) expect(safeExistsSync(path.join(root, file))).toBe(true);
  });

  it('finds physical ignored and untracked shadows including declaration maps', () => {
    write('.gitignore', 'libs/core/**/*.js\nlibs/core/**/*.map\n');
    write('libs/core/demo.ts', 'export const value = 1;\n');
    for (const suffix of ['.js', '.js.map', '.d.ts', '.d.ts.map']) write('libs/core/demo' + suffix);
    expect(findSourceShadows(root)).toEqual([
      'libs/core/demo.d.ts',
      'libs/core/demo.d.ts.map',
      'libs/core/demo.js',
      'libs/core/demo.js.map',
    ]);
  });

  it('preserves generated TypeScript and handwritten declaration/JavaScript inputs', () => {
    write('libs/core/types.generated.ts');
    write('libs/core/handwritten.js');
    write('libs/core/ambient.d.ts');
    write('libs/core/foundation/validators.ts');
    write('libs/core/validators.d.cts');
    write('libs/core/dist/generated.js');
    write('libs/core/dist/generated.ts');
    expect(findSourceShadows(root)).toEqual([]);
  });
});
