import { describe, expect, it, vi } from 'vitest';

vi.mock('@agent/core/risky-op-registry', () => ({
  RISKY_OPS: { DESKTOP_DESTRUCTIVE_ACTION: 'desktop:destructive_action' },
  charterAdmitsRiskyOp: vi.fn(() => null),
}));

const { approvalMatchesBinding, desktopApprovalBinding } =
  await import('./system-desktop-approval.js');

describe('desktop approval binding', () => {
  const closeTab = (url: string, approval_request_id?: string) =>
    desktopApprovalBinding({ type: 'close_tab_by_url', url, approval_request_id }, 'sess-1');

  it('names the exact action and ignores the approval id handed back', () => {
    const asked = closeTab('https://docs.example');
    expect(asked.correlationId).toMatch(/^desktop-target:close_tab_by_url:[0-9a-f]{32}$/);
    expect(closeTab('https://docs.example', 'APR-1').correlationId).toBe(asked.correlationId);
  });

  it('refuses an approval granted for another target or session', () => {
    const granted = { correlationId: closeTab('https://docs.example').correlationId };
    expect(approvalMatchesBinding(granted, closeTab('https://docs.example'))).toBe(true);
    expect(approvalMatchesBinding(granted, closeTab('https://bank.example'))).toBe(false);
    const otherSession = desktopApprovalBinding(
      { type: 'close_tab_by_url', url: 'https://docs.example' } as never,
      'sess-2'
    );
    expect(approvalMatchesBinding(granted, otherSession)).toBe(false);
    expect(approvalMatchesBinding({}, closeTab('https://docs.example'))).toBe(false);
  });
});
