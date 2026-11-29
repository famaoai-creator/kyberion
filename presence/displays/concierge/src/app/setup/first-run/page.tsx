'use client';

import * as React from 'react';
import { Callout, PageHeader, SettingRow, SettingsGroup, StatusPill } from '@agent/shared-ui';
import { createSigninRequestGuard } from '../../../lib/signin-request-guard';
import { useConciergeI18n } from '../../../lib/use-concierge-i18n';
import { frontDeskText } from '../../../lib/i18n';
import { storeFrontDeskToken } from '../../../lib/front-desk-auth-token';
import { IdentityLinkSection } from '../identity-link-section';
import { SsoSettingsForm } from '../sso-settings-form';
import { companySetupHref } from '../company/company-setup-model';
import '../../settings/settings.css';

/**
 * First-run setup: open only while no owner can sign in from a browser. The
 * one-time code comes from `pnpm organization first-run code` on the host and
 * arrives in the URL fragment, which never reaches the server; it is read once
 * and removed from the address bar. Claiming returns an owner token exactly
 * once, which this tab then uses like a pasted `/signin` token.
 */

type Claimed = { token: string; tenant_slug: string; member_id: string };

function codeFromHash(hash: string): string {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return params.get('code')?.trim() ?? '';
}

export default function FirstRunSetupPage() {
  const { locale, t } = useConciergeI18n();
  const [state, setState] = React.useState<'loading' | 'unavailable' | 'unclaimed' | 'claimed'>(
    'loading'
  );
  const [statusAttempt, setStatusAttempt] = React.useState(0);
  const [code, setCode] = React.useState('');
  const [tenantSlug, setTenantSlug] = React.useState('');
  const [tenantName, setTenantName] = React.useState('');
  const [displayName, setDisplayName] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const requests = React.useRef(createSigninRequestGuard());
  React.useEffect(() => () => requests.current.cancel(), []);
  const [error, setError] = React.useState<string | null>(null);
  const [tokenStored, setTokenStored] = React.useState(false);
  const [claimed, setClaimed] = React.useState<Claimed | null>(null);

  React.useEffect(() => {
    const fromHash = codeFromHash(window.location.hash);
    if (fromHash) {
      setCode(fromHash);
      window.history.replaceState(null, '', '/setup/first-run');
    }
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    setState('loading');
    void (async () => {
      try {
        const response = await fetch('/api/setup/first-run', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const data = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        setState(
          response.ok &&
            data?.ok === true &&
            (data.state === 'unclaimed' || data.state === 'claimed')
            ? data.state
            : 'unavailable'
        );
      } catch {
        if (!controller.signal.aborted) setState('unavailable');
      }
    })();
    return () => controller.abort();
  }, [statusAttempt]);

  const submit = async () => {
    const attempt = requests.current.begin();
    if (!attempt) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/setup/first-run', {
        method: 'POST',
        signal: attempt.signal,
        credentials: 'same-origin',
        mode: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          tenant_slug: tenantSlug.trim(),
          ...(tenantName.trim() ? { tenant_display_name: tenantName.trim() } : {}),
          display_name: displayName.trim(),
        }),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok) {
        const saved = attempt.current() && storeFrontDeskToken(String(data.token));
        setTokenStored(saved);
        if (!saved) setError(frontDeskText('signin_storage_error', locale));
        setClaimed({
          token: String(data.token),
          tenant_slug: String(data.tenant_slug),
          member_id: String(data.member_id),
        });
        return;
      }
      if (!attempt.current()) return;
      const errorCode = typeof data?.error === 'string' ? data.error : '';
      if (errorCode === 'claimed') setState('claimed');
      else if (errorCode.startsWith('code_'))
        setError(frontDeskText('first_run_error_code', locale));
      else if (errorCode === 'invalid_input')
        setError(frontDeskText('first_run_error_input', locale));
      else setError(frontDeskText('first_run_error_generic', locale));
    } catch {
      if (attempt.current()) setError(frontDeskText('first_run_error_generic', locale));
    } finally {
      attempt.finish();
      setBusy(false);
    }
  };

  const activeStep = claimed ? 3 : code.trim() ? 2 : 1;

  if (claimed) {
    return (
      <main className="kb-page settings-page kb-settings" data-width="default">
        <PageHeader
          title={frontDeskText('first_run_title', locale)}
          subtitle={frontDeskText('first_run_done_title', locale)}
        />
        <ol className="first-run-steps">
          <li className="first-run-steps__item" data-state="done">
            {t('first_run_step_code')}
          </li>
          <li className="first-run-steps__item" data-state="done">
            {t('first_run_step_owner')}
          </li>
          <li className="first-run-steps__item" data-state="current" aria-current="step">
            {t('first_run_step_connect')}
          </li>
        </ol>
        <section className="pane" aria-label={frontDeskText('first_run_done_title', locale)}>
          <SettingsGroup
            id="first-run-claimed"
            title={frontDeskText('first_run_done_title', locale)}
            description={frontDeskText('first_run_token_lead', locale)}
          >
            <div className="settings-row-block">
              <div className="settings-inline-actions settings-row-actions--start">
                <StatusPill status="completed" label={t('first_run_step_owner')} />
              </div>
              <code className="first-run-token">{claimed.token}</code>
            </div>
            {error ? (
              <div className="settings-row-block">
                <p className="notice error" role="alert">
                  {error}
                </p>
              </div>
            ) : null}
            {tokenStored ? (
              <div className="settings-row-block settings-sso">
                <SsoSettingsForm />
                <IdentityLinkSection />
              </div>
            ) : null}
            <div className="settings-row-actions settings-row-actions--start">
              {tokenStored ? (
                <a
                  className="kb-btn kb-btn--primary action-button"
                  href={companySetupHref(claimed.tenant_slug)}
                >
                  {t('company_setup.entry')}
                </a>
              ) : (
                <button
                  type="button"
                  className="kb-btn kb-btn--primary action-button"
                  onClick={() => {
                    const saved = storeFrontDeskToken(claimed.token);
                    setTokenStored(saved);
                    setError(saved ? null : frontDeskText('signin_storage_error', locale));
                  }}
                >
                  {frontDeskText('signin_submit', locale)}
                </button>
              )}
            </div>
          </SettingsGroup>
        </section>
      </main>
    );
  }

  return (
    <main className="kb-page settings-page kb-settings" data-width="default">
      <PageHeader
        title={frontDeskText('first_run_title', locale)}
        subtitle={frontDeskText('first_run_lead', locale)}
      />
      <ol className="first-run-steps">
        <li
          className="first-run-steps__item"
          data-state={activeStep > 1 ? 'done' : 'current'}
          aria-current={activeStep === 1 ? 'step' : undefined}
        >
          {t('first_run_step_code')}
        </li>
        <li
          className="first-run-steps__item"
          data-state={activeStep === 2 ? 'current' : 'upcoming'}
          aria-current={activeStep === 2 ? 'step' : undefined}
        >
          {t('first_run_step_owner')}
        </li>
        <li className="first-run-steps__item" data-state="upcoming">
          {t('first_run_step_connect')}
        </li>
      </ol>
      <section className="pane" aria-label={frontDeskText('first_run_title', locale)}>
        <SettingsGroup id="first-run-setup" title={frontDeskText('first_run_title', locale)}>
          {state === 'loading' ? (
            <div className="settings-row-block">
              <p className="notice" role="status">
                {frontDeskText('first_run_loading', locale)}
              </p>
            </div>
          ) : state === 'unavailable' ? (
            <>
              <div className="settings-row-block">
                <Callout tone="danger" title={frontDeskText('first_run_unavailable', locale)} />
              </div>
              <div className="settings-row-actions settings-row-actions--start">
                <button
                  type="button"
                  className="kb-btn kb-btn--secondary action-button"
                  onClick={() => setStatusAttempt((value) => value + 1)}
                >
                  {frontDeskText('first_run_retry', locale)}
                </button>
              </div>
            </>
          ) : state === 'claimed' ? (
            <>
              <div className="settings-row-block">
                <Callout tone="info" title={frontDeskText('first_run_claimed', locale)} />
              </div>
              <div className="settings-row-actions settings-row-actions--start">
                <a className="kb-btn kb-btn--primary action-button" href="/login">
                  {frontDeskText('first_run_signin_link', locale)}
                </a>
              </div>
            </>
          ) : state === 'unclaimed' ? (
            <>
              <SettingRow
                label={frontDeskText('first_run_code_label', locale)}
                description={frontDeskText('first_run_code_hint', locale)}
                control_id="first-run-code"
              >
                <input
                  id="first-run-code"
                  className="kb-input"
                  value={code}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setCode(event.target.value)}
                />
              </SettingRow>
              <SettingRow
                label={frontDeskText('first_run_tenant_slug_label', locale)}
                control_id="first-run-tenant-slug"
              >
                <input
                  id="first-run-tenant-slug"
                  className="kb-input"
                  value={tenantSlug}
                  maxLength={31}
                  pattern="[a-z][a-z0-9-]{1,30}"
                  autoComplete="off"
                  onChange={(event) => setTenantSlug(event.target.value.toLowerCase())}
                />
              </SettingRow>
              <SettingRow
                label={frontDeskText('first_run_tenant_name_label', locale)}
                control_id="first-run-tenant-name"
              >
                <input
                  id="first-run-tenant-name"
                  className="kb-input"
                  value={tenantName}
                  maxLength={80}
                  onChange={(event) => setTenantName(event.target.value)}
                />
              </SettingRow>
              <SettingRow
                label={frontDeskText('first_run_display_name_label', locale)}
                control_id="first-run-display-name"
              >
                <input
                  id="first-run-display-name"
                  className="kb-input"
                  value={displayName}
                  maxLength={80}
                  onChange={(event) => setDisplayName(event.target.value)}
                />
              </SettingRow>
              {error ? (
                <div className="settings-row-block">
                  <p className="notice error" role="alert">
                    {error}
                  </p>
                </div>
              ) : null}
              <div className="settings-row-actions">
                <button
                  type="button"
                  className="kb-btn kb-btn--primary action-button"
                  disabled={busy || !code.trim() || !tenantSlug.trim() || !displayName.trim()}
                  onClick={() => void submit()}
                >
                  {frontDeskText('first_run_submit', locale)}
                </button>
              </div>
            </>
          ) : null}
        </SettingsGroup>
      </section>
    </main>
  );
}
