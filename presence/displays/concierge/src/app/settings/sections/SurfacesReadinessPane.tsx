'use client';

import * as React from 'react';
import { SettingRow, SettingsGroup, StatusPill } from '@agent/shared-ui';
import { frontDeskFetch as fetch } from '../../../lib/front-desk-fetch';
import type { SurfacesReadinessView } from '../../../lib/surfaces-readiness-view';
import type { SettingsTranslate } from './form-scope';

function pillStatus(
  status: SurfacesReadinessView['status']
): 'completed' | 'needs_setup' | 'error' {
  if (status === 'ok') return 'completed';
  if (status === 'fail') return 'error';
  return 'needs_setup';
}

function pillLabel(status: SurfacesReadinessView['status'], t: SettingsTranslate): string {
  if (status === 'ok') return t('setup.completed');
  if (status === 'fail') return t('setup.diag_error');
  return t('setup.incomplete');
}

/**
 * MSG-04 — Settings › Connections projection of `pnpm surfaces doctor`.
 * Advisory only: never navigates the operator and never mutates surfaces.
 */
export function SurfacesReadinessPane({ t }: { t: SettingsTranslate }) {
  const [view, setView] = React.useState<SurfacesReadinessView | null>(null);
  const [unreachable, setUnreachable] = React.useState(false);

  React.useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const response = await fetch('/api/v1/surfaces-readiness', { cache: 'no-store' });
        const body = (await response.json().catch(() => null)) as
          (SurfacesReadinessView & { ok?: boolean }) | null;
        if (!current) return;
        if (!body || !Array.isArray(body.rows)) {
          setUnreachable(true);
          return;
        }
        setUnreachable(false);
        setView({
          status: body.status === 'ok' || body.status === 'fail' ? body.status : 'warn',
          next_steps: Array.isArray(body.next_steps) ? body.next_steps : [],
          rows: body.rows,
        });
      } catch {
        if (current) setUnreachable(true);
      }
    })();
    return () => {
      current = false;
    };
  }, []);

  if (!view && !unreachable) return null;

  return (
    <div data-testid="surfaces-readiness-pane">
      <SettingsGroup
        id="settings-surfaces-readiness"
        title={t('setup.surfaces_ready_title')}
        description={t('setup.surfaces_ready_description')}
      >
        {unreachable || !view ? (
          <div className="settings-row-block">
            <p className="kb-text kb-text--muted">{t('setup.surfaces_ready_unreachable')}</p>
            <p className="kb-text kb-text--caption readiness-command">
              <code>pnpm surfaces doctor --json</code>
            </p>
          </div>
        ) : (
          <>
            <div className="settings-row-block">
              <SettingRow label={t('setup.surfaces_ready_overall')}>
                <StatusPill status={pillStatus(view.status)} label={pillLabel(view.status, t)} />
              </SettingRow>
            </div>
            {view.rows.map((row) => (
              <div className="settings-row-group" key={row.surface}>
                <SettingRow label={row.surface}>
                  <div className="settings-inline-actions">
                    <StatusPill status={pillStatus(row.status)} label={pillLabel(row.status, t)} />
                  </div>
                </SettingRow>
                <div className="settings-row-block">
                  <p className="kb-text kb-text--muted">{row.summary}</p>
                  {row.next ? (
                    <p className="kb-text kb-text--caption readiness-command">
                      <code>{row.next}</code>
                    </p>
                  ) : null}
                </div>
              </div>
            ))}
            {view.next_steps.length > 0 ? (
              <div className="settings-row-block">
                <p className="kb-text kb-text--caption">{t('setup.surfaces_ready_next')}</p>
                {view.next_steps.map((step) => (
                  <p className="kb-text kb-text--caption readiness-command" key={step}>
                    <code>{step}</code>
                  </p>
                ))}
              </div>
            ) : null}
          </>
        )}
      </SettingsGroup>
    </div>
  );
}
