'use client';

import * as React from 'react';
import { Badge, StatusPill } from '@agent/shared-ui';
import type { ConciergeMessageKey } from '../../../lib/i18n';
import type { SettingsTranslate } from './form-scope';

export type ProviderTierAvailability = {
  tier: 'public' | 'confidential' | 'personal' | string;
  usable: Array<{ provider: string; basis: string }>;
  denied: Array<{ provider: string; reason: string }>;
  note: string;
};

export type ProviderAvailabilityReport = {
  tenant_slug?: string;
  tenant_source: string;
  policy_status: string;
  tiers: ProviderTierAvailability[];
};

const TIER_KEYS: Record<string, ConciergeMessageKey> = {
  public: 'attestation.tier_public',
  confidential: 'attestation.tier_confidential',
  personal: 'attestation.tier_personal',
};

const BASIS_KEYS: Record<string, ConciergeMessageKey> = {
  'local-only': 'attestation.tier_basis_local_only',
  'tenant-attestation': 'attestation.tier_basis_tenant_attestation',
  'policy-training-use-none': 'attestation.tier_basis_policy',
  'approved-providers-exception': 'attestation.tier_basis_policy',
};

export function ProviderTierMatrix({
  availability,
  t,
}: {
  availability: ProviderAvailabilityReport;
  t: SettingsTranslate;
}) {
  if (!availability.tiers.length) return null;
  return (
    <div className="settings-row-block" data-testid="provider-tier-matrix">
      <h4>{t('attestation.tier_matrix_title')}</h4>
      <p className="kb-text kb-text--muted">{t('attestation.tier_matrix_desc')}</p>
      <div className="settings-tier-grid">
        {availability.tiers.map((tier) => {
          const titleKey = TIER_KEYS[tier.tier];
          const externalUsable = tier.usable.filter((entry) => entry.basis !== 'local-only');
          const tierReady =
            tier.tier === 'public' ? tier.usable.length > 0 : externalUsable.length > 0;
          return (
            <article key={tier.tier} className="settings-tier-card" data-tier={tier.tier}>
              <div className="settings-tier-card__head">
                <strong className="kb-text kb-text--body">
                  {titleKey ? t(titleKey) : tier.tier}
                </strong>
                <StatusPill
                  status={
                    tierReady ? 'available' : tier.usable.length > 0 ? 'pending' : 'unavailable'
                  }
                  label={
                    tier.usable.length > 0
                      ? t('attestation.tier_usable')
                      : t('attestation.tier_none_usable')
                  }
                />
              </div>
              <div className="settings-inline-actions settings-row-actions--start">
                {tier.usable.map((entry) => {
                  const basisKey = BASIS_KEYS[entry.basis];
                  return (
                    <Badge
                      key={`${tier.tier}-${entry.provider}`}
                      label={`${entry.provider}${basisKey ? ` (${t(basisKey)})` : ''}`}
                      tone={entry.basis === 'tenant-attestation' ? 'success' : 'neutral'}
                    />
                  );
                })}
              </div>
              {tier.denied.length > 0 ? (
                <details className="kb-disclosure settings-disclosure">
                  <summary>
                    {t('attestation.tier_denied_count', { count: tier.denied.length })}
                  </summary>
                  <div className="kb-disclosure__body">
                    <ul className="settings-plain-list">
                      {tier.denied.map((entry) => (
                        <li key={entry.provider} className="kb-text kb-text--caption">
                          <code>{entry.provider}</code> — {entry.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}
