/**
 * The pypdf-backed ops (pdf_split / pdf_merge) with the Python bridge
 * stubbed: what the TypeScript side owns — argv shape, passwords on stdin and
 * never on argv, repo-relative results, and how bridge failures surface — runs
 * on every host. The end-to-end suites in index.test.ts run only where pypdf
 * is installed.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const execCalls = vi.hoisted(
  () =>
    [] as Array<{ bin: string; args: string[]; options: { input?: string; timeoutMs?: number } }>
);
const nextResult = vi.hoisted(() => ({
  value: { status: 0, stdout: '{"ok":true}', stderr: '' } as {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error;
  },
}));

vi.mock('@agent/core/secure-io', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/secure-io')>()),
  safeExecResult: (
    bin: string,
    args: string[],
    options: { input?: string; timeoutMs?: number }
  ) => {
    execCalls.push({ bin, args, options });
    return nextResult.value;
  },
}));
vi.mock('@agent/core/tool/tool-runtime-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/tool/tool-runtime-registry')>()),
  assertToolRuntimeEnabled: () => undefined,
  resolveManagedToolPythonBin: () => null,
}));

import path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { handleAction } from './index.js';
import type { MediaAction } from './media-pipeline-helpers.js';

const REL_DIR = 'active/shared/tmp/__pdf_bridge_stub_test';
const ABS_DIR = path.join(pathResolver.rootDir(), REL_DIR);

async function runOp(op: string, params: Record<string, unknown>) {
  const action = {
    action: 'pipeline',
    steps: [{ type: 'capture', op, params: { export_as: 'r', ...params } }],
  } as MediaAction;
  return handleAction(action);
}

function bridgeReturns(stdout: unknown, status = 0, stderr = '') {
  nextResult.value = { status, stdout: JSON.stringify(stdout), stderr };
}

describe('pdf bridge ops (stubbed bridge)', () => {
  beforeEach(() => {
    execCalls.length = 0;
    safeMkdir(ABS_DIR, { recursive: true });
    safeWriteFile(path.join(ABS_DIR, 'in.pdf'), '%PDF-1.4 stub');
  });
  afterAll(() => {
    safeRmSync(ABS_DIR, { recursive: true, force: true });
  });

  it('pdf_split passes the password on stdin only and returns repo-relative pages', async () => {
    const outDir = path.join(ABS_DIR, 'pages');
    bridgeReturns({
      ok: true,
      count: 2,
      out_dir: outDir,
      pages: [path.join(outDir, 'in-001.pdf'), path.join(outDir, 'in-002.pdf')],
    });
    const result = await runOp('pdf_split', {
      path: `${REL_DIR}/in.pdf`,
      password: 'pw-on-stdin',
      out_dir: `${REL_DIR}/pages`,
    });

    expect(result.status).toBe('succeeded');
    expect(execCalls).toHaveLength(1);
    const call = execCalls[0];
    expect(call.args.join(' ')).not.toContain('pw-on-stdin');
    expect(call.options.input).toBe('pw-on-stdin\n');
    expect(call.args).toEqual(
      expect.arrayContaining([
        '--input',
        path.join(ABS_DIR, 'in.pdf'),
        '--prefix',
        'in',
        '--pad',
        '3',
      ])
    );
    expect(result.context?.r).toEqual({
      count: 2,
      out_dir: `${REL_DIR}/pages`,
      pages: [`${REL_DIR}/pages/in-001.pdf`, `${REL_DIR}/pages/in-002.pdf`],
    });
  });

  it('pdf_split surfaces the bridge error instead of an empty result', async () => {
    bridgeReturns({ ok: false, error: 'wrong_password: could not decrypt' }, 2);
    const result = await runOp('pdf_split', { path: `${REL_DIR}/in.pdf`, password: 'x' });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).toContain('wrong_password');
  });

  it('pdf_split reports a python that cannot be launched', async () => {
    nextResult.value = { status: null, stdout: '', stderr: '', error: new Error('ENOENT') };
    const result = await runOp('pdf_split', { path: `${REL_DIR}/in.pdf` });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).toContain('failed to launch');
  });

  it('pdf_merge joins the inputs, keeps the password off argv and returns the out path', async () => {
    const outAbs = path.join(ABS_DIR, 'merged.pdf');
    bridgeReturns({ ok: true, count: 4, out: outAbs });
    const result = await runOp('pdf_merge', {
      inputs: [`${REL_DIR}/a.pdf`, `${REL_DIR}/b.pdf`],
      out: `${REL_DIR}/merged.pdf`,
      password: 'merge-secret',
    });

    expect(result.status).toBe('succeeded');
    const call = execCalls[0];
    expect(call.args.slice(1, 3)).toEqual(['--command', 'merge']);
    expect(call.args).toContain(
      [path.join(ABS_DIR, 'a.pdf'), path.join(ABS_DIR, 'b.pdf')].join(path.delimiter)
    );
    expect(call.args.join(' ')).not.toContain('merge-secret');
    expect(JSON.parse(String(call.options.input))).toEqual({ password: 'merge-secret' });
    expect(result.context?.r).toEqual({ count: 4, out: `${REL_DIR}/merged.pdf` });
  });

  it('pdf_merge rejects fewer than two inputs without invoking the bridge', async () => {
    const result = await runOp('pdf_merge', { inputs: [`${REL_DIR}/a.pdf`] });
    expect(result.status).toBe('failed');
    expect(execCalls).toHaveLength(0);
  });

  it('pdf_merge rejects inputs outside the project root before the bridge runs', async () => {
    const result = await runOp('pdf_merge', { inputs: ['../../a.pdf', `${REL_DIR}/b.pdf`] });
    expect(result.status).toBe('failed');
    expect(execCalls).toHaveLength(0);
  });
});
