import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The weekly ce-chronos-perf schedule runs `check chronos-perf` as a pipeline
 * `system:shell` step, so the child inherits the runner's role (observed:
 * run_pipeline.bundle) instead of deriving one from this script's file name.
 * The script therefore assumes CHRONOS_PERF_ROLE for its single write. Runs
 * the real authority / tier-guard stack against a hermetic KYBERION_ROOT with
 * a copy of the checked-in governance policies — under the repo root Vitest
 * does not load the policy, so every write would look allowed.
 */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ENV_KEYS = ['KYBERION_ROOT', 'SYSTEM_ROLE', 'MISSION_ROLE', 'KYBERION_BASE_ROLE'] as const;

let root = '';
const original: Record<string, string | undefined> = {};
let authority: typeof import('@agent/core/authority');
let tierGuard: typeof import('@agent/core/tier-guard');
let perf: typeof import('./check_chronos_perf_baseline.js');

describe('check_chronos_perf_baseline role', () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kyberion-chronos-perf-role-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"hermetic"}\n');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# hermetic\n');
    // Copied, not linked: the policy engine refuses a symlinked policy path.
    for (const dir of ['governance', 'schemas']) {
      fs.cpSync(
        path.join(REPO_ROOT, 'knowledge', 'product', dir),
        path.join(root, 'knowledge', 'product', dir),
        { recursive: true }
      );
    }
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.KYBERION_ROOT = root;
    // The role a pipeline `system:shell` child inherits from the runner.
    process.env.MISSION_ROLE = 'run_pipeline.bundle';
    authority = await import('@agent/core/authority');
    tierGuard = await import('@agent/core/tier-guard');
    perf = await import('./check_chronos_perf_baseline.js');
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const target = (relative: string) => path.join(root, relative);
  const report = () => target(`active/shared/${perf.CHRONOS_PERF_REPORT}`);

  it('denies the report write under the role inherited from the pipeline runner', () => {
    expect(tierGuard.validateWritePermission(report()).allowed).toBe(false);
  });

  it('allows exactly the report file under the assumed role', () => {
    const verdicts = authority.withExecutionContext(perf.CHRONOS_PERF_ROLE, () => ({
      report: tierGuard.validateWritePermission(report()).allowed,
      sibling: tierGuard.validateWritePermission(
        target('active/shared/observability/chronos/state.json')
      ).allowed,
      coordination: tierGuard.validateWritePermission(
        target('active/shared/coordination/chronos/state.json')
      ).allowed,
      product: tierGuard.validateWritePermission(
        target('knowledge/product/governance/security-policy.json')
      ).allowed,
    }));
    expect(verdicts).toEqual({ report: true, sibling: false, coordination: false, product: false });
  });

  it('computes median and percentile statistics without reordering the caller array', () => {
    const values = [61, 55, 59, 60, 1];
    expect(perf.median(values)).toBe(59);
    expect(values).toEqual([61, 55, 59, 60, 1]);
    expect(perf.median([60, 55])).toBe(57.5);
    expect(perf.percentile([16.7, 33.4, 8.3, 16.7], 0.95)).toBe(33.4);
    expect(perf.percentile([], 0.95)).toBeNull();
  });

  it('falls back for malformed positive integer arguments', () => {
    expect(perf.positiveIntegerArg(['--samples', '7'], '--samples', 5)).toBe(7);
    expect(perf.positiveIntegerArg(['--samples', 'nan'], '--samples', 5)).toBe(5);
    expect(perf.positiveIntegerArg(['--samples', '0'], '--samples', 5)).toBe(5);
    expect(perf.positiveIntegerArg([], '--samples', 5)).toBe(5);
    expect(perf.nonNegativeIntegerArg(['--warmup-ms', '0'], '--warmup-ms', 500)).toBe(0);
    expect(perf.nonNegativeIntegerArg(['--warmup-ms', '-1'], '--warmup-ms', 500)).toBe(500);
  });
});
