'use client';

import { frontDeskFetch as fetch } from '../../../lib/front-desk-fetch';

import * as React from 'react';
import { Button, Segmented, Select, SettingRow, SettingsGroup, TextField } from '@agent/shared-ui';
import {
  DEFAULT_CHARTER_DRAFT,
  applyProposalToDraft,
  charterErrorKind,
  checkDraft,
  draftFromCharter,
  draftFromProposal,
  draftToForm,
  isManuallyStopped,
  parseCharterDecisionOptions,
  parseCharterOverview,
  proposalDraftField,
  setDelegatedDecision,
  usagePercent,
  type CharterDecisionOption,
  type CharterFormDraft,
  type CharterTenantView,
} from '../../../lib/charter-view';
import { useConciergeI18n } from '../../../lib/use-concierge-i18n';
import { FormScope, asText, type SettingsTranslate } from './form-scope';

type Message = { text: string; error?: boolean } | null;

/**
 * 設定 › 組織とメンバー › 責任者憲章. What the AI may do without asking, who
 * answers for it, and the off switch. Owns its own load/save; the server is the
 * only authority (owner-only creation, digest-bound statement, responsible-only stop).
 */
export function CharterPane({ t }: { t: SettingsTranslate }) {
  const { locale } = useConciergeI18n();
  const [tenants, setTenants] = React.useState<CharterTenantView[]>([]);
  const [decisionOptions, setDecisionOptions] = React.useState<CharterDecisionOption[]>([]);
  const [draft, updateDraft] = React.useState<CharterFormDraft>(DEFAULT_CHARTER_DRAFT);
  const [preview, setPreview] = React.useState<{ statement: string; sha: string } | null>(null);
  // Signing a pending draft as proposed: its own statement, separate from the form preview.
  const [draftPreview, setDraftPreview] = React.useState<{ statement: string; sha: string } | null>(
    null
  );
  const [draftAgreed, setDraftAgreed] = React.useState(false);
  const [agreed, setAgreed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message>(null);
  const draftRevision = React.useRef(0);
  const setDraft = React.useCallback((next: React.SetStateAction<CharterFormDraft>) => {
    draftRevision.current += 1;
    updateDraft(next);
    setPreview(null);
    setAgreed(false);
  }, []);

  // The server narrows this list to the company selected in the rail, so it
  // holds that one company (or none in the personal / system views).
  const current = tenants[0] ?? null;
  const tenant = current?.tenant_slug ?? '';

  const load = React.useCallback(async () => {
    try {
      const response = await fetch(`/api/charters?locale=${locale}`, { cache: 'no-store' });
      const body: unknown = await response.json().catch(() => null);
      const parsed = parseCharterOverview(body);
      if (!response.ok || !parsed) return;
      setTenants(parsed);
      setDecisionOptions(parseCharterDecisionOptions(body));
    } catch {
      // The pane stays empty; the server is the authority either way.
    }
  }, [locale]);

  React.useEffect(() => {
    void load();
  }, [load]);

  // Switching organization (or reloading) restarts the form from that tenant's charter.
  React.useEffect(() => {
    setDraft(current?.charter ? draftFromCharter(current.charter) : DEFAULT_CHARTER_DRAFT);
    setPreview(null);
    setAgreed(false);
  }, [tenant, current?.charter?.charter_id, setDraft]);

  const fail = (code: string) => {
    const kind = charterErrorKind(code);
    const text =
      kind === 'owner'
        ? t('setup.charter_err_owner')
        : kind === 'approver'
          ? t('setup.charter_err_approver')
          : kind === 'member'
            ? t('setup.charter_err_member')
            : kind === 'changed'
              ? t('setup.charter_err_changed')
              : kind === 'responsible'
                ? t('setup.charter_err_responsible')
                : t('setup.charter_err_generic', { detail: code });
    setMessage({ text, error: true });
  };

  const post = async (url: string, body: unknown): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok || !data || data.ok !== true) {
        fail(typeof data?.error === 'string' ? data.error : 'error');
        return null;
      }
      return data;
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const check = checkDraft(draft);

  const review = async () => {
    if (!check.ok || !current) return;
    setAgreed(false);
    setPreview(null);
    const revision = draftRevision.current;
    const data = await post('/api/charters', {
      action: 'preview',
      form: draftToForm(current.tenant_slug, draft),
    });
    if (
      revision === draftRevision.current &&
      data &&
      typeof data.statement === 'string' &&
      typeof data.statement_sha256 === 'string'
    ) {
      setPreview({ statement: data.statement, sha: data.statement_sha256 });
    }
  };

  const accept = async () => {
    if (!check.ok || !current || !preview || !agreed) return;
    const data = await post('/api/charters', {
      action: 'accept',
      form: draftToForm(current.tenant_slug, draft),
      statement_sha256: preview.sha,
    });
    if (data) {
      setMessage({ text: t('setup.charter_saved') });
      setPreview(null);
      setAgreed(false);
      await load();
    }
  };

  const propose = async () => {
    if (!check.ok || !current) return;
    const data = await post('/api/charters', {
      action: 'propose',
      form: draftToForm(current.tenant_slug, draft),
    });
    if (data) {
      setMessage({ text: t('setup.charter_proposed') });
      await load();
    }
  };

  const dismissDraft = async () => {
    if (!current) return;
    const data = await post('/api/charters', {
      action: 'dismiss_proposal',
      tenant_slug: current.tenant_slug,
    });
    if (data) {
      setMessage({ text: t('setup.charter_draft_dismissed') });
      await load();
    }
  };

  const previewDraftAsProposed = async () => {
    if (!current) return;
    const data = await post('/api/charters', {
      action: 'preview_proposal',
      tenant_slug: current.tenant_slug,
    });
    if (data && typeof data.statement === 'string' && typeof data.statement_sha256 === 'string') {
      setDraftPreview({ statement: data.statement, sha: data.statement_sha256 });
      setDraftAgreed(false);
    }
  };

  const signDraftAsProposed = async () => {
    if (!current || !draftPreview || !draftAgreed) return;
    const data = await post('/api/charters', {
      action: 'accept_proposal',
      tenant_slug: current.tenant_slug,
      statement_sha256: draftPreview.sha,
    });
    if (data) {
      setDraftPreview(null);
      setDraftAgreed(false);
      setMessage({ text: t('setup.charter_draft_signed') });
      await load();
    }
  };

  const act = async (action: 'stop' | 'clear' | 'retire') => {
    if (!current) return;
    const data = await post('/api/charters/tripwire', { tenant_slug: current.tenant_slug, action });
    if (data) {
      setMessage({ text: t('setup.charter_done') });
      await load();
    }
  };

  if (tenants.length === 0) return null;
  const stopped = current ? isManuallyStopped(current) : false;
  const currency = current?.charter?.money.currency ?? 'JPY';
  // Client component: `@agent/core/format` pulls node-only modules into the bundle, so use Intl with an explicit locale.
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  });
  const yen = (value: number) => money.format(value);
  const onOff = (value: boolean) => (value ? 'on' : 'off');
  const yesNo = [
    { value: 'off', label: t('setup.charter_off_option') },
    { value: 'on', label: t('setup.charter_on_option') },
  ];
  const field = (key: keyof CharterFormDraft, label: string, id: string) => (
    <SettingRow label={label}>
      <TextField
        id={id}
        name={`charter.${key}`}
        label={label}
        hide_label
        value={String(draft[key])}
      />
    </SettingRow>
  );

  return (
    <FormScope
      fields={{
        'charter.per_action': (v) => setDraft((d) => ({ ...d, per_action: asText(v) })),
        'charter.per_day': (v) => setDraft((d) => ({ ...d, per_day: asText(v) })),
        'charter.per_month': (v) => setDraft((d) => ({ ...d, per_month: asText(v) })),
        'charter.max_loss_per_incident': (v) =>
          setDraft((d) => ({ ...d, max_loss_per_incident: asText(v) })),
        'charter.deputies': (v) => setDraft((d) => ({ ...d, deputies: asText(v) })),
        'charter.expires_in_days': (v) => setDraft((d) => ({ ...d, expires_in_days: asText(v) })),
        ...Object.fromEntries(
          [
            'recipient_purposes',
            'recipient_classes',
            'recipient_categories',
            'max_attachments',
            'approved_processors',
            'processing_purposes',
            'processing_categories',
            'reputational_class_max',
          ].map((key) => [
            `charter.${key}`,
            (v: unknown) => setDraft((d) => ({ ...d, [key]: asText(v) })),
          ])
        ),
        'charter.allow_named_spend': (v) =>
          setDraft((d) => ({ ...d, allow_named_spend: asText(v) === 'on' })),
        'charter.allow_customer_outbound': (v) =>
          setDraft((d) => ({ ...d, allow_customer_outbound: asText(v) === 'on' })),
        'charter.supersedes_decision_rights': (v) =>
          setDraft((d) => ({ ...d, supersedes_decision_rights: asText(v) === 'on' })),
        'charter.agree': (v) => setAgreed(asText(v) === 'on'),
        ...Object.fromEntries(
          decisionOptions.map((option) => [
            `charter.decision.${option.decision_type}`,
            (v: unknown) =>
              setDraft((d) => setDelegatedDecision(d, option.decision_type, asText(v) === 'on')),
          ])
        ),
      }}
    >
      <SettingsGroup
        id="settings-charter"
        title={t('setup.charter_title')}
        description={t('setup.charter_description')}
      >
        {current?.charter ? (
          <div className="charter-current settings-row-block">
            <p>{t('setup.charter_responsible', { name: current.charter.responsible })}</p>
            <p>{t('setup.charter_expires', { date: current.charter.expires_at.slice(0, 10) })}</p>
            <p className="charter-report" style={{ whiteSpace: 'pre-wrap' }}>
              {current.charter.report_text}
            </p>
            {current.charter.report.money ? (
              <>
                {(
                  [
                    [
                      'setup.charter_usage_day',
                      current.charter.report.money.spent_today,
                      current.charter.money.per_day,
                    ],
                    [
                      'setup.charter_usage_month',
                      current.charter.report.money.spent_this_month,
                      current.charter.money.per_month,
                    ],
                  ] as const
                ).map(([key, spent, limit]) => (
                  <p key={key}>
                    <span>{t(key, { spent: yen(spent), limit: yen(limit) })}</span>{' '}
                    <progress max={100} value={usagePercent(spent, limit)} />
                  </p>
                ))}
              </>
            ) : null}
            {(current.charter.report.amendment_proposals ?? []).length > 0 ? (
              <div className="charter-proposals">
                <h4>{t('setup.charter_proposals_title')}</h4>
                {(current.charter.report.amendment_proposals ?? []).map((proposal) => (
                  <div key={proposal.field} className="settings-row-block">
                    <p>
                      {t('setup.charter_proposal_line', {
                        count: String(proposal.count),
                        field: proposal.field,
                        current: String(proposal.current ?? '—'),
                        requested: String(proposal.requested ?? '—'),
                      })}
                    </p>
                    {current.can_create && proposalDraftField(proposal) ? (
                      <Button
                        label={t('setup.charter_proposal_apply')}
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          setDraft((d) => applyProposalToDraft(d, proposal));
                          setPreview(null);
                          setAgreed(false);
                        }}
                      />
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {stopped ? <p role="alert">{t('setup.charter_stopped')}</p> : null}
            {current.can_stop ? (
              <div className="settings-row-actions">
                {stopped ? (
                  <Button
                    label={t('setup.charter_resume')}
                    variant="primary"
                    disabled={busy}
                    onClick={() => void act('clear')}
                  />
                ) : (
                  <Button
                    label={t('setup.charter_stop')}
                    variant="danger"
                    disabled={busy}
                    onClick={() => void act('stop')}
                  />
                )}
                <Button
                  label={t('setup.charter_retire')}
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void act('retire')}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <p>{t('setup.charter_none')}</p>
        )}

        {current && !current.can_create && !current.can_propose && !current.can_sign_draft ? (
          <p>{t('setup.charter_owner_only')}</p>
        ) : null}

        {current?.draft ? (
          <div className="charter-draft settings-row-block">
            <h4>{t('setup.charter_draft_title')}</h4>
            <p>
              {t('setup.charter_draft_by', {
                name: current.draft.proposed_by_name,
                date: current.draft.proposed_at.slice(0, 10),
              })}
            </p>
            {current.draft.note ? <p>{current.draft.note}</p> : null}
            {current.can_sign_draft ? (
              <>
                <div className="settings-row-actions">
                  <Button
                    label={t('setup.charter_draft_review')}
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void previewDraftAsProposed()}
                  />
                  {!current.can_create ? (
                    <Button
                      label={t('setup.charter_draft_dismiss')}
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void dismissDraft()}
                    />
                  ) : null}
                </div>
                {draftPreview ? (
                  <div className="charter-statement">
                    <pre>{draftPreview.statement}</pre>
                    <label>
                      <input
                        type="checkbox"
                        checked={draftAgreed}
                        onChange={(event) => setDraftAgreed(event.target.checked)}
                      />{' '}
                      {t('setup.charter_agree')}
                    </label>
                    <div className="settings-row-actions">
                      <Button
                        label={t('setup.charter_draft_sign')}
                        disabled={busy || !draftAgreed}
                        onClick={() => void signDraftAsProposed()}
                      />
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}
            {current.can_create ? (
              <div className="settings-row-actions">
                <Button
                  label={t('setup.charter_draft_load')}
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    if (!current.draft) return;
                    setDraft(draftFromProposal(current.draft));
                    setPreview(null);
                    setAgreed(false);
                  }}
                />
                <Button
                  label={t('setup.charter_draft_dismiss')}
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void dismissDraft()}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {!current?.draft && current?.draft_issue ? (
          <div className="charter-draft settings-row-block">
            <h4>{t('setup.charter_draft_title')}</h4>
            {/* The store check refused this draft: say why; it can only be set aside. */}
            <p role="alert" style={{ whiteSpace: 'pre-wrap' }}>
              {current.draft_issue}
            </p>
            {current.can_sign_draft || current.can_create ? (
              <div className="settings-row-actions">
                <Button
                  label={t('setup.charter_draft_dismiss')}
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void dismissDraft()}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {current?.can_create || current?.can_propose ? (
          <>
            <h4>{t('setup.charter_form_title')}</h4>
            {field('per_action', t('setup.charter_per_action'), 'charter-per-action')}
            {field('per_day', t('setup.charter_per_day'), 'charter-per-day')}
            {field('per_month', t('setup.charter_per_month'), 'charter-per-month')}
            {field('max_loss_per_incident', t('setup.charter_max_loss'), 'charter-max-loss')}
            {field('deputies', t('setup.charter_deputies'), 'charter-deputies')}
            <SettingRow label={t('setup.charter_expires_days')}>
              <Segmented
                id="charter-expires-days"
                name="charter.expires_in_days"
                label={t('setup.charter_expires_days')}
                hide_label
                value={String(draft.expires_in_days)}
                options={[
                  ...(!['7', '30', '90', '180', '365'].includes(String(draft.expires_in_days)) &&
                  String(draft.expires_in_days)
                    ? [
                        {
                          value: String(draft.expires_in_days),
                          label: String(draft.expires_in_days),
                        },
                      ]
                    : []),
                  { value: '7', label: '7' },
                  { value: '30', label: '30' },
                  { value: '90', label: '90' },
                  { value: '180', label: '180' },
                  { value: '365', label: '365' },
                ]}
              />
            </SettingRow>
            <p>{t('setup.charter_information_scope_help')}</p>
            {field(
              'recipient_purposes',
              t('setup.charter_recipient_purposes'),
              'charter-recipient-purposes'
            )}
            {field(
              'recipient_classes',
              t('setup.charter_recipient_classes'),
              'charter-recipient-classes'
            )}
            {field(
              'recipient_categories',
              t('setup.charter_recipient_categories'),
              'charter-recipient-categories'
            )}
            {field(
              'max_attachments',
              t('setup.charter_max_attachments'),
              'charter-max-attachments'
            )}
            {field(
              'approved_processors',
              t('setup.charter_approved_processors'),
              'charter-approved-processors'
            )}
            {field(
              'processing_purposes',
              t('setup.charter_processing_purposes'),
              'charter-processing-purposes'
            )}
            {field(
              'processing_categories',
              t('setup.charter_processing_categories'),
              'charter-processing-categories'
            )}
            <SettingRow label={t('setup.charter_reputational_class_max')}>
              <Select
                id="charter-reputational-class-max"
                name="charter.reputational_class_max"
                label={t('setup.charter_reputational_class_max')}
                hide_label
                value={draft.reputational_class_max}
                options={['A', 'B', 'C', 'D'].map((value) => ({ value, label: value }))}
              />
            </SettingRow>
            <SettingRow label={t('setup.charter_named_spend')}>
              <Select
                id="charter-named-spend"
                name="charter.allow_named_spend"
                label={t('setup.charter_named_spend')}
                hide_label
                value={onOff(draft.allow_named_spend)}
                options={yesNo}
              />
            </SettingRow>
            <SettingRow label={t('setup.charter_outbound')}>
              <Select
                id="charter-outbound"
                name="charter.allow_customer_outbound"
                label={t('setup.charter_outbound')}
                hide_label
                value={onOff(draft.allow_customer_outbound)}
                options={yesNo}
              />
            </SettingRow>
            {decisionOptions.length > 0 ? (
              <>
                <h4>{t('setup.charter_decisions_title')}</h4>
                <p>{t('setup.charter_decisions_help')}</p>
                {decisionOptions.map((option) => (
                  <SettingRow key={option.decision_type} label={option.label}>
                    <Select
                      id={`charter-decision-${option.decision_type}`}
                      name={`charter.decision.${option.decision_type}`}
                      label={option.label}
                      hide_label
                      value={onOff(draft.delegated_decisions.includes(option.decision_type))}
                      options={yesNo}
                    />
                  </SettingRow>
                ))}
              </>
            ) : null}
            <SettingRow label={t('setup.charter_supersedes')}>
              <Select
                id="charter-supersedes"
                name="charter.supersedes_decision_rights"
                label={t('setup.charter_supersedes')}
                hide_label
                value={onOff(draft.supersedes_decision_rights)}
                options={yesNo}
              />
            </SettingRow>
            <div className="settings-row-actions">
              {current.can_create ? (
                <Button
                  label={t('setup.charter_review')}
                  variant="secondary"
                  disabled={busy || !check.ok}
                  onClick={() => void review()}
                />
              ) : (
                <Button
                  label={t('setup.charter_propose')}
                  variant="primary"
                  disabled={busy || !check.ok}
                  onClick={() => void propose()}
                />
              )}
            </div>
            {!check.ok ? (
              <p role="status">
                {check.reason === 'processor'
                  ? t('setup.charter_processors_invalid')
                  : t('setup.charter_err_generic', { detail: check.reason })}
              </p>
            ) : null}
            {preview ? (
              <div className="charter-statement settings-row-block">
                <h4>{t('setup.charter_statement_title')}</h4>
                <p style={{ whiteSpace: 'pre-wrap' }}>{preview.statement}</p>
                <SettingRow label={t('setup.charter_agree')}>
                  <Select
                    id="charter-agree"
                    name="charter.agree"
                    label={t('setup.charter_agree')}
                    hide_label
                    value={onOff(agreed)}
                    options={yesNo}
                  />
                </SettingRow>
                <div className="settings-row-actions">
                  <Button
                    label={t('setup.charter_accept')}
                    variant="primary"
                    disabled={busy || !agreed}
                    onClick={() => void accept()}
                  />
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {message ? <p role={message.error ? 'alert' : 'status'}>{message.text}</p> : null}
      </SettingsGroup>
    </FormScope>
  );
}
