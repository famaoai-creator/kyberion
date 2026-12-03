import type { MemberRole } from '../organization/member-registry.js';
import {
  EXTERNAL_OPERATION_DELEGATION,
  describeInvalidExternalOperationGrants,
  parseExternalOperationGrants,
  type ExternalOperationGrant,
} from './external-operation-target.js';
/**
 * Charter service — what a surface needs to let an accountable human create,
 * read and stop a charter without knowing the registry's shape:
 *
 *   parseCharterForm        untrusted form → validated numbers
 *   renderAcceptanceStatement   the exact text the human agrees to (Japanese)
 *   acceptCharterFromForm   recomputes the statement server-side and refuses if
 *                           its digest differs from what the human saw
 *   viewCharter             public read model (limits, usage, standing stops)
 *
 * Authority stays in the core: only an owner of the tenant can accept a charter
 * that carries money (the owner's membership is the authority evidence);
 * validation, single-active-charter and retire-on-replace are the registry's.
 */

import type { ActorRef } from '../contracts/actor.js';
import { isValidMemberId } from '../organization/member-id-grammar.js';
import { isValidTenantSlug } from '../foundation/scope.js';
import { t } from '../localization/t.js';
import {
  INFORMATION_CATEGORIES,
  RECIPIENT_CLASSES,
  type Charter,
  type CharterEnvelope,
  type CharterScope,
  type CharterScopeKind,
  type ExternalEffectClass,
  type InformationCategory,
  type RecipientClass,
  type ReputationalClass,
  charterScopeTenantSlug,
} from './accountability-charter.js';
import {
  delegableCharterDecisions,
  findCharterDecision,
  loadCharterDecisionVocabulary,
  type CharterDecisionVocabulary,
} from './charter-decision-vocabulary.js';
import {
  acceptCharter,
  readCharterLedger,
  type CharterPathOptions,
} from './accountability-charter-registry.js';
import {
  buildAccountabilityReport,
  renderAccountabilityReportText,
  type AccountabilityReport,
} from './accountability-report.js';
import { sha256Hex } from '../foundation/hash.js';
import { withExecutionContext } from '../authority.js';
import { activateProvisionedAgentIdentity } from '../agent/agent-identity.js';
import { inspectInstalledPersonalRuntime } from '../organization/personal-runtime-identity.js';

/** The accountable human's own kill switch: always declared, raised from the surface. */
export const MANUAL_STOP_TRIPWIRE = 'manual-stop';

const CURRENCY = 'JPY';
const MAX_AMOUNT = 1_000_000_000_000;
const MAX_DAYS = 365;
const MAX_DEPUTIES = 5;
const LIST_SEPARATOR: Record<'ja' | 'en', string> = { ja: '、', en: ', ' };

export interface CharterForm {
  scope_kind?: CharterScopeKind;
  external_operations?: ExternalOperationGrant[];
  tenant_slug: string;
  per_action: number;
  per_day: number;
  per_month: number;
  max_loss_per_incident: number;
  /** Let operational spend run unattended (names it in `irreversible_named_actions`). */
  allow_named_spend: boolean;
  /** Let messages to customers go out unattended (names `customer_outbound`, allows `send_message_external`). */
  allow_customer_outbound: boolean;
  /** External inference processors and processing scope explicitly delegated by the owner. */
  approved_processors: string[];
  processing_purposes: string[];
  processing_categories: Array<
    'routine_business' | 'personal_data' | 'sensitive_business' | 'unknown'
  >;
  /**
   * External-recipient scope explicitly delegated by the owner. The three
   * lists are all-or-nothing: a purpose without a recipient class (or vice
   * versa) cannot be checked, so it is rejected rather than guessed.
   */
  recipient_purposes: string[];
  recipient_classes: RecipientClass[];
  recipient_categories: InformationCategory[];
  max_attachments: number;
  /** Vocabulary decision types delegated by name (charter-decision-vocabulary.json). */
  delegated_decisions: string[];
  supersedes_decision_rights: boolean;
  deputies: string[]; // user:<member_id>
  expires_in_days: number;
  reputational_class_max: ReputationalClass;
}

export type ParsedForm = { ok: true; form: CharterForm } | { ok: false; error: string };

function amount(value: unknown, label: string): number | string {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return `${label} must be a whole number`;
  }
  if (value < 0 || value > MAX_AMOUNT) return `${label} is out of range`;
  return value;
}

export function parseCharterForm(
  raw: unknown,
  vocabulary: CharterDecisionVocabulary = loadCharterDecisionVocabulary()
): ParsedForm {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'form must be an object' };
  }
  const r = raw as Record<string, unknown>;
  const tenant = typeof r.tenant_slug === 'string' ? r.tenant_slug.trim() : '';
  const scopeKind = r.scope_kind ?? 'organization';
  if (scopeKind !== 'person' && scopeKind !== 'organization')
    return { ok: false, error: 'scope_kind is invalid' };
  if (scopeKind === 'person' ? tenant !== '' : !isValidTenantSlug(tenant))
    return { ok: false, error: 'tenant_slug is invalid' };
  const externalOperations = parseExternalOperationGrants(r.external_operations ?? []);
  if (!externalOperations)
    return {
      ok: false,
      error: `external_operations is invalid: ${describeInvalidExternalOperationGrants(r.external_operations ?? []).join('; ')}`,
    };
  const nums: Record<string, number> = {};
  for (const key of ['per_action', 'per_day', 'per_month', 'max_loss_per_incident']) {
    const v = amount(r[key], key);
    if (typeof v === 'string') return { ok: false, error: v };
    nums[key] = v;
  }
  if (nums.per_action > nums.per_day || nums.per_day > nums.per_month) {
    return { ok: false, error: 'limits must satisfy per_action <= per_day <= per_month' };
  }
  if (nums.max_loss_per_incident > nums.per_month) {
    return { ok: false, error: 'max_loss_per_incident cannot exceed per_month' };
  }
  const days = r.expires_in_days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return { ok: false, error: `expires_in_days must be a whole number of 1..${MAX_DAYS}` };
  }
  const deputiesRaw = r.deputies ?? [];
  if (!Array.isArray(deputiesRaw) || deputiesRaw.length > MAX_DEPUTIES) {
    return { ok: false, error: `deputies must be a list of at most ${MAX_DEPUTIES}` };
  }
  const deputies: string[] = [];
  for (const d of deputiesRaw) {
    const id = typeof d === 'string' ? d.trim() : '';
    if (!id.startsWith('user:') || !isValidMemberId(id.slice(5))) {
      return { ok: false, error: `deputy '${String(d)}' must look like user:<member_id>` };
    }
    if (!deputies.includes(id)) deputies.push(id);
  }
  const rep = r.reputational_class_max ?? 'B';
  if (rep !== 'A' && rep !== 'B' && rep !== 'C' && rep !== 'D') {
    return { ok: false, error: 'reputational_class_max must be A, B, C or D' };
  }
  const decisionsRaw = r.delegated_decisions ?? [];
  const delegable = new Set(delegableCharterDecisions(vocabulary).map((e) => e.decision_type));
  if (!Array.isArray(decisionsRaw) || decisionsRaw.length > delegable.size) {
    return { ok: false, error: 'delegated_decisions must be a list of decision types' };
  }
  const delegatedDecisions: string[] = [];
  for (const d of decisionsRaw) {
    if (typeof d !== 'string' || !delegable.has(d)) {
      return {
        ok: false,
        error: `delegated decision '${String(d)}' is not delegable — delegable: ${[...delegable].sort().join(', ')}`,
      };
    }
    if (!delegatedDecisions.includes(d)) delegatedDecisions.push(d);
  }
  // Canonical order keeps the signed statement independent of click order.
  delegatedDecisions.sort();
  const parseStringList = (value: unknown, max: number): string[] | null => {
    if (
      !Array.isArray(value) ||
      value.length > max ||
      value.some((v) => typeof v !== 'string' || !/^[a-z0-9][a-z0-9:_-]{0,127}$/.test(v))
    )
      return null;
    return [...new Set(value as string[])].sort();
  };
  const approvedProcessors = parseStringList(r.approved_processors ?? [], 20);
  if (!approvedProcessors)
    return { ok: false, error: 'approved_processors must contain at most 20 valid provider ids' };
  const processingPurposes = parseStringList(r.processing_purposes ?? [], 20);
  if (!processingPurposes)
    return { ok: false, error: 'processing_purposes must contain at most 20 valid purpose ids' };
  const categoriesRaw = r.processing_categories ?? [];
  if (
    !Array.isArray(categoriesRaw) ||
    categoriesRaw.some(
      (v) =>
        !['routine_business', 'personal_data', 'sensitive_business', 'unknown'].includes(String(v))
    )
  )
    return { ok: false, error: 'processing_categories contains an invalid category' };
  const processingCategories = [
    ...new Set(categoriesRaw as CharterForm['processing_categories']),
  ].sort();
  if (
    approvedProcessors.length > 0 &&
    (processingPurposes.length === 0 || processingCategories.length === 0)
  )
    return {
      ok: false,
      error: 'processor delegation requires explicit processing_purposes and processing_categories',
    };
  if (
    approvedProcessors.length === 0 &&
    (processingPurposes.length > 0 || processingCategories.length > 0)
  )
    return { ok: false, error: 'processing scope requires at least one approved processor' };
  const recipientPurposes = parseStringList(r.recipient_purposes ?? [], 20);
  if (!recipientPurposes)
    return { ok: false, error: 'recipient_purposes must contain at most 20 valid purpose ids' };
  const classesRaw = r.recipient_classes ?? [];
  if (
    !Array.isArray(classesRaw) ||
    classesRaw.some((v) => !RECIPIENT_CLASSES.includes(String(v) as RecipientClass))
  )
    return { ok: false, error: 'recipient_classes contains an invalid recipient class' };
  const recipientClasses = [
    ...new Set(classesRaw as RecipientClass[]),
  ].sort() as CharterForm['recipient_classes'];
  const recipientCategoriesRaw = r.recipient_categories ?? [];
  if (
    !Array.isArray(recipientCategoriesRaw) ||
    recipientCategoriesRaw.some(
      (v) => !INFORMATION_CATEGORIES.includes(String(v) as InformationCategory)
    )
  )
    return { ok: false, error: 'recipient_categories contains an invalid category' };
  const recipientCategories = [
    ...new Set(recipientCategoriesRaw as InformationCategory[]),
  ].sort() as CharterForm['recipient_categories'];
  const recipientScopeParts = [
    recipientPurposes.length,
    recipientClasses.length,
    recipientCategories.length,
  ];
  if (recipientScopeParts.some((n) => n > 0) && recipientScopeParts.some((n) => n === 0)) {
    return {
      ok: false,
      error: 'recipient scope requires purposes, classes and categories together',
    };
  }
  const maxAttachments = r.max_attachments ?? 0;
  if (
    typeof maxAttachments !== 'number' ||
    !Number.isInteger(maxAttachments) ||
    maxAttachments < 0 ||
    maxAttachments > 20
  )
    return { ok: false, error: 'max_attachments must be a whole number of 0..20' };
  if (maxAttachments > 0 && recipientScopeParts.every((n) => n === 0)) {
    return { ok: false, error: 'max_attachments requires a delegated recipient scope' };
  }
  return {
    ok: true,
    form: {
      tenant_slug: tenant,
      scope_kind: scopeKind,
      external_operations: externalOperations,
      per_action: nums.per_action,
      per_day: nums.per_day,
      per_month: nums.per_month,
      max_loss_per_incident: nums.max_loss_per_incident,
      allow_named_spend: r.allow_named_spend === true,
      allow_customer_outbound: r.allow_customer_outbound === true,
      approved_processors: approvedProcessors,
      processing_purposes: processingPurposes,
      processing_categories: processingCategories,
      recipient_purposes: recipientPurposes,
      recipient_classes: recipientClasses,
      recipient_categories: recipientCategories,
      max_attachments: maxAttachments,
      delegated_decisions: delegatedDecisions,
      supersedes_decision_rights: r.supersedes_decision_rights === true,
      deputies,
      expires_in_days: days,
      reputational_class_max: rep,
    },
  };
}

/** Human-readable scope line for one signed grant — the text the accountable
 * owner actually signs, so every grant shape names exactly what it opens. */
function describeGrantTarget(grant: ExternalOperationGrant): string {
  if ('repository' in grant) {
    const branch =
      'branch' in grant
        ? `; branch: ${grant.branch}`
        : 'branch_pattern' in grant
          ? `; branches matching pattern: ${grant.branch_pattern}`
          : '';
    return `${grant.repository}${branch}`;
  }
  const navLabel = (g: any) => g.origin ?? 'ANY origin (isolated navigation only)';
  const meetingLabel = (g: any) =>
    `platform: ${g.platform}; ${
      'series_id' in g ? `meeting series: ${g.series_id}` : `meeting: ${g.meeting_id}`
    }`;
  const calendarLabel = (g: any) =>
    `backend: ${g.backend ?? 'ANY'}${
      g.calendar_id ? `; calendar: ${g.calendar_id}` : ''
    }${'event_id' in g && g.event_id ? `; event: ${g.event_id}` : ''}`;
  const describers: Record<string, (g: any) => string> = {
    'browser:goto': navLabel,
    'browser:extension_execute': (g) => `${g.operation} on ${g.origin}`,
    'browser:open_tab': navLabel,
    'tenant:attest_provider': (g) => `${g.tenant_slug}/${g.provider}`,
    'service:lifecycle': (g) => `${g.operation} service ${g.service}`,
    'service:slack:preset:post_message': (g) =>
      g.channel ? `channel: ${g.channel}` : 'ANY channel',
    'meeting:join': meetingLabel,
    'meeting:listen': meetingLabel,
    'meeting:speak': meetingLabel,
    'meeting:chat': meetingLabel,
    'voice:playback': (g) =>
      `platform: ${g.platform ?? 'ANY'}${g.format ? `; format: ${g.format}` : ''}${
        g.content_hash ? `; artifact: ${g.content_hash}` : ''
      }`,
    'voice:speak': (g) => `platform: ${g.platform ?? 'ANY'}`,
    'network:fetch': (g) => `${g.method ?? 'ANY method'} ${g.origin ?? 'ANY https origin'}`,
    'network:exposure_check': (g) => g.origin ?? 'ANY https origin',
    'network:shell': (g) => (g.cmd ? `command: ${g.cmd}` : 'ANY command'),
    'network:a2a_send': (g) => `transport: ${g.method ?? 'ANY'}; peer: ${g.peer_id ?? 'ANY'}`,
    'calendar:create_event': calendarLabel,
    'calendar:update_event': calendarLabel,
    'calendar:delete_event': calendarLabel,
    'deployment:deploy_release': (g) =>
      `adapter: ${g.adapter ?? 'ANY'}; environment: ${g.environment ?? 'ANY'}${
        g.project_name ? `; project: ${g.project_name}` : ''
      }`,
  };
  const describer = describers[grant.operation_id];
  return describer
    ? describer(grant)
    : `backend: ${'backend' in grant && grant.backend ? grant.backend : 'ANY'}`;
}

function yen(n: number): string {
  return `${CURRENCY} ${n.toLocaleString('en-US')}`;
}

/**
 * The exact text the human agrees to. Deterministic for (form, accountable,
 * day): the server recomputes it at acceptance and compares digests, so what
 * was shown is what is signed.
 */
export function renderAcceptanceStatement(input: {
  form: CharterForm;
  accountableId: string;
  displayName: string;
  now: Date;
  vocabulary?: CharterDecisionVocabulary;
  /** Extra signed clauses appended after both language blocks (e.g. identity activation). */
  extraClauses?: string[];
}): string {
  const { form, accountableId, displayName, now } = input;
  const vocabulary = input.vocabulary ?? loadCharterDecisionVocabulary();
  const decisionLabels = (locale: 'ja' | 'en'): string =>
    form.delegated_decisions
      .map((type) => {
        const label = findCharterDecision(type, vocabulary)?.label[locale];
        return label ? `${label}(${type})` : type;
      })
      .join(LIST_SEPARATOR[locale]);
  const expires = new Date(now.getTime() + form.expires_in_days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const recipientPurposes = new Set(form.recipient_purposes);
  const recipientClasses = new Set(form.recipient_classes);
  const recipientCategories = new Set(form.recipient_categories);
  if (form.allow_customer_outbound) {
    recipientPurposes.add('customer_service');
    recipientClasses.add('bound_customer');
    recipientCategories.add('routine_business');
  }
  const recipientLine =
    recipientPurposes.size > 0
      ? `Delegated external recipients: purposes ${[...recipientPurposes].sort().join(', ')}; ` +
        `recipients ${[...recipientClasses].sort().join(', ')}; ` +
        `categories ${[...recipientCategories].sort().join(', ')}; ` +
        `attachments up to ${form.max_attachments}. New recipients, other categories and larger attachments require human approval.`
      : 'External recipient automation is disabled (no recipient scope delegated).';
  const block = (locale: 'ja' | 'en'): string => {
    const say = (key: string, params?: Record<string, string>) =>
      t(`decision:charter_statement_${key}` as Parameters<typeof t>[0], params, locale);
    return [
      say('intro', {
        name: displayName,
        id: accountableId,
        tenant: form.scope_kind === 'person' ? 'personal profile' : form.tenant_slug,
      }),
      say('limits', {
        per_action: yen(form.per_action),
        per_day: yen(form.per_day),
        per_month: yen(form.per_month),
      }),
      say('loss', { loss: yen(form.max_loss_per_incident) }),
      say(form.allow_named_spend ? 'spend_on' : 'spend_off'),
      say(form.allow_customer_outbound ? 'outbound_on' : 'outbound_off'),
      form.allow_customer_outbound
        ? 'Unattended delivery is limited to a routine greeting for a bound customer. Attachments, personal or sensitive data, and all other content require human approval.'
        : 'Customer outbound automation is disabled.',
      recipientLine,
      ...(form.external_operations ?? []).map(
        (grant) =>
          `External operation: ${grant.operation_id}; target: ${describeGrantTarget(grant)}; accountable owner: ${accountableId}; expires: ${expires}. Public execution context and public content only; protected or unknown source data requires individual approval. Browser URL queries, fragments, form submission and scripts are not delegated.`
      ),
      `Approved inference processors: ${form.approved_processors.length ? form.approved_processors.join(', ') : 'none'}. Purposes: ${form.processing_purposes.join(', ') || 'none'}. Categories: ${form.processing_categories.join(', ') || 'none'}. Training and retention remain governed by separate provider evidence.`,
      form.delegated_decisions.length > 0
        ? say('decisions_on', { decisions: decisionLabels(locale) })
        : say('decisions_off'),
      say(form.supersedes_decision_rights ? 'matrix_on' : 'matrix_off'),
      say('stop'),
      say('deputies', {
        deputies: form.deputies.length > 0 ? form.deputies.join(', ') : say('deputies_none'),
      }),
      say('expires', { date: expires }),
      say('authority'),
    ].join('\n');
  };
  // Both languages are part of the signed text: the digest binds exactly what was shown.
  const extra = (input.extraClauses ?? []).filter((clause) => clause.trim().length > 0);
  return [block('ja'), block('en'), ...extra].join('\n\n');
}

export function statementDigest(statement: string): string {
  return sha256Hex(statement);
}

/**
 * A delegated decision opens exactly what it needs: its own name, its external
 * effect class, and (when irreversible) its entry on the named list. Each
 * evaluation still checks the type's own name, so opening a shared effect
 * class for one type does not delegate another.
 */
export function envelopeFromForm(
  form: CharterForm,
  vocabulary: CharterDecisionVocabulary = loadCharterDecisionVocabulary()
): CharterEnvelope {
  const recipientPurposes = new Set(form.recipient_purposes);
  const recipientClasses = new Set(form.recipient_classes);
  const recipientCategories = new Set(form.recipient_categories);
  if (form.allow_customer_outbound) {
    recipientPurposes.add('customer_service');
    recipientClasses.add('bound_customer');
    recipientCategories.add('routine_business');
  }
  const externalEffects: CharterEnvelope['external_effects'] = {
    ...(form.per_action > 0 ? { payment: 'allow' as const } : {}),
    ...(form.allow_customer_outbound ? { send_message_external: 'allow' as const } : {}),
  };
  const namedIrreversible = [
    ...(form.external_operations ?? []).map((grant) => grant.operation_id),
    ...(form.allow_named_spend ? ['operational_spend'] : []),
    ...(form.allow_customer_outbound ? ['customer_outbound'] : []),
  ];
  const delegatedDecisions: NonNullable<CharterEnvelope['delegated_decisions']> = {};
  for (const type of form.delegated_decisions) {
    const entry = findCharterDecision(type, vocabulary);
    if (!entry?.requires_delegation) {
      throw new Error(`[charter] decision type '${type}' is not delegable`);
    }
    delegatedDecisions[type] = 'allow';
    if (entry.action_class !== 'internal_decision') {
      externalEffects[entry.action_class as ExternalEffectClass] = 'allow';
    }
    if (!entry.reversible) namedIrreversible.push(type);
  }
  return {
    ...(form.external_operations?.length ? { external_operations: form.external_operations } : {}),
    money: {
      currency: CURRENCY,
      per_action: form.per_action,
      per_day: form.per_day,
      per_month: form.per_month,
    },
    // A named external operation runs on public context only, as its signed line
    // says; without public read every named operation would be denied at use.
    data_tier: { read: form.external_operations?.length ? ['public'] : [], write: [] },
    external_effects: externalEffects,
    irreversible: namedIrreversible.length > 0 ? 'named_actions_only' : 'forbid',
    ...(namedIrreversible.length > 0 ? { irreversible_named_actions: namedIrreversible } : {}),
    ...(form.supersedes_decision_rights ? { supersedes_decision_rights: true } : {}),
    ...(form.delegated_decisions.length > 0 ? { delegated_decisions: delegatedDecisions } : {}),
    information_flow: {
      // Customer outbound is a convenience flag for the greeting path; explicit
      // recipient delegation opens only the purposes, classes and categories
      // the owner named (plus the greeting scope when that flag is on).
      purposes: [...recipientPurposes].sort(),
      recipient_classes: [...recipientClasses].sort(),
      categories: [...recipientCategories].sort(),
      max_attachments: form.max_attachments,
      // An empty list is an explicit denial for newly accepted charters.
      // Legacy charters without information_flow retain their prior behavior.
      processor_ids: form.approved_processors,
      processing_purposes: form.processing_purposes,
      processing_categories: form.processing_categories,
    },
  };
}

const REPUTATIONAL_CLASSES: readonly ReputationalClass[] = ['A', 'B', 'C', 'D'];

/**
 * The lowest reputational class the named operations and decisions need. A
 * lower class would deny each of them at use.
 */
export function requiredReputationalClass(
  input: {
    operation_ids: readonly string[];
    delegated_decisions: readonly string[];
    allow_customer_outbound: boolean;
  },
  vocabulary: CharterDecisionVocabulary = loadCharterDecisionVocabulary()
): ReputationalClass {
  const needed: ReputationalClass[] = [
    ...input.operation_ids.map(
      (id) => EXTERNAL_OPERATION_DELEGATION[id]?.reputational_class ?? ('B' as const)
    ),
    ...input.delegated_decisions.map(
      (type) => findCharterDecision(type, vocabulary)?.reputational_class ?? ('A' as const)
    ),
    ...(input.allow_customer_outbound ? (['B'] as const) : []),
  ];
  return needed.reduce<ReputationalClass>(
    (max, cls) =>
      REPUTATIONAL_CLASSES.indexOf(cls) > REPUTATIONAL_CLASSES.indexOf(max) ? cls : max,
    'A'
  );
}

export interface AcceptFromFormInput {
  form: CharterForm;
  /** The authenticated human (an owner of `form.tenant_slug`). */
  acceptedBy: ActorRef;
  displayName: string;
  holderRole: MemberRole | undefined;
  /** Digest of the statement the human was shown. */
  statementSha256: string;
  /** The tenant's active charter this one replaces, if any. */
  replaces?: string;
  now?: Date;
  idNonce?: string;
  /** Extra clauses that were part of the statement shown (bound by the same digest). */
  extraClauses?: string[];
  /**
   * Overrides the recorded authority evidence. Only relayed-charter.ts sets it,
   * to mark a charter agreed through the agent (`agent-relayed:`).
   */
  authorityEvidenceRef?: string;
}

export function acceptCharterFromForm(
  input: AcceptFromFormInput,
  options: CharterPathOptions = {}
): Charter {
  const now = input.now ?? new Date();
  const { form } = input;
  if (input.acceptedBy.kind !== 'human') throw new Error('[charter] only a human can accept');
  if (input.holderRole !== 'owner') {
    throw new Error('[charter] only an owner of the organization can create a charter');
  }
  const statement = renderAcceptanceStatement({
    form,
    accountableId: input.acceptedBy.id,
    displayName: input.displayName,
    now,
    ...(input.extraClauses ? { extraClauses: input.extraClauses } : {}),
  });
  if (statementDigest(statement) !== input.statementSha256) {
    throw new Error(
      '[charter] the statement changed since it was shown (or the day rolled over); review it again before accepting'
    );
  }
  const memberId = input.acceptedBy.id.replace(/^user:/, '');
  const stamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const nonce = (input.idNonce ?? Math.random().toString(36).slice(2, 6)).replace(/[^a-z0-9]/g, '');
  return acceptCharter(
    {
      draft: {
        charter_id:
          `chr-${form.scope_kind === 'person' ? 'person' : form.tenant_slug}-${stamp}-${nonce || 'x'}`.slice(
            0,
            64
          ),
        scope:
          form.scope_kind === 'person'
            ? { kind: 'person' }
            : { kind: 'organization', tenant_slug: form.tenant_slug },
        accountable: {
          actor: input.acceptedBy.id,
          authority_basis: {
            kind: 'owner',
            evidence_ref:
              input.authorityEvidenceRef ??
              (form.scope_kind === 'person'
                ? `personal-profile-owner:${memberId}`
                : `member-registry:${memberId}:owner@${form.tenant_slug}`),
          },
          expires_at: new Date(now.getTime() + form.expires_in_days * 86_400_000).toISOString(),
          deputies: form.deputies,
        },
        envelope: envelopeFromForm(form),
        appetite: {
          max_loss_per_incident: form.max_loss_per_incident,
          reputational_class_max: form.reputational_class_max,
          blast_radius_max: { recipients: 1, systems: 1 },
          tripwires: [MANUAL_STOP_TRIPWIRE],
        },
      },
      statement,
      acceptedBy: input.acceptedBy,
      validation: { holder_role: 'owner' },
      now,
      ...(input.replaces ? { replaces: input.replaces } : {}),
    },
    options
  );
}

export interface CharterView {
  scope_kind?: CharterScope['kind'];
  external_operations?: ExternalOperationGrant[];
  reputational_class_max: ReputationalClass;
  charter_id: string;
  tenant_slug: string;
  responsible: string;
  deputies: string[];
  accepted_at: string;
  expires_at: string;
  money: { currency: string; per_action: number; per_day: number; per_month: number };
  max_loss_per_incident: number;
  allows_named_spend: boolean;
  allows_customer_outbound: boolean;
  approved_processors: string[];
  processing_purposes: string[];
  processing_categories: CharterForm['processing_categories'];
  recipient_purposes: string[];
  recipient_classes: CharterForm['recipient_classes'];
  recipient_categories: CharterForm['recipient_categories'];
  max_attachments: number;
  delegated_decisions: string[];
  supersedes_decision_rights: boolean;
  report: AccountabilityReport;
  report_text: string;
}

export function viewCharter(
  charter: Charter,
  now: Date,
  options: CharterPathOptions = {},
  locale: 'ja' | 'en' = 'ja'
): CharterView {
  const report = buildAccountabilityReport({
    charter,
    ledger: readCharterLedger(charter, options),
    now,
  });
  return {
    charter_id: charter.charter_id,
    scope_kind: charter.scope.kind,
    external_operations: structuredClone(charter.envelope.external_operations ?? []),
    tenant_slug: charterScopeTenantSlug(charter.scope) ?? '',
    responsible: charter.accountable.actor,
    deputies: charter.accountable.deputies,
    accepted_at: charter.accountable.accepted_at,
    expires_at: charter.accountable.expires_at,
    money: { ...charter.envelope.money },
    max_loss_per_incident: charter.appetite.max_loss_per_incident,
    allows_named_spend: (charter.envelope.irreversible_named_actions ?? []).includes(
      'operational_spend'
    ),
    reputational_class_max: charter.appetite.reputational_class_max,
    allows_customer_outbound: (charter.envelope.irreversible_named_actions ?? []).includes(
      'customer_outbound'
    ),
    approved_processors: [...(charter.envelope.information_flow?.processor_ids ?? [])],
    processing_purposes: [...(charter.envelope.information_flow?.processing_purposes ?? [])],
    processing_categories: [...(charter.envelope.information_flow?.processing_categories ?? [])],
    recipient_purposes: [...(charter.envelope.information_flow?.purposes ?? [])],
    recipient_classes: [...(charter.envelope.information_flow?.recipient_classes ?? [])],
    recipient_categories: [...(charter.envelope.information_flow?.categories ?? [])],
    max_attachments: charter.envelope.information_flow?.max_attachments ?? 0,
    delegated_decisions: Object.entries(charter.envelope.delegated_decisions ?? {})
      .filter(([, policy]) => policy !== 'forbid')
      .map(([type]) => type)
      .sort(),
    supersedes_decision_rights: charter.envelope.supersedes_decision_rights === true,
    report,
    report_text: renderAccountabilityReportText(report, { locale }),
  };
}

/**
 * Harness accountability kernel P4 — one signature, one responsibility.
 *
 * A personal charter only takes effect for an agent whose identity is active.
 * The onboarding-authority flow already activates a provisioned identity in
 * the same approval that accepts its charter; signing a personal charter on a
 * surface does the same, and says so in the signed text: the clause names the
 * exact identity, so a change between preview and acceptance changes the
 * digest and is refused. Only the identity's accountable human — the
 * installation owner — can sign it; suspended or retired identities are never
 * reactivated here.
 */
export function pendingPersonalActivation(signerId: string): { agentId: string } | null {
  const installed = inspectInstalledPersonalRuntime();
  if (!installed.ready || installed.agentActive) return null;
  if (installed.ownerId !== signerId) return null;
  return { agentId: installed.agentId };
}

export function personalActivationClause(agentId: string): string {
  // Both languages are signed, like the rest of the statement.
  return [
    t('decision:charter_statement_activates', { agent: agentId }, 'ja'),
    t('decision:charter_statement_activates', { agent: agentId }, 'en'),
  ].join('\n');
}

/** Run only after the charter that named this identity was accepted. */
export function activatePersonalAgentAfterCharter(agentId: string): void {
  withExecutionContext('mission_controller', () => activateProvisionedAgentIdentity(agentId));
}
