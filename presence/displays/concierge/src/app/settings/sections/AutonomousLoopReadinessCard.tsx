'use client';

import * as React from 'react';
import { Badge, Button, Callout, SettingsGroup, Skeleton, StatusPill } from '@agent/shared-ui';
import { frontDeskFetch as fetch } from '../../../lib/front-desk-fetch';
import { frontDeskText, type ConciergeLocale, type FrontDeskMessageKey } from '../../../lib/i18n';

type DiagnosticItem = {
  code: string;
  severity: 'blocker' | 'warning';
  area: 'operations' | 'learning';
  action: string;
};

type AutonomousLoopReport = {
  status: 'ready' | 'degraded' | 'blocked';
  ready_for_unattended_loop: boolean;
  evaluated_at: string;
  heartbeats: { total: number; healthy: number; unhealthy_ids: string[] };
  dots: {
    active_charters: number;
    charter_load_errors: number;
    recent_delivered: number;
    recent_failed: number;
    recent_rejected: number;
  };
  memory_loop: {
    loop_status: string;
    window_days: number;
    promoted_eligible?: number;
    delivered_count?: number;
    usage_recorded?: number;
    warning?: string;
    usage_warning?: string;
  };
  factory?: {
    tenant_slug?: string;
    ready: boolean;
    halted?: boolean;
    active_mandate_count: number;
    graduated_actions: string[];
  };
  findings: string[];
  diagnostics: DiagnosticItem[];
  next_check?: DiagnosticItem;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function parseReport(body: unknown): AutonomousLoopReport | null {
  if (!isRecord(body) || body.ok !== true || !isRecord(body.autonomous_loop)) return null;
  const loop = body.autonomous_loop;
  if (loop.status !== 'ready' && loop.status !== 'degraded' && loop.status !== 'blocked') {
    return null;
  }
  if (!isRecord(loop.heartbeats) || !isRecord(loop.dots) || !isRecord(loop.memory_loop)) {
    return null;
  }
  return loop as unknown as AutonomousLoopReport;
}

export function AutonomousLoopReadinessCard({
  locale,
  selectedTenant,
}: {
  locale: ConciergeLocale;
  selectedTenant?: string;
}) {
  const text = (key: FrontDeskMessageKey) => frontDeskText(key, locale);
  const [report, setReport] = React.useState<AutonomousLoopReport | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [unavailable, setUnavailable] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    setUnavailable(false);
    try {
      const url = selectedTenant
        ? `/api/setup/readiness?tenant=${encodeURIComponent(selectedTenant)}`
        : '/api/setup/readiness';
      const res = await fetch(url, { cache: 'no-store' });
      const parsed = res.ok ? parseReport(await res.json().catch(() => null)) : null;
      if (!parsed) setUnavailable(true);
      setReport(parsed);
    } catch {
      setUnavailable(true);
      setReport(null);
    } finally {
      setLoading(false);
    }
  }, [selectedTenant]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const statusLabelKey: Record<AutonomousLoopReport['status'], FrontDeskMessageKey> = {
    ready: 'ia_settings_autonomy_loop_status_ready',
    degraded: 'ia_settings_autonomy_loop_status_degraded',
    blocked: 'ia_settings_autonomy_loop_status_blocked',
  };

  return (
    <div className="settings-subsection" id="settings-autonomous-loop">
      <SettingsGroup
        id="settings-autonomous-loop-group"
        title={text('ia_settings_autonomy_loop_title')}
        description={text('ia_settings_autonomy_loop_lead')}
      >
        {loading && !report ? (
          <div className="settings-row-block">
            <Skeleton shape="text" lines={2} label={text('ia_settings_checklist_loading')} />
          </div>
        ) : unavailable || !report ? (
          <div className="settings-row-block">
            <p className="kb-text kb-text--muted" role="status">
              {text('ia_settings_autonomy_loop_unavailable')}
            </p>
          </div>
        ) : (
          <>
            <div className="settings-row-block">
              <div className="settings-inline-actions settings-row-actions--start">
                <StatusPill status={report.status} label={text(statusLabelKey[report.status])} />
                {report.factory?.tenant_slug ? (
                  <Badge label={report.factory.tenant_slug} tone="neutral" />
                ) : null}
                <Button
                  label={text('ia_settings_autonomy_loop_refresh')}
                  variant="ghost"
                  disabled={loading}
                  onClick={() => void load()}
                />
              </div>
              <div className="settings-readiness-grid">
                <div className="settings-metric-tile">
                  <span className="kb-text kb-text--caption">
                    {text('ia_settings_autonomy_loop_heartbeats')}
                  </span>
                  <strong className="kb-text kb-text--body">
                    {report.heartbeats.healthy} / {report.heartbeats.total}
                  </strong>
                  {report.heartbeats.unhealthy_ids.length > 0 ? (
                    <span className="kb-text kb-text--caption">
                      {report.heartbeats.unhealthy_ids.join(', ')}
                    </span>
                  ) : null}
                </div>
                <div className="settings-metric-tile">
                  <span className="kb-text kb-text--caption">
                    {text('ia_settings_autonomy_loop_dots')}
                  </span>
                  <strong className="kb-text kb-text--body">
                    {report.dots.active_charters} active · {report.dots.recent_delivered} ok /{' '}
                    {report.dots.recent_failed} fail
                  </strong>
                </div>
                <div className="settings-metric-tile">
                  <span className="kb-text kb-text--caption">
                    {text('ia_settings_autonomy_loop_memory')}
                  </span>
                  <strong className="kb-text kb-text--body">
                    {report.memory_loop.loop_status}
                  </strong>
                </div>
                {report.factory ? (
                  <div className="settings-metric-tile">
                    <span className="kb-text kb-text--caption">
                      {text('ia_settings_autonomy_loop_factory')}
                    </span>
                    <strong className="kb-text kb-text--body">
                      {report.factory.ready ? 'READY' : 'NOT READY'} ·{' '}
                      {report.factory.active_mandate_count}
                    </strong>
                  </div>
                ) : null}
              </div>
            </div>
            {report.next_check ? (
              <div className="settings-row-block">
                <Callout
                  tone={report.next_check.severity === 'blocker' ? 'danger' : 'warning'}
                  title={text('ia_settings_autonomy_loop_next_check')}
                  body={report.next_check.action}
                />
              </div>
            ) : null}
          </>
        )}
      </SettingsGroup>
    </div>
  );
}
