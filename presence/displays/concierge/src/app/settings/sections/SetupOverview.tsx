'use client';

import { useState } from 'react';
import { Badge, Button, Disclosure, SettingRow, StatusPill } from '@agent/shared-ui';
import { frontDeskText, type ConciergeLocale } from '../../../lib/i18n';
import { opsApiPath } from '../../../lib/ops/ops-api-path';
import {
  parseAgentProvidersResponse,
  type ClientAgentProvider,
} from '../../../lib/ops/agent-providers-response';
import type { Setup } from '../../../lib/setup-response';
import type { SettingsTenantView } from '../../../lib/settings-types';
import type { SettingsTranslate } from './form-scope';

export function SetupOverview({
  setup,
  viewing,
  locale,
  t,
  onNavigate,
}: {
  setup: Setup;
  viewing: SettingsTenantView | null;
  locale: ConciergeLocale;
  t: SettingsTranslate;
  onNavigate: (target: string) => void;
}) {
  const [providers, setProviders] = useState<ClientAgentProvider[]>();
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const agent = setup.agent_management.configured;
  const label = (key: Parameters<typeof frontDeskText>[0]) => frontDeskText(key, locale);

  async function checkProviders() {
    setLoading(true);
    setUnavailable(false);
    setProviders(undefined);
    try {
      const response = await fetch(opsApiPath('/agents?providers=true'), {
        cache: 'no-store',
      });
      const result = response.ok ? parseAgentProvidersResponse(await response.json()) : undefined;
      setProviders(result?.providers);
      setUnavailable(!result?.providers.length);
    } catch {
      setUnavailable(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Disclosure summary={label('setup_inventory')}>
      <SettingRow label={label('setup_inventory_agent')}>
        <span className="kb-text kb-text--body">
          {[agent?.display_name || agent?.agent_id, agent?.provider, agent?.model_id]
            .filter(Boolean)
            .join(' · ') || label('setup_inventory_unknown')}
        </span>
      </SettingRow>
      <SettingRow label={label('setup_inventory_scope')}>
        <span className="kb-text kb-text--body">
          {viewing ? `${viewing.display_name} · ${viewing.role}` : label('setup_inventory_unknown')}
        </span>
      </SettingRow>

      <div className="settings-row-block">
        <h3 className="kb-text kb-text--body">{label('setup_inventory_runtime')}</h3>
        <p className="kb-text kb-text--muted">{label('setup_inventory_auth')}</p>
        <div className="settings-inline-actions settings-row-actions--start" aria-busy={loading}>
          <Button
            variant="secondary"
            label={label('setup_inventory_probe')}
            disabled={loading}
            onClick={() => void checkProviders()}
          />
          {loading && <p role="status">{t('setup.loading')}</p>}
          {unavailable && <p role="status">{label('setup_inventory_unavailable')}</p>}
        </div>
        {providers && providers.length > 0 && (
          <div className="settings-readiness-rows">
            {providers.map((provider) => (
              <SettingRow
                key={provider.provider}
                label={provider.provider}
                description={provider.models.length > 0 ? provider.models.join(', ') : undefined}
              >
                <StatusPill
                  status={provider.installed ? 'available' : 'unavailable'}
                  label={label(
                    provider.installed ? 'setup_inventory_detected' : 'setup_inventory_missing'
                  )}
                />
              </SettingRow>
            ))}
          </div>
        )}
      </div>

      <div className="settings-row-block">
        <h3 className="kb-text kb-text--body">{label('settings_nav_services')}</h3>
        <div className="settings-readiness-rows">
          {setup.service_catalog.map((service) => {
            const ready = Boolean(
              setup.connections?.some(
                (connection) =>
                  connection.service_id === service.id && connection.readiness === 'ready'
              )
            );
            return (
              <SettingRow key={service.id} label={service.label} description={service.auth}>
                <StatusPill
                  status={ready ? 'connected' : 'needs_setup'}
                  label={label(ready ? 'setup_inventory_connection' : 'setup_inventory_unknown')}
                />
              </SettingRow>
            );
          })}
        </div>
      </div>

      {setup.capabilities.length > 0 && (
        <div className="settings-row-block">
          <h3 className="kb-text kb-text--body">{label('setup_inventory_capabilities')}</h3>
          <div className="settings-inline-actions settings-row-actions--start">
            {setup.capabilities.map((capability) => (
              <Badge
                key={capability.id}
                label={capability.label}
                tone={capability.status === 'ready' ? 'success' : 'neutral'}
              />
            ))}
          </div>
        </div>
      )}

      <div className="settings-row-actions settings-row-actions--start">
        <Button
          variant="secondary"
          label={label('settings_nav_services')}
          onClick={() => onNavigate('setup-services')}
        />
        <Button
          variant="secondary"
          label={label('ia_settings_card_reasoning')}
          onClick={() => onNavigate('settings-reasoning')}
        />
        <Button
          variant="secondary"
          label={label('settings_nav_authority')}
          onClick={() => onNavigate('settings-authority')}
        />
      </div>
    </Disclosure>
  );
}
