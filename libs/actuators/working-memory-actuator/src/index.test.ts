import { afterEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeReadFile, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { MAX_FACTS } from '@agent/core/knowledge/memory-notebook';
import { actuator, handleAction } from './index.js';

const TEST_SCOPE_REF = 'working-memory-actuator-test';
const TEST_ROOT = pathResolver.shared(`runtime/session/${TEST_SCOPE_REF}`);

afterEach(() => {
  if (safeExistsSync(TEST_ROOT)) {
    safeRmSync(TEST_ROOT, { recursive: true, force: true });
  }
});

describe('working-memory-actuator', () => {
  it('writes a session note', async () => {
    const result = await handleAction({
      action: 'note',
      params: {
        scope: 'session',
        scope_ref: TEST_SCOPE_REF,
        content: 'baseline note',
      },
    });

    const mdPath = `${TEST_ROOT}/MEMORY.md`;
    expect(result).toEqual(
      expect.objectContaining({
        working_memory_result: expect.objectContaining({
          path: mdPath,
        }),
      })
    );
    expect(safeExistsSync(mdPath)).toBe(true);
    expect(String(safeReadFile(mdPath, { encoding: 'utf8' }))).toContain('baseline note');
  });

  it('returns the op payload for a catalog export channel instead of echoing context', async () => {
    const result = await actuator.dispatch(
      'note',
      {
        scope: 'session',
        scope_ref: TEST_SCOPE_REF,
        content: 'catalog export regression',
        export_as: 'memory_note',
      },
      { seed: 1, run: 'context-echo-regression' }
    );

    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject({ path: `${TEST_ROOT}/MEMORY.md` });
    expect(result.output).not.toHaveProperty('memory_note');
    expect(result.output).not.toHaveProperty('seed');
  });

  it('rejects unknown operations', async () => {
    await expect(
      handleAction({
        action: 'working-memory:unknown-op',
        params: {},
      })
    ).rejects.toThrow('working-memory-actuator: unknown op "working-memory:unknown-op"');
  });

  it('keeps read and promotion paths inside active volatile storage', async () => {
    await expect(
      handleAction({ action: 'read', params: { mdPath: pathResolver.rootResolve('package.json') } })
    ).rejects.toThrow(/active/u);
    await expect(
      handleAction({
        action: 'nominate-promotion',
        params: {
          mdPath: pathResolver.rootResolve('package.json'),
          evidence_refs: ['active/package.json'],
        },
      })
    ).rejects.toThrow(/active/u);
  });

  it('fails closed for malformed sidecars and keeps partial updates schema-valid', async () => {
    await handleAction({
      action: 'add-action-item',
      params: { scope: 'session', scope_ref: TEST_SCOPE_REF, item: 'Review parser' },
    });
    const mdPath = `${TEST_ROOT}/MEMORY.md`;
    const sidecarPath = `${TEST_ROOT}/MEMORY.volatile.json`;
    const sidecar = JSON.parse(String(safeReadFile(sidecarPath, { encoding: 'utf8' })));
    expect(sidecar).toMatchObject({
      scope: 'session',
      cadence: 'resident',
      lifetime: 'session',
      status: 'active',
    });
    safeWriteFile(sidecarPath, JSON.stringify({ ...sidecar, metadata: { __proto__: true } }));

    const readResult = await handleAction({ action: 'read', params: { mdPath } });
    expect(readResult.working_memory_result).toMatchObject({ sidecar: null });
  });

  it('set-now writes the NOW face for the scope', async () => {
    const result = await handleAction({
      action: 'set-now',
      params: {
        scope: 'session',
        scope_ref: TEST_SCOPE_REF,
        focus: 'Ship the orphan triage',
        nextAction: 'Run the checker',
      },
    });
    const nowPath = `${TEST_ROOT}/NOW.md`;
    expect(result.working_memory_result).toMatchObject({ path: nowPath });
    const text = String(safeReadFile(nowPath, { encoding: 'utf8' }));
    expect(text).toContain('## Current Focus\n\nShip the orphan triage');
    expect(text).toContain('## Next Action\n\nRun the checker');
  });

  it('complete-action-item checks off an exact open item only', async () => {
    await handleAction({
      action: 'add-action-item',
      params: { scope: 'session', scope_ref: TEST_SCOPE_REF, item: 'Buy milk' },
    });
    await handleAction({
      action: 'add-action-item',
      params: { scope: 'session', scope_ref: TEST_SCOPE_REF, item: 'Buy milk chocolate' },
    });
    const done = await handleAction({
      action: 'complete-action-item',
      params: { scope: 'session', scope_ref: TEST_SCOPE_REF, item: 'Buy milk' },
    });
    expect(done.working_memory_result).toMatchObject({ found: true });
    const text = String(safeReadFile(`${TEST_ROOT}/MEMORY.md`, { encoding: 'utf8' }));
    expect(text).toContain('- [x] Buy milk\n');
    expect(text).toContain('- [ ] Buy milk chocolate');

    const missing = await handleAction({
      action: 'complete-action-item',
      params: { scope: 'session', scope_ref: TEST_SCOPE_REF, item: 'Not on the list' },
    });
    expect(missing.working_memory_result).toMatchObject({ found: false });
  });

  it("todo-done reports an item that is not on today's list without writing", async () => {
    const result = await handleAction({
      action: 'todo-done',
      params: { item: `working-memory-actuator-test-absent-${process.pid}` },
    });
    expect(result.working_memory_result).toMatchObject({
      path: expect.stringMatching(/today\/TODO\.md$/u),
      found: false,
    });
  });

  it('rejects traversal-shaped daily and weekly period keys', async () => {
    await expect(
      handleAction({ action: 'daily-open', params: { date: '../confidential/escape' } })
    ).rejects.toThrow(/invalid daily period/u);
    await expect(
      handleAction({ action: 'todo-rollover', params: { date: '../../escape' } })
    ).rejects.toThrow(/invalid daily period/u);
    await expect(
      handleAction({ action: 'weekly-open', params: { weekKey: '../escape' } })
    ).rejects.toThrow(/invalid weekly period/u);
  });

  it('reports the consolidation threshold without mutating the notebook', async () => {
    for (let index = 0; index < 10; index += 1) {
      await handleAction({
        action: 'note',
        params: { scope: 'session', scope_ref: TEST_SCOPE_REF, content: `fact ${index}` },
      });
    }
    const mdPath = `${TEST_ROOT}/MEMORY.md`;
    const result = (await handleAction({
      action: 'consolidation-status',
      params: { mdPath },
    })) as { working_memory_result: { due: boolean; bullet_count: number; threshold: number } };
    expect(result.working_memory_result).toMatchObject({
      due: true,
      bullet_count: 10,
      threshold: 10,
    });
  });

  describe('QM-03 notebook fold semantics', () => {
    const note = (content: string, extra: Record<string, unknown> = {}) =>
      handleAction({
        action: 'note',
        params: { scope: 'session', scope_ref: TEST_SCOPE_REF, content, ...extra },
      });
    const mdPath = `${TEST_ROOT}/MEMORY.md`;
    const read = () => String(safeReadFile(mdPath, { encoding: 'utf8' }));

    it('date-stamps notes and dedupes by normalized text', async () => {
      await note('User prefers vim');
      const result = (await note('user prefers VIM')) as {
        working_memory_result: { deduped?: boolean };
      };
      expect(result.working_memory_result.deduped).toBe(true);
      const body = read();
      expect(body.match(/prefers vim/gi)).toHaveLength(1);
      expect(body).toMatch(/- \(\d{4}-\d\d-\d\d\) User prefers vim/);
    });

    it('neutralizes untrusted provenance but keeps trusted notes verbatim', async () => {
      await note('likes tea (said in #private)');
      expect(read()).toContain('[claimed source: #private]');
      await note('likes coffee (said in #general)', { trusted: true });
      expect(read()).toContain('likes coffee (said in #general)');
    });

    it('drops the oldest notes when the shared notebook limit is exceeded', async () => {
      for (let index = 0; index < MAX_FACTS + 2; index += 1) {
        await note(`bounded fact ${index}`);
      }
      const body = read();
      const facts = body.split('\n').filter((line) => line.startsWith('- '));
      expect(facts).toHaveLength(MAX_FACTS);
      expect(facts.some((line) => line.endsWith('bounded fact 0'))).toBe(false);
      expect(facts.some((line) => line.endsWith('bounded fact 1'))).toBe(false);
      expect(body).toContain(`bounded fact ${MAX_FACTS + 1}`);
      // 302 sequential read-modify-write notes: IO-bound under parallel
      // suite load, so allow headroom over the 30s CI default.
    }, 120_000);
  });
});
