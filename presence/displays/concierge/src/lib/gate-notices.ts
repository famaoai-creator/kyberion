import {
  createGateNotice,
  type GateNotice,
  type GateNoticeKind,
} from '@agent/core/surface/gate-notice';
import type { NeedsYouSummary } from '@agent/core/surface/needs-you';
import { conciergeText, type ConciergeLocale } from './i18n';

/**
 * Shell-level gate notices (APPR-02, ONB-01/02). Pure: summary / identity in,
 * `GateNotice` out (the shared contract in `libs/core/surface/gate-notice.ts`).
 * A notice is a banner with an opt-in CTA — nothing here navigates, and no
 * caller may turn a notice into a redirect (`assertGateNoticeDidNotYank`).
 */

/** Where the one place to decide lives, and the setup destination. */
export const GATE_NOTICE_INBOX_HREF = '/inbox';
export const GATE_NOTICE_SETUP_HREF = '/setup';

/**
 * Routes that already are the destination (or must stay uninterrupted): the
 * banner would only repeat the page, or sit on a sign-in / bootstrap screen.
 */
const QUIET_PATH_PREFIXES = [
  '/inbox',
  '/setup',
  '/settings',
  '/login',
  '/signin',
  '/logout',
  '/join',
  '/auth',
] as const;

export function gateNoticesVisibleOn(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return !QUIET_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/** Summary fields the shell banner reads (structurally a slice of `NeedsYouSummary`). */
export type GateNoticeSummary = Pick<NeedsYouSummary, 'total' | 'overdue' | 'byGateKind'>;

/**
 * The browser-operator gate kinds that get a notice of their own (APPR-04,
 * BR-P2-07), keyed by the structured `GateNoticeKind` the needs-you summary
 * counts them under. Never matched against display text.
 */
const OPERATOR_GATE_NOTICES = [
  {
    kind: 'browser_operator_confirm',
    titleKey: 'gate_notice_browser_confirm_title',
    href: `${GATE_NOTICE_INBOX_HREF}?reason=approval`,
  },
  {
    kind: 'credential_capture',
    titleKey: 'gate_notice_credential_capture_title',
    href: `${GATE_NOTICE_INBOX_HREF}?reason=clarification`,
  },
  {
    kind: 'handoff_pending',
    titleKey: 'gate_notice_handoff_title',
    href: `${GATE_NOTICE_INBOX_HREF}?reason=clarification`,
  },
  {
    kind: 'human_actuation',
    titleKey: 'gate_notice_browser_question_title',
    href: `${GATE_NOTICE_INBOX_HREF}?reason=clarification`,
  },
] as const satisfies readonly {
  kind: GateNoticeKind;
  titleKey: Parameters<typeof conciergeText>[0];
  href: string;
}[];

function countOf(summary: GateNoticeSummary | null | undefined, kind: GateNoticeKind): number {
  const value = summary?.byGateKind?.[kind];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Open items that have a notice of their own (not part of the generic count). */
function operatorGateTotal(summary: GateNoticeSummary | null | undefined): number {
  return OPERATOR_GATE_NOTICES.reduce((sum, entry) => sum + countOf(summary, entry.kind), 0);
}

/**
 * "N waiting for your decision" with a link to Needs you. `null` at zero or on
 * an unreadable count — the shell never shows a guessed number. Overdue items
 * raise the severity, not the interruption. Browser-operator gates are counted
 * by `operatorGateNotices`; this one keeps the rest (approvals, reviews, …), so
 * with no operator gate open it is the plain total.
 */
export function needsYouGateNotice(
  summary: GateNoticeSummary | null | undefined,
  locale: ConciergeLocale
): GateNotice | null {
  if (!summary || !Number.isFinite(summary.total) || summary.total <= 0) return null;
  const operator = operatorGateTotal(summary);
  const count = Math.floor(summary.total) - operator;
  if (count <= 0) return null;
  // Some overdue item must be a non-operator one only when overdue exceeds the operator gates.
  const overdue = operator > 0 ? summary.overdue > operator : summary.overdue > 0;
  return createGateNotice({
    id: 'shell-needs-you',
    kind: 'approval_pending',
    severity: overdue ? 'warn' : 'info',
    title: conciergeText('ia_inbox_elsewhere', locale, { count }),
    source: 'concierge-shell',
    cta: { label: conciergeText('ia_inbox_elsewhere_link', locale), href: GATE_NOTICE_INBOX_HREF },
  });
}

/**
 * One notice per browser-operator gate kind that has open items (confirm,
 * sign-in, handoff, question), from the summary's structured `byGateKind`.
 * Each links to the filtered Needs you queue; none navigates by itself.
 */
export function operatorGateNotices(
  summary: GateNoticeSummary | null | undefined,
  locale: ConciergeLocale
): GateNotice[] {
  if (!summary) return [];
  const remainder = Math.max(0, Math.floor(summary.total) - operatorGateTotal(summary));
  // Overdue beyond the non-operator items means an operator gate is overdue.
  const severity = summary.overdue > remainder ? 'warn' : 'info';
  return OPERATOR_GATE_NOTICES.flatMap((entry) => {
    const count = countOf(summary, entry.kind);
    if (count === 0) return [];
    return [
      createGateNotice({
        id: `shell-gate-${entry.kind}`,
        kind: entry.kind,
        severity,
        title: conciergeText(entry.titleKey, locale, { count }),
        source: 'concierge-shell',
        cta: { label: conciergeText('ia_inbox_elsewhere_link', locale), href: entry.href },
      }),
    ];
  });
}

/**
 * Onboarding not finished. Only an explicit `onboarded: false` from `/api/me`
 * raises it; a missing or malformed answer stays silent rather than nagging.
 */
export function onboardingGateNotice(
  me: { onboarded?: unknown } | null | undefined,
  locale: ConciergeLocale
): GateNotice | null {
  if (!me || me.onboarded !== false) return null;
  return createGateNotice({
    id: 'shell-onboarding',
    kind: 'needs_onboarding',
    severity: 'warn',
    title: conciergeText('gate_notice_onboarding_title', locale),
    body: conciergeText('gate_notice_onboarding_body', locale),
    source: 'concierge-shell',
    cta: {
      label: conciergeText('gate_notice_onboarding_cta', locale),
      href: GATE_NOTICE_SETUP_HREF,
    },
  });
}

const SEVERITY_RANK = { critical: 0, warn: 1, info: 2 } as const;

/** Onboarding, needs-you and browser-operator gate notices for one route, most severe first. */
export function shellGateNotices(input: {
  pathname: string | null | undefined;
  locale: ConciergeLocale;
  summary?: GateNoticeSummary | null;
  me?: { onboarded?: unknown } | null;
  /** Cross-surface pauses (desktop/meeting/terminal) from operator-gate-store. */
  crossSurfaceNotices?: readonly GateNotice[] | null;
}): GateNotice[] {
  if (!gateNoticesVisibleOn(input.pathname)) return [];
  const seen = new Set<string>();
  const merged: GateNotice[] = [];
  for (const notice of [
    onboardingGateNotice(input.me, input.locale),
    needsYouGateNotice(input.summary, input.locale),
    ...operatorGateNotices(input.summary, input.locale),
    ...(input.crossSurfaceNotices ?? []),
  ]) {
    if (!notice || seen.has(notice.id)) continue;
    seen.add(notice.id);
    merged.push(notice);
  }
  return merged.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}
