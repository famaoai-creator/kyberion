'use client';

import * as React from 'react';
import { Badge, Callout, StatusPill } from '@agent/shared-ui';
import type { SettingsTranslate } from './form-scope';

export type AutonomyProfileSummary = {
  policy_loaded: boolean;
  active_id: string | null;
  default_profile: string | null;
  description?: string;
  notify_veto_window_minutes: number;
  available_profiles: Array<{
    id: string;
    description?: string;
    notify_veto_window_minutes?: number;
  }>;
  rule_tiers: Record<string, 'auto' | 'notify' | 'approve'>;
  hard_gate: {
    intent_rules: string[];
    fallback_rules: string[];
    action_classes: string[];
  };
  relaxed_escalations: string[];
};

export type AutonomyRuleSummary = {
  id: string;
  intent_ids: string[];
  decision_types: string[];
  min_assurance: string;
  effective_tier?: 'auto' | 'notify' | 'approve';
  hard_gate?: boolean;
};

export function AutonomyProfileCard({
  profile,
  rules,
  t,
}: {
  profile: AutonomyProfileSummary;
  rules: readonly AutonomyRuleSummary[];
  t: SettingsTranslate;
}) {
  const autoRules = rules.filter((r) => r.effective_tier === 'auto');
  const notifyRules = rules.filter((r) => r.effective_tier === 'notify');
  const approveRules = rules.filter((r) => r.effective_tier === 'approve' || !r.effective_tier);

  return (
    <div className="settings-row-block" data-testid="autonomy-profile-card">
      <div className="settings-inline-actions settings-row-actions--start">
        <h4>{t('governance.autonomy_profile_title')}</h4>
        {profile.active_id ? <StatusPill status="active" label={`${profile.active_id}`} /> : null}
        <Badge
          label={t('governance.veto_window', { minutes: profile.notify_veto_window_minutes })}
          tone="info"
        />
      </div>
      <p className="kb-text kb-text--muted">
        {profile.description || t('governance.autonomy_profile_desc')}
      </p>

      <div className="settings-autonomy-tiers">
        <div className="settings-autonomy-tier" data-tier="auto">
          <div className="settings-autonomy-tier__head">
            <Badge label={t('governance.tier_auto')} tone="success" />
            <span className="kb-text kb-text--caption">{autoRules.length}</span>
          </div>
          <p className="kb-text kb-text--caption">
            {autoRules
              .map((r) => r.id)
              .slice(0, 4)
              .join(', ') || '—'}
          </p>
        </div>
        <div className="settings-autonomy-tier" data-tier="notify">
          <div className="settings-autonomy-tier__head">
            <Badge label={t('governance.tier_notify')} tone="warning" />
            <span className="kb-text kb-text--caption">{notifyRules.length}</span>
          </div>
          <p className="kb-text kb-text--caption">
            {notifyRules
              .map((r) => r.id)
              .slice(0, 4)
              .join(', ') || '—'}
          </p>
        </div>
        <div className="settings-autonomy-tier" data-tier="approve">
          <div className="settings-autonomy-tier__head">
            <Badge label={t('governance.tier_approve')} tone="danger" />
            <span className="kb-text kb-text--caption">{approveRules.length}</span>
          </div>
          <p className="kb-text kb-text--caption">
            {approveRules
              .map((r) => r.id)
              .slice(0, 4)
              .join(', ') || '—'}
          </p>
        </div>
      </div>

      <Callout
        tone="warning"
        title={t('governance.hard_gate_title')}
        body={t('governance.hard_gate_desc')}
      >
        <div className="settings-inline-actions settings-row-actions--start">
          {profile.hard_gate.intent_rules.map((rule) => (
            <Badge key={rule} label={rule} tone="danger" />
          ))}
          {profile.hard_gate.action_classes.map((cls) => (
            <Badge key={cls} label={cls} tone="neutral" />
          ))}
        </div>
      </Callout>

      {profile.available_profiles.length > 0 ? (
        <details className="kb-disclosure settings-disclosure">
          <summary>{t('governance.profiles_available')}</summary>
          <div className="kb-disclosure__body">
            <ul className="settings-plain-list">
              {profile.available_profiles.map((entry) => (
                <li key={entry.id} className="kb-text kb-text--muted">
                  <code>{entry.id}</code>{' '}
                  {entry.id === profile.active_id ? (
                    <Badge label={t('governance.profile_active_badge')} tone="success" />
                  ) : null}{' '}
                  {entry.description ?? ''}
                </li>
              ))}
            </ul>
          </div>
        </details>
      ) : null}
    </div>
  );
}
