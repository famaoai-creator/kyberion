import { ProjectPlanFields } from '../../management/ProjectPlanFields';
import { blankProjectPlan } from '../../management/management-client';
import * as React from 'react';
import { Callout, PageHeader, SettingRow, SettingsGroup, StatusPill } from '@agent/shared-ui';
import type { ConciergeMessageKey } from '../../../lib/i18n';
import {
  companyActionAllowed,
  companyApprovalHref,
  type CompanyAction,
  type CompanySetupState,
  type CompanyStage,
} from './company-setup-model';

type Translate = (key: ConciergeMessageKey, params?: Record<string, string | number>) => string;
const STAGES: CompanyStage[] = [
  'unregistered',
  'registered',
  'awaiting_approval',
  'active',
  'first_work_prepared',
];

export function CompanySetupView({
  state,
  t,
  changeTenant,
  updateDraft,
  act,
  refresh,
  dismissReview,
}: {
  state: CompanySetupState;
  t: Translate;
  changeTenant: (tenant: string) => void;
  updateDraft: (patch: Partial<CompanySetupState['draft']>) => void;
  act: (action: CompanyAction) => void;
  refresh: () => void;
  dismissReview: () => void;
}) {
  const { setup, review, busy } = state;
  const action = (
    kind: CompanyAction,
    label: ConciergeMessageKey,
    variant: 'primary' | 'secondary' = 'secondary'
  ) => (
    <button
      type="button"
      className={`kb-btn kb-btn--${variant} action-button`}
      disabled={!companyActionAllowed(state, kind)}
      onClick={() => act(kind)}
    >
      {t(label)}
    </button>
  );
  const currentStageIndex = setup ? STAGES.indexOf(setup.stage) : -1;

  return (
    <main className="kb-page settings-page kb-settings" data-width="default">
      <PageHeader title={t('company_setup.title')} subtitle={t('company_setup.description')} />

      <SettingsGroup id="company-setup-tenant" title={t('company_setup.company')}>
        <SettingRow
          label={t('company_setup.company')}
          description={t('company_setup.tenant_hint')}
          control_id="company-tenant-select"
        >
          <select
            id="company-tenant-select"
            className="kb-select"
            value={state.tenantSlug}
            onChange={(event) => changeTenant(event.target.value)}
            aria-label={t('company_setup.company')}
          >
            <option value="">{t('company_setup.choose_company')}</option>
            {state.tenants.map((tenant) => (
              <option key={tenant.slug} value={tenant.slug}>
                {tenant.name}
              </option>
            ))}
          </select>
        </SettingRow>
        <div className="settings-row-actions settings-row-actions--start">
          <button
            type="button"
            className="kb-btn kb-btn--secondary action-button"
            disabled={busy}
            onClick={refresh}
          >
            {t('company_setup.refresh')}
          </button>
          <a className="kb-btn kb-btn--ghost" href="/setup/first-run">
            {t('company_setup.first_run')}
          </a>
          {state.notice === 'expired' || state.notice === 'forbidden' ? (
            <a className="kb-btn kb-btn--primary" href="/login?next=%2Fsetup%2Fcompany">
              {t('management.sign_in')}
            </a>
          ) : null}
        </div>
      </SettingsGroup>

      {state.notice ? (
        <div className="notice error" role="alert">
          <Callout
            tone="danger"
            title={t(('company_setup.' + state.notice) as ConciergeMessageKey)}
          />
        </div>
      ) : null}
      {busy ? (
        <p className="kb-text kb-text--muted" role="status" aria-live="polite">
          {t('company_setup.busy')}
        </p>
      ) : null}

      {setup ? (
        <>
          <SettingsGroup
            id="company-setup-progress"
            title={t('company_setup.progress')}
            description={t('company_setup.stage_count', {
              current: currentStageIndex + 1,
              total: STAGES.length,
            })}
          >
            <div className="settings-row-block">
              <ol className="company-stepper">
                {STAGES.map((stage, idx) => {
                  const isCurrent = stage === setup.stage;
                  const isDone = idx < currentStageIndex;
                  const stateAttr = isDone ? 'done' : isCurrent ? 'current' : 'upcoming';
                  return (
                    <li
                      key={stage}
                      className="company-stepper__item"
                      data-state={stateAttr}
                      aria-current={isCurrent ? 'step' : undefined}
                    >
                      <span className="company-stepper__num">{idx + 1}</span>
                      <span className="company-stepper__label">
                        {t(('company_setup.stage_' + stage) as ConciergeMessageKey)}
                        {isCurrent ? ' · ' + t('company_setup.current') : ''}
                      </span>
                      <StatusPill
                        status={isDone ? 'completed' : isCurrent ? 'active' : 'planned'}
                        label={
                          isDone
                            ? t('company_setup.step_done')
                            : isCurrent
                              ? t('company_setup.current')
                              : t('company_setup.step_pending')
                        }
                      />
                    </li>
                  );
                })}
              </ol>
            </div>
            <SettingRow
              label={t('company_setup.company_name')}
              description={t('company_setup.name_locked')}
              control_id="company-setup-name"
            >
              <input
                id="company-setup-name"
                className="kb-input"
                value={setup.companyName}
                readOnly
              />
            </SettingRow>
            {setup.organizationId ? (
              <SettingRow label="Organization ID">
                <code className="kb-text kb-text--caption">{setup.organizationId}</code>
              </SettingRow>
            ) : null}
          </SettingsGroup>

          {setup.stage === 'unregistered' ? (
            <SettingsGroup
              id="company-setup-registration"
              title={t('company_setup.registration')}
              description={t('company_setup.registration_hint')}
            >
              <SettingRow label={t('company_setup.vertical')} control_id="company-vertical-select">
                <select
                  id="company-vertical-select"
                  className="kb-select"
                  value={state.draft.vertical}
                  disabled={busy || state.needsRefresh}
                  onChange={(event) => updateDraft({ vertical: event.target.value })}
                >
                  <option value="">{t('company_setup.choose_vertical')}</option>
                  {setup.verticals.map((vertical) => (
                    <option key={vertical} value={vertical}>
                      {vertical}
                    </option>
                  ))}
                </select>
              </SettingRow>
              <SettingRow label={t('company_setup.first_work')} control_id="company-first-work">
                <textarea
                  id="company-first-work"
                  className="kb-textarea"
                  value={state.draft.firstWork}
                  rows={4}
                  maxLength={4000}
                  disabled={busy || state.needsRefresh}
                  onChange={(event) => updateDraft({ firstWork: event.target.value })}
                />
              </SettingRow>
              <div className="settings-row-actions">
                {action('preview_company', 'company_setup.preview_company', 'primary')}
              </div>
            </SettingsGroup>
          ) : (
            <SettingsGroup id="company-setup-first-work" title={t('company_setup.first_work')}>
              <div className="settings-row-block">
                <p className="kb-text kb-text--body">{setup.firstWork}</p>
              </div>
            </SettingsGroup>
          )}

          {setup.probeSummary.length ? (
            <SettingsGroup id="company-setup-probe" title={t('company_setup.probe_results')}>
              <div className="settings-row-block">
                <ul className="settings-plain-list">
                  {setup.probeSummary.map((line, index) => (
                    <li key={index} className="kb-text kb-text--body">
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            </SettingsGroup>
          ) : null}

          {setup.blockers.length ? (
            <SettingsGroup id="company-setup-blockers" title={t('company_setup.blockers')}>
              <div className="settings-row-block">
                <Callout tone="warning" title={t('company_setup.blockers')}>
                  <ul className="settings-plain-list">
                    {setup.blockers.map((line, index) => (
                      <li key={index}>{line}</li>
                    ))}
                  </ul>
                </Callout>
              </div>
            </SettingsGroup>
          ) : null}

          {setup.stage === 'registered' ? (
            <SettingsGroup
              id="company-setup-activation"
              title={t('company_setup.activation')}
              description={t('company_setup.probe_hint')}
            >
              <div className="settings-row-actions settings-row-actions--start">
                {action('probe', 'company_setup.probe')}
                {action('request_activation', 'company_setup.request_activation', 'primary')}
              </div>
            </SettingsGroup>
          ) : null}

          {setup.stage === 'awaiting_approval' ? (
            <SettingsGroup
              id="company-setup-approval"
              title={t('company_setup.approval')}
              description={t('company_setup.approval_hint')}
            >
              {setup.activationApproval ? (
                <SettingRow label="Approval ID">
                  <code>{setup.activationApproval.id}</code>
                </SettingRow>
              ) : null}
              <div className="settings-row-actions settings-row-actions--start">
                <a
                  className="kb-btn kb-btn--secondary action-button"
                  href={companyApprovalHref(setup)}
                >
                  {t('company_setup.open_approval')}
                </a>
                {action('apply_activation', 'company_setup.apply_activation', 'primary')}
              </div>
              <div className="settings-row-block">
                <p className="kb-text kb-text--muted">{t('company_setup.apply_hint')}</p>
              </div>
            </SettingsGroup>
          ) : null}

          {setup.stage === 'active' ? (
            <SettingsGroup
              id="company-setup-prepare"
              title={t('company_setup.prepare_title')}
              description={t('company_setup.prepare_hint')}
            >
              {setup.firstWorkRequiresProject ? (
                <ProjectPlanFields
                  value={state.draft.projectPlan ?? blankProjectPlan}
                  disabled={busy || Boolean(review)}
                  t={t}
                  onChange={(projectPlan) => updateDraft({ projectPlan })}
                />
              ) : null}
              <div className="settings-row-actions settings-row-actions--start">
                {action('preview_first_work', 'company_setup.preview_first_work', 'primary')}
              </div>
            </SettingsGroup>
          ) : null}

          {review ? (
            <section aria-label={t('company_setup.review')} aria-live="polite">
              <SettingsGroup
                id="company-setup-review"
                title={t('company_setup.review')}
                description={t('company_setup.review_hint')}
              >
                <div className="settings-row-block">
                  <h3>{review.title}</h3>
                  <ul className="settings-plain-list">
                    {review.summary.map((line, index) => (
                      <li key={index}>{line}</li>
                    ))}
                  </ul>
                </div>
                <div className="settings-row-actions settings-row-actions--start">
                  {action(
                    review.action,
                    review.action === 'register_company'
                      ? 'company_setup.register_company'
                      : 'company_setup.apply_first_work',
                    'primary'
                  )}
                  <button
                    type="button"
                    className="kb-btn kb-btn--ghost action-button"
                    disabled={busy}
                    onClick={dismissReview}
                  >
                    {t('company_setup.cancel_review')}
                  </button>
                </div>
              </SettingsGroup>
            </section>
          ) : null}

          {setup.stage === 'first_work_prepared' ? (
            <div className="notice" role="status">
              <Callout tone="success" title={t('company_setup.prepared')} />
            </div>
          ) : null}

          <div className="settings-row-block">
            <p className="kb-text kb-text--muted">{t('company_setup.no_execution')}</p>
            <div className="settings-inline-actions settings-row-actions--start">
              <a
                className="kb-btn kb-btn--secondary"
                href={
                  '/management?' +
                  new URLSearchParams({
                    tenant: setup.tenantSlug,
                    ...(setup.stage !== 'unregistered' && setup.organizationId
                      ? { organization_id: setup.organizationId }
                      : {}),
                  })
                }
              >
                {t('company_setup.management')}
              </a>
            </div>
          </div>
        </>
      ) : null}
    </main>
  );
}
