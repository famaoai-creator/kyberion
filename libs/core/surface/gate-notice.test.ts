import { describe, expect, it } from 'vitest';
import { assertGateNoticeDidNotYank, createGateNotice } from './gate-notice.js';

describe('gate-notice (APPR-01)', () => {
  it('requires title, source, and a CTA with href or command', () => {
    const notice = createGateNotice({
      id: 'gate-1',
      kind: 'handoff_pending',
      severity: 'warn',
      title: 'Passkey required',
      source: 'browser-operator',
      cta: {
        label: 'Resume',
        command: 'pnpm kyberion browser delegate handoff resume BOD-1 --observation done',
      },
      created_at: '2026-12-01T00:00:00.000Z',
    });
    expect(notice.kind).toBe('handoff_pending');
    expect(notice.cta.command).toContain('handoff resume');
    expect(() =>
      createGateNotice({
        id: 'x',
        kind: 'other',
        severity: 'info',
        title: 't',
        source: 's',
        cta: { label: 'Go' },
      })
    ).toThrow(/cta.href or cta.command/);
  });

  it('encodes the no-yank invariant for UI tests', () => {
    expect(() => assertGateNoticeDidNotYank([])).not.toThrow();
    expect(() => assertGateNoticeDidNotYank(['router.push(/inbox)'])).toThrow(/GATE_NOTICE_YANK/);
  });
});
