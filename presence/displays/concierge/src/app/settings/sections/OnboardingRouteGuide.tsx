'use client';

import * as React from 'react';
import { Badge, Button } from '@agent/shared-ui';
import { frontDeskText, type ConciergeLocale, type FrontDeskMessageKey } from '../../../lib/i18n';

export function OnboardingRouteGuide({
  locale,
  companyHref,
  onNavigate,
}: {
  locale: ConciergeLocale;
  companyHref: string;
  onNavigate: (target: string) => void;
}) {
  const text = (key: FrontDeskMessageKey) => frontDeskText(key, locale);

  return (
    <div className="settings-row-block" data-testid="onboarding-route-guide">
      <div className="settings-route-header">
        <h3 className="kb-text kb-text--title">{text('ia_settings_routes_title')}</h3>
        <p className="kb-text kb-text--muted">{text('ia_settings_routes_lead')}</p>
      </div>
      <div className="settings-route-grid">
        <article className="settings-route-card" data-route="personal">
          <div className="settings-route-card__head">
            <h4 className="kb-text kb-text--body">{text('ia_settings_routes_personal_title')}</h4>
            <Badge label={text('ia_settings_checklist_status_done')} tone="neutral" />
          </div>
          <p className="kb-text kb-text--muted">{text('ia_settings_routes_personal_desc')}</p>
          <p className="kb-text kb-text--caption">{text('ia_settings_routes_personal_steps')}</p>
          <div className="settings-inline-actions settings-row-actions--start">
            <Button
              label={text('ia_settings_routes_personal_cta')}
              variant="secondary"
              onClick={() => onNavigate('#setup-profile')}
            />
          </div>
        </article>

        <article className="settings-route-card" data-route="ai_company">
          <div className="settings-route-card__head">
            <h4 className="kb-text kb-text--body">{text('ia_settings_routes_company_title')}</h4>
          </div>
          <p className="kb-text kb-text--muted">{text('ia_settings_routes_company_desc')}</p>
          <p className="kb-text kb-text--caption">{text('ia_settings_routes_company_steps')}</p>
          <div className="settings-inline-actions settings-row-actions--start">
            <Button
              label={text('ia_settings_routes_company_cta')}
              variant="secondary"
              href={companyHref}
            />
          </div>
        </article>

        <article className="settings-route-card" data-route="existing_org">
          <div className="settings-route-card__head">
            <h4 className="kb-text kb-text--body">{text('ia_settings_routes_org_title')}</h4>
          </div>
          <p className="kb-text kb-text--muted">{text('ia_settings_routes_org_desc')}</p>
          <p className="kb-text kb-text--caption">{text('ia_settings_routes_org_steps')}</p>
          <div className="settings-inline-actions settings-row-actions--start">
            <Button
              label={text('ia_settings_routes_org_cta')}
              variant="secondary"
              onClick={() => onNavigate('#settings-members')}
            />
          </div>
        </article>
      </div>
    </div>
  );
}
