import { describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';
import {
  gateNoticesVisibleOn,
  needsYouGateNotice,
  onboardingGateNotice,
  operatorGateNotices,
  shellGateNotices,
} from './gate-notices';

describe('shell gate notices (APPR-02 / ONB-01/02)', () => {
  it('needs-you: counts, links to the inbox, severity follows overdue, nothing at zero', () => {
    const info = needsYouGateNotice({ total: 3, overdue: 0 }, 'en');
    expect(info).toMatchObject({
      id: 'shell-needs-you',
      kind: 'approval_pending',
      severity: 'info',
      source: 'concierge-shell',
      title: '3 waiting for your decision',
      cta: { label: 'Decide in Needs you', href: '/inbox' },
    });
    expect(needsYouGateNotice({ total: 3, overdue: 1 }, 'ja')).toMatchObject({
      severity: 'warn',
      title: '3 件があなたの判断を待っています',
    });
    expect(needsYouGateNotice({ total: 0, overdue: 0 }, 'en')).toBeNull();
    expect(needsYouGateNotice({ total: Number.NaN, overdue: 0 }, 'en')).toBeNull();
    expect(needsYouGateNotice(null, 'en')).toBeNull();
  });

  it('onboarding: only an explicit onboarded:false raises a notice, with an opt-in CTA', () => {
    const notice = onboardingGateNotice({ onboarded: false }, 'en');
    expect(notice).toMatchObject({
      id: 'shell-onboarding',
      kind: 'needs_onboarding',
      severity: 'warn',
      cta: { label: 'Continue setup', href: '/setup' },
    });
    expect(notice?.body).toMatch(/keep working here/);
    expect(onboardingGateNotice({ onboarded: true }, 'en')).toBeNull();
    // Unknown / malformed answers never nag.
    expect(onboardingGateNotice({}, 'en')).toBeNull();
    expect(onboardingGateNotice({ onboarded: 'false' }, 'en')).toBeNull();
    expect(onboardingGateNotice(null, 'en')).toBeNull();
  });

  it('stays quiet on the destination and sign-in routes', () => {
    for (const path of [
      '/inbox',
      '/inbox/x',
      '/setup',
      '/setup/first-run',
      '/settings',
      '/login',
    ]) {
      expect(gateNoticesVisibleOn(path)).toBe(false);
    }
    for (const path of ['/', '/work', '/w/mission/M-1', '/library', '/inboxes']) {
      expect(gateNoticesVisibleOn(path)).toBe(true);
    }
    expect(gateNoticesVisibleOn(null)).toBe(false);
    expect(
      shellGateNotices({
        pathname: '/inbox',
        locale: 'en',
        summary: { total: 2, overdue: 0 },
        me: { onboarded: false },
      })
    ).toEqual([]);
  });

  it('orders the more severe notice first', () => {
    const notices = shellGateNotices({
      pathname: '/',
      locale: 'en',
      summary: { total: 2, overdue: 0 },
      me: { onboarded: false },
    });
    expect(notices.map((notice) => notice.id)).toEqual(['shell-onboarding', 'shell-needs-you']);
  });

  // BR-P2-07 / APPR-04: browser-operator gates get a notice per structured kind,
  // from `byGateKind` — not from titles, and not folded into one generic count.
  describe('browser-operator gate notices (BR-P2-07 / APPR-04)', () => {
    const summary = {
      total: 6,
      overdue: 0,
      byGateKind: {
        approval_pending: 2,
        browser_operator_confirm: 1,
        credential_capture: 1,
        handoff_pending: 1,
        human_actuation: 1,
      },
    };

    it('emits one notice per kind with a filtered Needs you link and a structured data kind', () => {
      const notices = operatorGateNotices(summary, 'en');
      expect(notices.map((n) => [n.id, n.kind, n.cta.href])).toEqual([
        [
          'shell-gate-browser_operator_confirm',
          'browser_operator_confirm',
          '/inbox?reason=approval',
        ],
        ['shell-gate-credential_capture', 'credential_capture', '/inbox?reason=clarification'],
        ['shell-gate-handoff_pending', 'handoff_pending', '/inbox?reason=clarification'],
        ['shell-gate-human_actuation', 'human_actuation', '/inbox?reason=clarification'],
      ]);
      expect(notices[0]?.title).toBe('1 browser action waiting for your confirmation');
      expect(operatorGateNotices(summary, 'ja')[2]?.title).toBe(
        'ブラウザ作業の人手対応が 1 件あなたを待っています'
      );
    });

    it('the generic notice counts only what has no notice of its own (no double counting)', () => {
      expect(needsYouGateNotice(summary, 'en')?.title).toBe('2 waiting for your decision');
      // Only operator gates open: no generic notice at all.
      const onlyGates = {
        total: 2,
        overdue: 0,
        byGateKind: { browser_operator_confirm: 1, handoff_pending: 1 },
      };
      expect(needsYouGateNotice(onlyGates, 'en')).toBeNull();
      expect(
        shellGateNotices({ pathname: '/', locale: 'en', summary: onlyGates }).map((n) => n.kind)
      ).toEqual(['browser_operator_confirm', 'handoff_pending']);
    });

    it('without byGateKind (older server / nothing mapped) the plain total is unchanged', () => {
      expect(operatorGateNotices({ total: 3, overdue: 0 }, 'en')).toEqual([]);
      expect(operatorGateNotices(null, 'en')).toEqual([]);
      expect(needsYouGateNotice({ total: 3, overdue: 0 }, 'en')?.title).toBe(
        '3 waiting for your decision'
      );
    });

    it('ignores unreadable kind counts and never invents a notice', () => {
      expect(
        operatorGateNotices(
          {
            total: 1,
            overdue: 0,
            byGateKind: { browser_operator_confirm: Number.NaN, handoff_pending: -1 },
          },
          'en'
        )
      ).toEqual([]);
    });

    it('severity: warn only when overdue exceeds the non-operator items', () => {
      const overdueOnGate = {
        total: 3,
        overdue: 2,
        byGateKind: { approval_pending: 1, browser_operator_confirm: 2 },
      };
      expect(operatorGateNotices(overdueOnGate, 'en')[0]?.severity).toBe('warn');
      // Both overdue items are operator gates, so the generic notice stays calm.
      expect(needsYouGateNotice(overdueOnGate, 'en')?.severity).toBe('info');
      const overdueApproval = {
        total: 3,
        overdue: 1,
        byGateKind: { approval_pending: 1, browser_operator_confirm: 2 },
      };
      expect(operatorGateNotices(overdueApproval, 'en')[0]?.severity).toBe('info');
      expect(needsYouGateNotice(overdueApproval, 'en')?.severity).toBe('info');
    });

    it('stays quiet on the destination routes', () => {
      expect(shellGateNotices({ pathname: '/inbox', locale: 'en', summary })).toEqual([]);
    });

    it('merges cross-surface operator gates without duplicating ids (P1-5)', () => {
      const cross = [
        {
          id: 'gate-terminal-pty-1',
          kind: 'human_actuation' as const,
          severity: 'warn' as const,
          title: 'Terminal password prompt',
          source: 'terminal-actuator',
          cta: {
            label: 'Resume',
            command: 'pnpm terminal resume pty-1 --observation "prompt cleared"',
          },
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'shell-gate-human_actuation',
          kind: 'human_actuation' as const,
          severity: 'warn' as const,
          title: 'duplicate id from store',
          source: 'operator-gate-store',
          cta: { label: 'Open', href: '/inbox' },
          created_at: '2026-12-01T00:00:01.000Z',
        },
      ];
      const notices = shellGateNotices({
        pathname: '/',
        locale: 'en',
        summary,
        crossSurfaceNotices: cross,
      });
      expect(notices.map((n) => n.id)).toContain('gate-terminal-pty-1');
      expect(notices.filter((n) => n.id === 'shell-gate-human_actuation')).toHaveLength(1);
    });
  });

  // ONB-03: the operations console (`/ops`, the former Chronos) is a segment of
  // the Concierge shell, so it gets the same notices from the same source — not
  // a second Chronos-only banner.
  describe('operations console (ONB-03)', () => {
    const input = {
      locale: 'en' as const,
      summary: { total: 2, overdue: 1 },
      me: { onboarded: false },
    };

    it('shows the same notices on /ops and /ops/* as on any Concierge route', () => {
      const elsewhere = shellGateNotices({ ...input, pathname: '/work' }).map((n) => n.id);
      expect(elsewhere).toEqual(['shell-onboarding', 'shell-needs-you']);
      for (const pathname of ['/ops', '/ops/discussion', '/ops/automation/runs']) {
        expect(gateNoticesVisibleOn(pathname)).toBe(true);
        expect(shellGateNotices({ ...input, pathname }).map((n) => n.id)).toEqual(elsewhere);
      }
    });

    it('mounts the banner once, in the root shell above every segment (no ops-only banner)', () => {
      const read = (relative: string) =>
        safeReadFile(pathResolver.rootResolve(`presence/displays/concierge/${relative}`), {
          encoding: 'utf8',
        }) as string;
      const root = read('src/app/layout.tsx');
      expect(root.match(/<GateNoticeBannerHost \/>/g)).toHaveLength(1);
      expect(root.indexOf('<GateNoticeBannerHost />')).toBeLessThan(root.indexOf('{children}'));
      expect(read('src/app/ops/layout.tsx')).not.toMatch(/GateNotice/);
    });
  });
});
