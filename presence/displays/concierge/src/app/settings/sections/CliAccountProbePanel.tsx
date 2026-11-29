'use client';

import * as React from 'react';
import { Badge, Button, Callout, Checkbox, SettingRow, StatusPill } from '@agent/shared-ui';
import { frontDeskFetch as fetch } from '../../../lib/front-desk-fetch';
import { FormScope, type SettingsTranslate } from './form-scope';

export type CliAccountItem = {
  provider: string;
  status: 'available' | 'unavailable';
  account_type: string | null;
  plan: string | null;
  registration_status:
    'already_registered' | 'would_register' | 'plan_unavailable' | 'cli_unavailable';
  registered_training_use?: string;
  registered_plan?: string;
  next_action?: string;
};

type ProbeResponse = {
  ok: true;
  tenant: string;
  review_token?: string;
  accounts: CliAccountItem[];
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function parseProbeResponse(value: unknown): ProbeResponse | null {
  if (!isRecord(value) || value.ok !== true || typeof value.tenant !== 'string') return null;
  if (!Array.isArray(value.accounts)) return null;
  return value as unknown as ProbeResponse;
}

const STATUS_PILL_MAP: Record<
  CliAccountItem['registration_status'],
  'completed' | 'available' | 'pending' | 'unavailable'
> = {
  already_registered: 'completed',
  would_register: 'available',
  plan_unavailable: 'pending',
  cli_unavailable: 'unavailable',
};

export function CliAccountProbePanel({
  tenant,
  busy,
  t,
  onPrefill,
  onBatchRegistered,
}: {
  tenant: string;
  busy: boolean;
  t: SettingsTranslate;
  onPrefill: (provider: string, plan: string | null) => void;
  onBatchRegistered: () => Promise<void>;
}) {
  const [probing, setProbing] = React.useState(false);
  const [applying, setApplying] = React.useState(false);
  const [accepted, setAccepted] = React.useState(false);
  const [probe, setProbe] = React.useState<ProbeResponse | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setProbe(null);
    setAccepted(false);
    setNotice(null);
    setError(null);
  }, [tenant]);

  async function detect() {
    if (!tenant) return;
    setProbing(true);
    setError(null);
    setNotice(null);
    setAccepted(false);
    try {
      const res = await fetch(
        `/api/tenant-attestation/cli-accounts?tenant=${encodeURIComponent(tenant)}`,
        { cache: 'no-store' }
      );
      const data: unknown = await res.json().catch(() => null);
      const parsed = res.ok ? parseProbeResponse(data) : null;
      if (!parsed) {
        throw new Error(
          isRecord(data) && typeof data.error === 'string' ? data.error : `http_${res.status}`
        );
      }
      setProbe(parsed);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  }

  async function registerBatch() {
    if (!probe?.review_token || !accepted) return;
    setApplying(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/tenant-attestation/cli-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenant,
          review_token: probe.review_token,
          accept: true,
        }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok || !isRecord(data) || data.ok !== true) {
        throw new Error(
          isRecord(data) && typeof data.error === 'string' ? data.error : `http_${res.status}`
        );
      }
      const results = Array.isArray(data.results) ? data.results : [];
      const registeredCount = results.filter(
        (item) => isRecord(item) && item.status === 'registered'
      ).length;
      setNotice(t('attestation.batch_registered_msg', { count: registeredCount }));
      await onBatchRegistered();
      await detect();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setApplying(false);
    }
  }

  const candidateCount =
    probe?.accounts.filter((item) => item.registration_status === 'would_register').length ?? 0;

  return (
    <div className="settings-row-block" data-testid="cli-account-probe-panel">
      <div className="settings-inline-actions settings-row-actions--start">
        <h4>{t('attestation.cli_probe_title')}</h4>
        <Button
          label={probing ? t('attestation.cli_probe_running') : t('attestation.cli_probe_run')}
          variant="secondary"
          disabled={busy || probing || applying || !tenant}
          onClick={() => void detect()}
        />
      </div>
      <p className="kb-text kb-text--muted">{t('attestation.cli_probe_desc')}</p>

      {probe ? (
        <div className="settings-readiness-rows">
          {probe.accounts.map((account) => {
            const statusKey =
              `attestation.cli_status_${account.registration_status}` as Parameters<SettingsTranslate>[0];
            const descParts = [
              account.plan ? `${t('attestation.col_plan')}: ${account.plan}` : null,
              account.account_type ?? null,
              account.registered_training_use
                ? `training_use: ${account.registered_training_use}`
                : null,
              account.next_action ?? null,
            ].filter(Boolean);
            return (
              <SettingRow
                key={account.provider}
                label={account.provider}
                description={descParts.join(' · ') || undefined}
              >
                <div className="settings-inline-actions">
                  <StatusPill
                    status={STATUS_PILL_MAP[account.registration_status]}
                    label={t(statusKey)}
                  />
                  {account.plan ? <Badge label={account.plan} tone="neutral" /> : null}
                  {account.status === 'available' ? (
                    <Button
                      label={t('attestation.apply_to_form')}
                      variant="ghost"
                      disabled={busy || applying}
                      onClick={() => onPrefill(account.provider, account.plan)}
                    />
                  ) : null}
                </div>
              </SettingRow>
            );
          })}
        </div>
      ) : null}

      {probe?.review_token && candidateCount > 0 ? (
        <FormScope
          fields={{
            'cli_probe.confirm': (value) => setAccepted(Boolean(value)),
          }}
        >
          <div className="settings-row-confirm">
            <Checkbox
              id="cli-attest-batch-confirm"
              name="cli_probe.confirm"
              label={t('attestation.batch_confirm')}
              value={accepted}
              disabled={applying}
            />
            <div className="settings-inline-actions settings-row-actions--start">
              <Button
                label={applying ? '…' : t('attestation.batch_register')}
                variant="primary"
                disabled={!accepted || applying || busy}
                onClick={() => void registerBatch()}
              />
            </div>
          </div>
        </FormScope>
      ) : null}

      {error ? <Callout tone="danger" title={error} /> : null}
      {notice ? (
        <p role="status" className="kb-text kb-text--body">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
