'use client';

import * as React from 'react';
import { frontDeskFetch as fetch } from '../../../lib/front-desk-fetch';
import { useConciergeI18n } from '../../../lib/use-concierge-i18n';
import { NeedsYouLink } from '../../../components/needs-you-link';
import { Button, Callout, Select, SettingRow, SettingsGroup, Badge } from '@agent/shared-ui';
import { FormScope, asText, type SettingsTranslate } from './form-scope';
import {
  AutonomyProfileCard,
  type AutonomyProfileSummary,
  type AutonomyRuleSummary,
} from './AutonomyProfileCard';

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

type Member = {
  member_id: string;
  display_name: string;
  external_identities: { issuer: string; subject: string; email?: string }[];
};
type Overview = {
  approval_rules: AutonomyRuleSummary[];
  autonomy_profile?: AutonomyProfileSummary | null;
  members: Member[];
  current_identity: { issuer: string; subject: string; email?: string } | null;
  viewer_member_id: string | null;
};

function readOverview(value: unknown): Overview | null {
  if (!record(value) || value.ok !== true) return null;
  return {
    approval_rules: Array.isArray(value.approval_rules)
      ? (value.approval_rules as AutonomyRuleSummary[])
      : [],
    autonomy_profile: record(value.autonomy_profile)
      ? (value.autonomy_profile as unknown as AutonomyProfileSummary)
      : null,
    members: Array.isArray(value.members) ? (value.members as Member[]) : [],
    current_identity: record(value.current_identity)
      ? (value.current_identity as Overview['current_identity'])
      : null,
    viewer_member_id: typeof value.viewer_member_id === 'string' ? value.viewer_member_id : null,
  };
}

const TIER_BADGE_TONE: Record<'auto' | 'notify' | 'approve', 'success' | 'warning' | 'danger'> = {
  auto: 'success',
  notify: 'warning',
  approve: 'danger',
};

export function GovernanceSection({
  t,
  selectedTenant,
}: {
  t: SettingsTranslate;
  selectedTenant?: string;
}) {
  const { locale } = useConciergeI18n();
  const [data, setData] = React.useState<Overview | null>(null);
  const [linkMember, setLinkMember] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const url = selectedTenant
        ? `/api/governance-overview?tenant=${encodeURIComponent(selectedTenant)}`
        : '/api/governance-overview';
      const res = await fetch(url, { cache: 'no-store' });
      setData(readOverview(await res.json().catch(() => null)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [selectedTenant]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return error ? <p role="alert">{error}</p> : null;

  const ruleGroups = [
    {
      label: t('governance.rules_authority'),
      rules: data.approval_rules.filter((r) => r.min_assurance === 'A3'),
    },
    {
      label: t('governance.rules_decisions'),
      rules: data.approval_rules.filter(
        (r) => r.min_assurance !== 'A3' && r.decision_types.length > 0
      ),
    },
    {
      label: t('governance.rules_operations'),
      rules: data.approval_rules.filter(
        (r) => r.min_assurance !== 'A3' && r.decision_types.length === 0
      ),
    },
  ];

  return (
    <SettingsGroup id="settings-governance" title={t('governance.title')}>
      <div className="settings-row-block">
        <h4>{t('governance.pending_title')}</h4>
        {/* MSN-SHELL-IA: approvals (A3 passkey ones included) are decided in
            one place, /inbox; settings shows the count and the link only. */}
        <NeedsYouLink reason="approval" locale={locale} />
      </div>

      {data.autonomy_profile ? (
        <AutonomyProfileCard profile={data.autonomy_profile} rules={data.approval_rules} t={t} />
      ) : null}

      <div className="settings-row-block">
        <h4>{t('governance.rules_title')}</h4>
        {ruleGroups.map((group) => (
          <details key={group.label} open={group.rules.length > 0}>
            <summary>
              {group.label} ({group.rules.length})
            </summary>
            <ul>
              {group.rules.map((rule) => (
                <li key={rule.id} className="kb-text">
                  <code>{rule.id}</code>{' '}
                  {rule.effective_tier ? (
                    <Badge
                      label={t(`governance.tier_${rule.effective_tier}`)}
                      tone={TIER_BADGE_TONE[rule.effective_tier]}
                    />
                  ) : null}{' '}
                  {rule.hard_gate ? (
                    <Badge label={t('governance.hard_gate_badge')} tone="danger" />
                  ) : null}{' '}
                  {rule.min_assurance !== 'A1' && (
                    <Badge label={rule.min_assurance} tone="warning" />
                  )}{' '}
                  {[...rule.intent_ids, ...rule.decision_types].slice(0, 4).join(', ')}
                </li>
              ))}
            </ul>
          </details>
        ))}
      </div>

      <div className="settings-row-block">
        <h4>{t('governance.identity_title')}</h4>
        {data.current_identity ? (
          <>
            <p className="kb-text">
              {t('governance.identity_current', {
                issuer: data.current_identity.issuer,
                subject: data.current_identity.subject,
              })}{' '}
              {data.viewer_member_id ? (
                <Badge
                  label={t('governance.identity_linked', { member: data.viewer_member_id })}
                  tone="success"
                />
              ) : (
                <Badge label={t('governance.identity_unlinked')} tone="warning" />
              )}
            </p>
            {!data.viewer_member_id && (
              <FormScope
                fields={{ 'governance.link_member': (value) => setLinkMember(asText(value)) }}
              >
                <SettingRow
                  label={t('governance.identity_pick')}
                  control_id="governance-link-member"
                >
                  <Select
                    id="governance-link-member"
                    name="governance.link_member"
                    label={t('governance.identity_pick')}
                    hide_label
                    value={linkMember}
                    disabled={busy}
                    placeholder="—"
                    options={data.members.map((member) => ({
                      value: member.member_id,
                      label: `${member.display_name} (${member.member_id})`,
                    }))}
                  />
                </SettingRow>
                <div className="settings-row-actions">
                  <Button
                    label={busy ? '…' : t('governance.identity_link_button')}
                    variant="primary"
                    disabled={busy || !linkMember}
                    onClick={() =>
                      void run(async () => {
                        const res = await fetch('/api/governance-overview', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ action: 'link_identity', member_id: linkMember }),
                        });
                        const value: unknown = await res.json().catch(() => null);
                        if (!res.ok || !record(value) || value.ok !== true)
                          throw new Error(
                            record(value) && typeof value.error === 'string'
                              ? value.error
                              : `http_${res.status}`
                          );
                        setMessage(
                          t('governance.linked_msg', {
                            subject: data.current_identity?.subject ?? '',
                            member: linkMember,
                          })
                        );
                        await load();
                      })
                    }
                  />
                </div>
              </FormScope>
            )}
          </>
        ) : (
          <p className="kb-text kb-text--muted">{t('governance.identity_not_oidc')}</p>
        )}
        {data.members.some((m) => m.external_identities.length > 0) && (
          <ul>
            {data.members
              .filter((m) => m.external_identities.length > 0)
              .map((m) => (
                <li key={m.member_id} className="kb-text kb-text--muted">
                  {m.display_name}:{' '}
                  {m.external_identities.map((i) => `${i.issuer}/${i.subject}`).join(', ')}
                </li>
              ))}
          </ul>
        )}
      </div>
      {error && <Callout tone="danger" title={error} />}
      {message && (
        <p role="status" className="kb-text kb-text--body">
          {message}
        </p>
      )}
    </SettingsGroup>
  );
}
