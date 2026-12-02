'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import { Button } from '@agent/shared-ui';
import type { GateNotice } from '@agent/core/surface/gate-notice';
import { frontDeskFetch as fetch } from '../lib/front-desk-fetch';
import { conciergeText, type ConciergeLocale } from '../lib/i18n';
import { fetchNeedsYouSummary, type NeedsYouSummary } from '../lib/needs-you-client';
import { gateNoticesVisibleOn, shellGateNotices } from '../lib/gate-notices';
import { useConciergeI18n } from '../lib/use-concierge-i18n';

/**
 * APPR-02 / ONB-01/02 — the shell-level gate banner. A polite status region
 * under the header: it tells the operator something is waiting and offers a
 * link. It never navigates on its own — no router call, no redirect, no focus
 * move — so a gate that arrives mid-task does not pull the operator away from
 * what they are doing (`libs/core/surface/gate-notice.ts`).
 */
function GateNoticeCopyButton({ notice, locale }: { notice: GateNotice; locale: ConciergeLocale }) {
  const [copied, setCopied] = React.useState(false);
  if (!notice.cta.command) return null;
  return (
    <button
      type="button"
      className="gate-notice__copy"
      data-testid="gate-notice-copy"
      data-copied={copied ? 'true' : undefined}
      title={notice.cta.command}
      onClick={() => {
        void navigator.clipboard?.writeText?.(notice.cta.command ?? '').then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      {copied ? conciergeText('gate_notice_command_copied', locale) : `${notice.cta.label}: `}
      {!copied ? <code>{notice.cta.command}</code> : null}
    </button>
  );
}

export function GateNoticeBanner({
  notices,
  locale,
}: {
  notices: readonly GateNotice[];
  locale: ConciergeLocale;
}) {
  if (notices.length === 0) return null;
  return (
    <div
      className="gate-notice-banner"
      role="status"
      aria-live="polite"
      aria-label={conciergeText('gate_notice_region_label', locale)}
      data-testid="gate-notice-banner"
    >
      {notices.map((notice) => (
        <div
          key={notice.id}
          className="gate-notice"
          data-gate-kind={notice.kind}
          data-severity={notice.severity}
        >
          <div className="gate-notice__text">
            <strong>{notice.title}</strong>
            {notice.body ? <span className="kb-text kb-text--muted"> {notice.body}</span> : null}
          </div>
          {notice.cta.href ? (
            <Button variant="secondary" href={notice.cta.href} label={notice.cta.label} />
          ) : notice.cta.command ? (
            <GateNoticeCopyButton notice={notice} locale={locale} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

interface MeSnapshot {
  onboarded?: unknown;
}

/**
 * Reads the two things the banner needs — the needs-you count and `/api/me`'s
 * onboarded flag — and renders `GateNoticeBanner`. Advisory: a failed read
 * shows nothing. The count refreshes when the tab becomes visible again.
 */
export function GateNoticeBannerHost() {
  const { locale } = useConciergeI18n();
  const pathname = usePathname();
  const visible = gateNoticesVisibleOn(pathname);
  const [summary, setSummary] = React.useState<NeedsYouSummary | null>(null);
  const [me, setMe] = React.useState<MeSnapshot | null>(null);
  const [crossSurface, setCrossSurface] = React.useState<GateNotice[]>([]);

  React.useEffect(() => {
    if (!visible) return undefined;
    const controller = new AbortController();
    const load = () => {
      fetchNeedsYouSummary(controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) setSummary(value);
        })
        .catch(() => {
          if (!controller.signal.aborted) setSummary(null);
        });
      fetch('/api/v1/operator-gates', { cache: 'no-store', signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { ok?: boolean; items?: GateNotice[] } | null) => {
          if (!controller.signal.aborted && body?.ok && Array.isArray(body.items)) {
            setCrossSurface(body.items);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setCrossSurface([]);
        });
    };
    load();
    fetch('/api/me', { cache: 'no-store', signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: MeSnapshot | null) => {
        if (!controller.signal.aborted) setMe(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMe(null);
      });
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [visible]);

  return (
    <GateNoticeBanner
      notices={shellGateNotices({
        pathname,
        locale,
        summary,
        me,
        crossSurfaceNotices: crossSurface,
      })}
      locale={locale}
    />
  );
}
