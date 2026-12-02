/**
 * Browser transform ops read their params from `unknown`: a context key that
 * is not text, or a missing export_as that used to write ctx["undefined"], is
 * rejected; the session id never steers a default export path out of the
 * browser scratch directory.
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import { opTransform } from './browser-pipeline-helpers.js';

const identity = (value: unknown) => value;
const written: string[] = [];

afterAll(() => {
  for (const file of written) safeRmSync(file, { force: true });
});

describe('browser transform params', () => {
  it('keeps a hostile session id inside the browser scratch directory', async () => {
    const ctx = await opTransform(
      'export_adf',
      {},
      { session_id: '../../../knowledge/x' },
      identity
    );
    const outPath = String(ctx.adf_path);
    written.push(outPath);
    expect(path.dirname(outPath)).toBe(pathResolver.sharedTmp('browser'));
    expect(path.basename(outPath)).toBe('.._.._.._knowledge_x-pipeline.json');
    expect(safeExistsSync(outPath)).toBe(true);
  });

  it('regex_extract requires export_as', async () => {
    await expect(
      opTransform('regex_extract', { pattern: 'v=(\\d+)' }, { last_capture: 'v=1' }, identity)
    ).rejects.toThrow(/requires export_as/);
  });

  it('regex_extract still extracts with export_as', async () => {
    const ctx = await opTransform(
      'regex_extract',
      { pattern: 'v=(\\d+)', export_as: 'v' },
      { last_capture: 'v=42' },
      identity
    );
    expect(ctx.v).toBe('42');
  });

  it('rejects a non-text from key', async () => {
    await expect(
      opTransform('json_query', { from: 7, path: 'a', export_as: 'out' }, {}, identity)
    ).rejects.toThrow(/from must be a context key string/);
  });
});
