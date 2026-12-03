import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeRmSync } from '../secure-io.js';
import { createGateNotice } from './gate-notice.js';
import {
  clearOperatorGate,
  listOpenOperatorGates,
  overrideOperatorGateRootForTests,
  recordOperatorGate,
  resetOperatorGateStoreForTests,
} from './operator-gate-store.js';

const TEST_ROOT = 'active/shared/tmp/vitest-operator-gates';

describe('operator-gate-store (P1-5)', () => {
  beforeEach(() => {
    overrideOperatorGateRootForTests(TEST_ROOT);
    resetOperatorGateStoreForTests();
  });

  afterEach(() => {
    resetOperatorGateStoreForTests();
    overrideOperatorGateRootForTests(null);
    const root = pathResolver.rootResolve(TEST_ROOT);
    if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
  });

  it('records open gates and drops cleared ones from the open list', () => {
    const notice = createGateNotice({
      id: 'gate-terminal-pty-1',
      kind: 'human_actuation',
      severity: 'warn',
      title: 'Terminal waiting on a password prompt',
      source: 'terminal-actuator',
      cta: {
        label: 'Resume',
        command: 'pnpm terminal resume pty-1 --observation "prompt cleared"',
      },
      created_at: new Date('2026-12-01T00:00:00.000Z'),
      correlation_id: 'pty-1',
    });
    recordOperatorGate(notice);
    expect(listOpenOperatorGates()).toEqual([
      expect.objectContaining({
        id: 'gate-terminal-pty-1',
        cta: expect.objectContaining({
          command: 'pnpm terminal resume pty-1 --observation "prompt cleared"',
        }),
      }),
    ]);
    clearOperatorGate(notice.id, new Date('2026-12-01T00:01:00.000Z'));
    expect(listOpenOperatorGates()).toEqual([]);
  });
});
