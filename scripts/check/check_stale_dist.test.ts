import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import {
  findStaleDistTargets,
  fingerprintBuildConfigInputs,
  fingerprintBuildInputs,
  formatStaleDistWarning,
  listRootEmittedPackageTargets,
  type StaleTargetSpec,
} from './check_stale_dist.js';

const FIXTURE_ROOT = 'active/shared/tmp/check-stale-dist';
const FIXTURE_DIR = pathResolver.sharedTmp('check-stale-dist');

function write(relativePath: string, contents = '// fixture\n'): string {
  const fullPath = pathResolver.sharedTmp(`check-stale-dist/${relativePath}`);
  safeMkdir(path.dirname(fullPath), { recursive: true });
  safeWriteFile(fullPath, contents);
  return fullPath;
}

function setMtime(relativePath: string, ms: number): void {
  const fullPath = pathResolver.sharedTmp(`check-stale-dist/${relativePath}`);
  const t = new Date(ms);
  fs.utimesSync(fullPath, t, t);
}

const T_OLD = 1_000_000;
const T_NEW = 2_000_000;

describe('check_stale_dist', () => {
  afterEach(() => {
    if (safeExistsSync(FIXTURE_DIR)) {
      safeRmSync(FIXTURE_DIR, { recursive: true, force: true });
    }
  });

  function spec(overrides: Partial<StaleTargetSpec> = {}): StaleTargetSpec {
    return {
      id: 'fixture',
      sourceRoot: `${FIXTURE_ROOT}/src`,
      distRoot: `${FIXTURE_ROOT}/dist`,
      ...overrides,
    };
  }

  it('reports clean when dist is newer than every source', () => {
    write('src/a.ts');
    write('dist/a.js');
    setMtime('src/a.ts', T_OLD);
    setMtime('dist/a.js', T_NEW);

    const scan = findStaleDistTargets({ targets: [spec()] });
    expect(scan.stale).toEqual([]);
    expect(scan.checked).toBe(1);
  });

  it('flags a source file newer than every dist artifact', () => {
    write('src/a.ts');
    write('dist/a.js');
    setMtime('src/a.ts', T_NEW);
    setMtime('dist/a.js', T_OLD);

    const scan = findStaleDistTargets({ targets: [spec()] });
    expect(scan.stale).toHaveLength(1);
    expect(scan.stale[0].reason).toBe('source_newer_than_dist');
    expect(scan.stale[0].source_file).toBe(`${FIXTURE_ROOT}/src/a.ts`);
  });

  it('ignores *.test.ts when excludeTests is set', () => {
    write('src/a.ts');
    write('src/a.test.ts');
    write('dist/a.js');
    setMtime('src/a.ts', T_OLD);
    setMtime('src/a.test.ts', T_NEW);
    setMtime('dist/a.js', T_OLD + 500_000);

    const scan = findStaleDistTargets({ targets: [spec({ excludeTests: true })] });
    expect(scan.stale).toEqual([]);

    const scanWithTests = findStaleDistTargets({ targets: [spec()] });
    expect(scanWithTests.stale[0].source_file).toBe(`${FIXTURE_ROOT}/src/a.test.ts`);
  });

  it('rejects historical script test output even while the test source exists', () => {
    write('src/a.ts');
    write('src/a.test.ts');
    write('dist/a.js');
    setMtime('src/a.ts', T_OLD);
    setMtime('src/a.test.ts', T_NEW);
    setMtime('dist/a.js', T_OLD + 500_000);
    const targets = [spec({ excludeScriptTests: true, checkOrphans: true })];
    expect(findStaleDistTargets({ targets }).stale).toEqual([]);

    write('dist/a.test.d.ts.map');
    expect(findStaleDistTargets({ targets }).stale).toMatchObject([
      { reason: 'orphaned_emit', dist_file: FIXTURE_ROOT + '/dist/a.test.d.ts.map' },
    ]);
  });

  it('ignores excluded source subdirectories', () => {
    write('src/keep/a.ts');
    write('src/displays/standalone/b.ts');
    write('dist/a.js');
    setMtime('src/keep/a.ts', T_OLD);
    setMtime('src/displays/standalone/b.ts', T_NEW);
    setMtime('dist/a.js', T_OLD + 500_000);

    const scan = findStaleDistTargets({
      targets: [spec({ excludeSourceDirs: ['displays/standalone'] })],
    });
    expect(scan.stale).toEqual([]);
  });

  it('reports dist_missing when dist exists but has no .js', () => {
    write('src/a.ts');
    write('dist/.gitkeep');
    setMtime('src/a.ts', T_NEW);

    const scan = findStaleDistTargets({ targets: [spec()] });
    expect(scan.stale[0].reason).toBe('dist_missing');
  });

  it('skips targets whose dist root does not exist', () => {
    write('src/a.ts');

    const scan = findStaleDistTargets({
      targets: [spec({ distRoot: `${FIXTURE_ROOT}/no-dist` })],
    });
    expect(scan.stale).toEqual([]);
    expect(scan.checked).toBe(1);
  });

  function writeBuildInfo(
    relativePath: string,
    entries: Record<string, string>,
    options: { lowercasePaths?: boolean; separator?: string; absolutePaths?: boolean } = {}
  ): void {
    const buildInfoPath = pathResolver.sharedTmp(`check-stale-dist/${relativePath}`);
    const baseDir = path.dirname(buildInfoPath);
    const fileNames = Object.keys(entries).map((abs) => {
      const relative = options.absolutePaths ? abs : path.relative(baseDir, abs);
      const separated = options.separator
        ? relative.split(path.sep).join(options.separator)
        : relative;
      return options.lowercasePaths ? separated.toLowerCase() : separated;
    });
    const fileInfos = Object.values(entries).map((version) => ({ version }));
    write(relativePath, JSON.stringify({ fileNames, fileInfos }));
  }

  it('detects required missing output trees and obsolete compiler output after rename', () => {
    write('src/current.ts', 'export const value = 1;\n');
    expect(findStaleDistTargets({ targets: [spec({ required: true })] }).stale[0]?.reason).toBe(
      'dist_missing'
    );
    write('dist/current.js');
    write('dist/deleted.js');
    expect(findStaleDistTargets({ targets: [spec({ checkOrphans: true })] }).stale[0]?.reason).toBe(
      'orphaned_emit'
    );
  });

  it('does not let an old mtime hide a new source in a required owned project', () => {
    const original = 'export const current = 1;\n';
    const current = write('src/current.ts', original);
    write('dist/current.js');
    write('src/old-mtime-new.ts');
    setMtime('src/old-mtime-new.ts', T_OLD);
    writeBuildInfo('dist/.tsbuildinfo', { [current]: sha256(original) });
    const scan = findStaleDistTargets({
      targets: [spec({ required: true, buildInfo: [FIXTURE_ROOT + '/dist/.tsbuildinfo'] })],
    });
    expect(scan.stale[0]?.reason).toBe('unrecorded_source');
  });

  it.each(['src', '.'])('preserves root-emitter layout for package rootDir %s', (rootDir) => {
    const source = `libs/example/${rootDir}/entry.ts`;
    const emitted = `root-dist/libs/example/${rootDir}/entry.js`;
    write('libs/example/tsconfig.json', JSON.stringify({ compilerOptions: { rootDir } }));
    const sourcePath = write(source, 'export const value = 1;\n');
    write(emitted);
    write(`root-dist/libs/example/${rootDir}/other.js`);
    write('root-dist/libs/example/root-output.js');
    writeBuildInfo('root-dist/.tsbuildinfo', { [sourcePath]: sha256('export const value = 1;\n') });
    const targets = listRootEmittedPackageTargets(
      `${FIXTURE_ROOT}/libs`,
      `${FIXTURE_ROOT}/root-dist/libs`
    ).map((target) => ({ ...target, buildInfo: [`${FIXTURE_ROOT}/root-dist/.tsbuildinfo`] }));
    expect(findStaleDistTargets({ targets }).stale).toEqual([]);
    safeRmSync(pathResolver.sharedTmp(`check-stale-dist/${emitted}`));
    const missing = findStaleDistTargets({ targets }).stale;
    expect(missing).toHaveLength(1);
    expect(missing[0].reason).toBe('emit_missing');
    if (rootDir === 'src') {
      safeRmSync(pathResolver.sharedTmp('check-stale-dist/root-dist/libs/example/src'), {
        recursive: true,
      });
      expect(findStaleDistTargets({ targets }).stale[0]?.reason).toBe('emit_missing');
    }
  });

  function sha256(contents: string): string {
    return createHash('sha256').update(contents, 'utf8').digest('hex');
  }

  it('clears a touched-but-unchanged source via tsbuildinfo content hash (incremental rebuild saw it)', () => {
    // Composite builds skip re-emitting identical files and may not even bump
    // mtimes — content hash, not mtime, proves the build saw this file.
    write('src/a.ts', 'const a = 1;\n');
    write('dist/a.js');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/a.ts')]: sha256('const a = 1;\n'),
    });
    setMtime('src/a.ts', T_NEW);
    setMtime('dist/a.js', T_OLD);
    setMtime('.tsbuildinfo', T_OLD);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toEqual([]);
  });

  // Case-folding hosts (win32 always; darwin because tsc canonicalizes
  // buildinfo paths with a host flag that is OS-level, not volume-level).
  // This must run on a case-folding filesystem, not merely pass by returning
  // on case-sensitive Unix.
  // Backslash separators only resolve on win32 path semantics; POSIX hosts
  // exercise the slash variants.
  const CASE_SLASH_IDENTITY_CASES = [
    { separator: '/', absolutePaths: false },
    { separator: '/', absolutePaths: true },
    ...(process.platform === 'win32'
      ? [
          { separator: '\\', absolutePaths: false },
          { separator: '\\', absolutePaths: true },
        ]
      : []),
  ];
  it
    .skipIf(process.platform !== 'win32' && process.platform !== 'darwin')
    .each(CASE_SLASH_IDENTITY_CASES)(
    'matches Windows case/slash buildinfo identities: %j',
    (options) => {
      const contents = 'export const chart = 1;\n';
      const source = write('src/charts/ChartView.tsx', contents);
      write('dist/charts/ChartView.js');
      write('dist/other.js');
      writeBuildInfo(
        '.tsbuildinfo',
        { [source]: sha256(contents) },
        {
          ...options,
          lowercasePaths: true,
        }
      );
      setMtime('src/charts/ChartView.tsx', T_NEW);
      setMtime('dist/charts/ChartView.js', T_OLD);
      setMtime('dist/other.js', T_NEW);
      setMtime('.tsbuildinfo', T_OLD);

      const targets = [spec({ buildInfo: [FIXTURE_ROOT + '/.tsbuildinfo'] })];
      expect(findStaleDistTargets({ targets }).stale).toEqual([]);
      safeRmSync(pathResolver.sharedTmp('check-stale-dist/dist/charts/ChartView.js'));
      expect(findStaleDistTargets({ targets }).stale[0]).toMatchObject({
        reason: 'emit_missing',
        source_file: FIXTURE_ROOT + '/src/charts/ChartView.tsx',
        source_mtime_ms: T_NEW,
        dist_file: FIXTURE_ROOT + '/dist/charts/ChartView.js',
        dist_mtime_ms: null,
      });
    }
  );

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'does not case-fold buildinfo identities on case-sensitive Unix',
    () => {
      const contents = 'export const chart = 1;\n';
      const source = write('src/charts/ChartView.tsx', contents);
      write('dist/charts/ChartView.js');
      writeBuildInfo('.tsbuildinfo', { [source]: sha256(contents) }, { lowercasePaths: true });
      setMtime('src/charts/ChartView.tsx', T_OLD);
      setMtime('.tsbuildinfo', T_NEW);

      expect(
        findStaleDistTargets({
          targets: [spec({ required: true, buildInfo: [FIXTURE_ROOT + '/.tsbuildinfo'] })],
        }).stale[0]?.reason
      ).toBe('unrecorded_source');
    }
  );

  it('flags a content change even when mtimes still look fresh', () => {
    write('src/a.ts', 'const a = 2;\n');
    write('dist/a.js');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/a.ts')]: sha256('const a = 1;\n'),
    });
    setMtime('src/a.ts', T_OLD);
    setMtime('dist/a.js', T_NEW);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toHaveLength(1);
    expect(scan.stale[0].reason).toBe('source_changed_since_build');
  });

  it('flags a source file the last build never recorded', () => {
    write('src/a.ts', 'const a = 1;\n');
    write('src/new.ts', 'const b = 1;\n');
    write('dist/a.js');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/a.ts')]: sha256('const a = 1;\n'),
    });
    setMtime('dist/a.js', T_NEW);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toHaveLength(1);
    expect(scan.stale[0].reason).toBe('unrecorded_source');
    expect(scan.stale[0].source_file).toBe(`${FIXTURE_ROOT}/src/new.ts`);
  });

  it('pairs an older changed source with its own mtime and emit, not newer unchanged files', () => {
    const original = 'export const value = 1;\n';
    const changed = write('src/changed.ts', 'export const value = 2;\n');
    const unchanged = write('src/unchanged.ts', original);
    write('dist/src/changed.js');
    write('dist/src/unchanged.js');
    writeBuildInfo('.tsbuildinfo', {
      [changed]: sha256(original),
      [unchanged]: sha256(original),
    });
    setMtime('src/changed.ts', T_OLD);
    setMtime('src/unchanged.ts', T_NEW);
    setMtime('dist/src/changed.js', T_OLD + 100_000);
    setMtime('dist/src/unchanged.js', T_NEW + 100_000);

    expect(
      findStaleDistTargets({
        targets: [spec({ buildInfo: [FIXTURE_ROOT + '/.tsbuildinfo'], emitPrefix: 'src' })],
      }).stale[0]
    ).toMatchObject({
      reason: 'source_changed_since_build',
      source_file: FIXTURE_ROOT + '/src/changed.ts',
      source_mtime_ms: T_OLD,
      dist_file: FIXTURE_ROOT + '/dist/src/changed.js',
      dist_mtime_ms: T_OLD + 100_000,
    });
  });

  it('pairs an old required unrecorded source with its own timestamp and absent emit', () => {
    const original = 'export const current = 1;\n';
    const current = write('src/current.ts', original);
    write('src/unrecorded.ts');
    write('dist/current.js');
    writeBuildInfo('.tsbuildinfo', { [current]: sha256(original) });
    setMtime('src/current.ts', T_NEW);
    setMtime('src/unrecorded.ts', T_OLD);
    setMtime('dist/current.js', T_NEW);
    setMtime('.tsbuildinfo', T_NEW);

    expect(
      findStaleDistTargets({
        targets: [spec({ required: true, buildInfo: [FIXTURE_ROOT + '/.tsbuildinfo'] })],
      }).stale[0]
    ).toMatchObject({
      reason: 'unrecorded_source',
      source_file: FIXTURE_ROOT + '/src/unrecorded.ts',
      source_mtime_ms: T_OLD,
      dist_file: FIXTURE_ROOT + '/dist/unrecorded.js',
      dist_mtime_ms: null,
    });
  });

  it('reports an orphan emit with its own timestamp and no source provenance', () => {
    write('src/current.ts');
    write('dist/current.js');
    write('dist/orphan.js');
    setMtime('src/current.ts', T_NEW);
    setMtime('dist/current.js', T_NEW);
    setMtime('dist/orphan.js', T_OLD);

    expect(
      findStaleDistTargets({ targets: [spec({ checkOrphans: true })] }).stale[0]
    ).toMatchObject({
      reason: 'orphaned_emit',
      source_file: null,
      source_mtime_ms: null,
      dist_file: FIXTURE_ROOT + '/dist/orphan.js',
      dist_mtime_ms: T_OLD,
    });
  });

  it('reports a missing emit with its source timestamp and null output timestamp', () => {
    const original = 'export const value = 1;\n';
    const missing = write('src/old.ts', original);
    const current = write('src/current.ts', original);
    write('dist/current.js');
    writeBuildInfo('.tsbuildinfo', {
      [missing]: sha256(original),
      [current]: sha256(original),
    });
    setMtime('src/old.ts', T_OLD);
    setMtime('src/current.ts', T_NEW);
    setMtime('dist/current.js', T_NEW);

    expect(
      findStaleDistTargets({
        targets: [spec({ buildInfo: [FIXTURE_ROOT + '/.tsbuildinfo'] })],
      }).stale[0]
    ).toMatchObject({
      reason: 'emit_missing',
      source_file: FIXTURE_ROOT + '/src/old.ts',
      source_mtime_ms: T_OLD,
      dist_file: FIXTURE_ROOT + '/dist/old.js',
      dist_mtime_ms: null,
    });
  });

  it('ignores declaration variants and *.test.tsx under excludeTests', () => {
    write('src/a.ts');
    write('src/a.test.tsx');
    write('src/boundary.d.mts');
    write('src/types.d.cts');
    write('dist/a.js');
    setMtime('src/a.ts', T_OLD);
    setMtime('src/a.test.tsx', T_NEW);
    setMtime('src/boundary.d.mts', T_NEW);
    setMtime('src/types.d.cts', T_NEW);
    setMtime('dist/a.js', T_OLD + 500_000);

    const scan = findStaleDistTargets({ targets: [spec({ excludeTests: true })] });
    expect(scan.stale).toEqual([]);
  });

  it('does not flag an unrecorded file older than the buildinfo (out-of-program file)', () => {
    // The shared dist/.tsbuildinfo mixes build:repo and build:actuators
    // programs — a file that predates the build but is not in fileInfos is
    // outside that program, not stale.
    write('src/tracked.ts', 'const a = 1;\n');
    write('src/outside.ts', 'const o = 1;\n');
    write('dist/tracked.js', '// emitted\n');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/tracked.ts')]: sha256('const a = 1;\n'),
    });
    setMtime('src/tracked.ts', T_OLD);
    setMtime('src/outside.ts', T_OLD);
    setMtime('dist/tracked.js', T_OLD);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toEqual([]);
  });

  it('keeps flagging when a foreign buildinfo was written after the source edit', () => {
    // build:actuators writing dist/.tsbuildinfo last must not mask a real
    // scripts/ staleness — its mtime only counts when it tracks sourceRoot.
    write('src/a.ts', 'const a = 2;\n');
    write('dist/a.js');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/other-program/x.ts')]: sha256('x'),
    });
    // Source edit lands between the last real emit and the foreign buildinfo
    // write — counting the foreign mtime would mask the staleness.
    setMtime('src/a.ts', T_OLD + 500_000);
    setMtime('dist/a.js', T_OLD);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toHaveLength(1);
    expect(scan.stale[0].reason).toBe('source_newer_than_dist');
  });

  it.each(['src-other/a.ts', 'src.ts'])(
    'does not credit a foreign buildinfo prefix sibling %s',
    (foreignSource) => {
      write('src/a.ts', 'const a = 2;\n');
      write('dist/a.js');
      writeBuildInfo('.tsbuildinfo', {
        [pathResolver.sharedTmp('check-stale-dist/' + foreignSource)]: sha256('foreign'),
      });
      setMtime('src/a.ts', T_OLD + 500_000);
      setMtime('dist/a.js', T_OLD);
      setMtime('.tsbuildinfo', T_NEW);

      for (const required of [false, true]) {
        const scan = findStaleDistTargets({
          targets: [spec({ required, buildInfo: [FIXTURE_ROOT + '/.tsbuildinfo'] })],
        });
        expect(scan.stale).toHaveLength(1);
        expect(scan.stale[0].reason).toBe('source_newer_than_dist');
      }
    }
  );

  it('falls back to mtime when buildinfo tracks no files under the source root', () => {
    write('src/a.ts');
    write('dist/a.js');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/unrelated/x.ts')]: sha256('x'),
    });
    setMtime('src/a.ts', T_NEW);
    setMtime('dist/a.js', T_OLD);
    setMtime('.tsbuildinfo', T_OLD);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toHaveLength(1);
    expect(scan.stale[0].reason).toBe('source_newer_than_dist');
  });

  it('flags a recorded source whose emitted .js is missing (partial dist wipe)', () => {
    // A stale tsbuildinfo can credit a source whose emit was skipped — the
    // hash check cannot see the missing output.
    write('src/a.ts', 'const a = 1;\n');
    write('dist/other.js', '// unrelated emit survives the wipe\n');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/a.ts')]: sha256('const a = 1;\n'),
    });
    setMtime('src/a.ts', T_OLD);
    setMtime('dist/other.js', T_NEW);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toHaveLength(1);
    expect(scan.stale[0].reason).toBe('emit_missing');
    expect(scan.stale[0].dist_file).toBe(`${FIXTURE_ROOT}/dist/a.js`);
  });

  it('does not flag emit_missing for a tracked source that was deleted', () => {
    // The buildinfo still records a source removed from disk — its stale
    // emit expectation must not fire.
    write('src/a.ts', 'const a = 1;\n');
    write('dist/a.js');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/a.ts')]: sha256('const a = 1;\n'),
      [pathResolver.sharedTmp('check-stale-dist/src/gone.ts')]: sha256('const g = 1;\n'),
    });
    setMtime('src/a.ts', T_OLD);
    setMtime('dist/a.js', T_OLD);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`] })],
    });
    expect(scan.stale).toEqual([]);
  });

  it('resolves emits below emitPrefix for package-rooted targets', () => {
    // Root-emitted package trees keep the package source rootDir (e.g. src/)
    // under dist/libs/<pkg>/ — the emit check must look below that prefix.
    write('src/a.ts', 'const a = 1;\n');
    write('dist/src/a.js', '// emitted under the rootDir prefix\n');
    writeBuildInfo('.tsbuildinfo', {
      [pathResolver.sharedTmp('check-stale-dist/src/a.ts')]: sha256('const a = 1;\n'),
    });
    setMtime('src/a.ts', T_OLD);
    setMtime('dist/src/a.js', T_OLD);
    setMtime('.tsbuildinfo', T_NEW);

    const scan = findStaleDistTargets({
      targets: [spec({ buildInfo: [`${FIXTURE_ROOT}/.tsbuildinfo`], emitPrefix: 'src' })],
    });
    expect(scan.stale).toEqual([]);
  });

  it('formats a warning naming the stale target and the rebuild fix', () => {
    write('src/a.ts');
    write('dist/a.js');
    setMtime('src/a.ts', T_NEW);
    setMtime('dist/a.js', T_OLD);

    const scan = findStaleDistTargets({ targets: [spec()] });
    const warning = formatStaleDistWarning(scan);
    expect(warning).toContain('pnpm run build');
    expect(warning).toContain('fixture');
  });
});

describe('fingerprintBuildInputs', () => {
  afterEach(() => {
    if (safeExistsSync(FIXTURE_DIR)) {
      safeRmSync(FIXTURE_DIR, { recursive: true, force: true });
    }
  });

  function spec(overrides: Partial<StaleTargetSpec> = {}): StaleTargetSpec {
    return {
      id: 'fixture',
      sourceRoot: `${FIXTURE_ROOT}/src`,
      distRoot: `${FIXTURE_ROOT}/dist`,
      ...overrides,
    };
  }

  it('is stable when the same input set is scanned twice', () => {
    write('src/a.ts', 'export const a = 1;\n');
    write('src/sub/b.ts', 'export const b = 2;\n');
    const first = fingerprintBuildInputs({ targets: [spec()] });
    const second = fingerprintBuildInputs({ targets: [spec()] });
    expect(first.hash).toBe(second.hash);
    expect(first.fileCount).toBe(2);
  });

  it('counts an untracked compiler input as a generation change — git status is irrelevant', () => {
    write('src/a.ts', 'export const a = 1;\n');
    const before = fingerprintBuildInputs({ targets: [spec()] });
    // An untracked .ts that lands inside a compiler input root IS an input.
    write('src/agent-added-untracked.ts', 'export const injected = 1;\n');
    const after = fingerprintBuildInputs({ targets: [spec()] });
    expect(after.hash).not.toBe(before.hash);
    expect(after.fileCount).toBe(before.fileCount + 1);
  });

  it('does not change for same-content touch or non-source files', () => {
    write('src/a.ts', 'export const a = 1;\n');
    write('src/README.md', '# not a compiler input\n');
    const before = fingerprintBuildInputs({ targets: [spec()] });
    setMtime('src/a.ts', T_NEW);
    write('dist/a.js'); // outputs are not inputs
    const after = fingerprintBuildInputs({ targets: [spec()] });
    expect(after.hash).toBe(before.hash);
  });

  it('changes when input content or membership changes', () => {
    write('src/a.ts', 'export const a = 1;\n');
    const before = fingerprintBuildInputs({ targets: [spec()] });
    write('src/a.ts', 'export const a = 2;\n');
    expect(fingerprintBuildInputs({ targets: [spec()] }).hash).not.toBe(before.hash);
  });

  it('re-hashes a same-size edit even when its mtime is restored (hash memo stays honest)', () => {
    write('src/a.ts', 'export const a = 1;\n');
    setMtime('src/a.ts', T_NEW);
    const before = fingerprintBuildInputs({ targets: [spec()] });
    write('src/a.ts', 'export const a = 2;\n');
    setMtime('src/a.ts', T_NEW);
    expect(fingerprintBuildInputs({ targets: [spec()] }).hash).not.toBe(before.hash);
  });

  it('honors source exclusions and test exclusion like the staleness scan', () => {
    write('src/a.ts', 'export const a = 1;\n');
    write('src/a.test.ts', 'export const t = 1;\n');
    write('src/skip/b.ts', 'export const b = 1;\n');
    const fp = fingerprintBuildInputs({
      targets: [spec({ excludeTests: true, excludeSourceDirs: ['skip'] })],
    });
    expect(fp.fileCount).toBe(1);
  });
});

describe('fingerprintBuildConfigInputs', () => {
  afterEach(() => {
    if (safeExistsSync(FIXTURE_DIR)) {
      safeRmSync(FIXTURE_DIR, { recursive: true, force: true });
    }
  });

  it('hashes only existing config files and reacts to content changes', () => {
    const cfg = `${FIXTURE_ROOT}/cfg/tsconfig.json`;
    write('cfg/tsconfig.json', '{"compilerOptions":{}}\n');
    const before = fingerprintBuildConfigInputs([cfg, `${FIXTURE_ROOT}/cfg/absent.json`]);
    expect(before.files).toEqual([cfg]);

    write('cfg/tsconfig.json', '{"compilerOptions":{"strict":true}}\n');
    expect(fingerprintBuildConfigInputs([cfg]).hash).not.toBe(before.hash);
  });
});
