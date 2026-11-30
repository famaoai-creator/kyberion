/**
 * CEO surface (concierge / 秘書室) summary — ceo-ux.md の4ペイン
 * (Intent Inbox / Approval Queue / Outcome Feed / Exception Feed) +
 * デイリーブリーフィングを1つの集約に写像する。
 *
 * ceo-ux.md §3 の原則: actuator 名・ADF・実行系の内部用語を出さない。
 * 各項目は「依頼内容 → 現在の状況 → 必要な判断 → 返ってくる結果」の
 * 語彙で表現する。
 */

import { loadProjectRecord, type ProjectRecord } from '../project/project-registry.js';
import type { DeliverableInboxEntry } from '../task/deliverable-inbox.js';
import type { StorageDataTier } from '../storage-layout.js';
import {
  collectOperatorHomeSummary,
  type OperatorHomeScopeFilter,
  type OperatorHomeSummary,
} from './operator-home-summary.js';
import { listSurfaceNotificationsAcrossChannels } from './surface-ux.js';
import { admitsCustody, custodyOfScope } from './surface-authorization.js';
import { t, type VocabularyKey } from '../localization/t.js';
import { nowIso } from '../foundation/time.js';
import { computeApprovalPresentedDigest } from '../governance/approval-presentation.js';
import { requiredDecisionAssurance } from '../governance/approval-human-decision.js';
import {
  buildDecisionBrief,
  type DecisionBrief,
  type PublicationPreview,
} from './decision-brief.js';
import { decisionReasonText } from './decision-reason-text.js';
import { readApprovalPublicationPreview } from './approval-publication-preview.js';
import { buildApprovalPrimaryActions } from './approval-primary-actions.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';

export interface CeoIntentItem {
  mission_id: string;
  title: string;
  status_ja: string;
  attention_needed: boolean;
  updated_at?: string;
  success_condition?: string;
}

export interface CeoApprovalItem {
  id: string;
  channel: string;
  storage_channel: string;
  title: string;
  reason: string;
  requested_at: string;
  expires_at?: string;
  mission_id?: string;
  /** Whose decision this is. Lets a member of several organizations see which one is asking. */
  tenant_slug?: string;
  organization_id?: string;
  /** Person custody marker: an owner-bound record admits to its owner only.
   * Carries the record's `owner_nhi` or `nhi_id` (one binding — see
   * custodyOfScope). */
  owner_nhi?: string;
  /** HA-06: digest of what this item shows; the decision sends it back. */
  presented_digest?: string;
  /** HA-07: the weakest decider proof a human-only request accepts (A3 = passkey). */
  review_scope?: string;
  evidence?: Array<{ label: string; ref: string }>;
  min_assurance?: 'A0' | 'A1' | 'A2' | 'A3';
  /** What to decide, why, and what each answer does — display only (see `decision-brief.ts`). */
  brief?: DecisionBrief;
  /** PB-01: Always button enablement projected from buildApprovalPrimaryActions. */
  always_enabled?: boolean;
  always_scope?: string;
  always_disabled_reason?: string;
}

/** Display-only enrichment for approval briefs; absent in pure callers and tests. */
export interface CeoApprovalBriefSources {
  publicationPreview?(
    record: OperatorHomeSummary['pendingApprovals'][number]
  ): PublicationPreview | undefined;
  now?: number;
}

export interface CeoOutcomeItem {
  entry_id: string;
  title: string;
  summary: string;
  artifact_paths: string[];
  mission_id?: string;
  status: string;
  updated_at: string;
  /** Inbox entry kind (`customer_decision_handoff` …), when the writer set one. */
  kind?: string;
  tenant_slug?: string;
  tier?: string;
  owner_nhi?: string;
  organization_id?: string;
  project_id?: string;
  project_deliverable?: {
    id: string;
    phase_id?: string;
    can_review?: boolean;
    criteria: Array<{ criterion: string; evidence_refs: readonly string[] }>;
  };
}

export interface CeoExceptionItem {
  id: string;
  title: string;
  text: string;
  surface: string;
  created_at: string;
  /** When present, Needs You disposition targets this WorkItem (PB-03 / #1563 stack). */
  work_item_id?: string;
  mission_id?: string;
}

export interface CeoDailyBriefing {
  sentence_ja: string;
  counts: {
    active_missions: number;
    pending_approvals: number;
    unread_outcomes: number;
    exceptions: number;
  };
  next_action_ja?: string;
}

export interface CeoSurfaceSummary {
  generated_at: string;
  briefing: CeoDailyBriefing;
  intent_inbox: CeoIntentItem[];
  approval_queue: CeoApprovalItem[];
  outcome_feed: CeoOutcomeItem[];
  exception_feed: CeoExceptionItem[];
  workforce?: OperatorHomeSummary['workforceSummary'];
  action_queue?: OperatorHomeSummary['actionQueue'];
  runway?: {
    total_usd: number;
    cost_complete?: boolean;
    unknown_cost_calls?: number;
    included_calls?: number;
    reference_usd?: number;
    reference_cost_calls?: number;
    partial_notice?: string;
    budget_usd?: number;
    remaining_usd?: number | null;
    over_budget: boolean;
  };
}

const MISSION_STATUS_JA: Record<string, string> = {
  planned: '準備中',
  active: '進行中',
  validating: '検証中',
  distilling: '仕上げ中', // i18n-exempt: status_ja is a Japanese-named contract field of the CEO surface
  completed: '完了',
  paused: '一時停止',
  failed: '要対応',
  archived: '完了（保管済み）', // i18n-exempt: status_ja is a Japanese-named contract field of the CEO surface
};

const ATTENTION_STATUSES = new Set(['paused', 'failed', 'validating']);
const NEXT_ACTION_JA_BY_KEY: Partial<Record<VocabularyKey, VocabularyKey>> = {
  'chronos:chronos_home_action_blocked': 'chronos:chronos_home_action_blocked',
  'chronos:chronos_home_action_approvals': 'chronos:chronos_home_action_approvals',
  'chronos:chronos_home_action_inbox': 'chronos:chronos_home_action_inbox',
  'operator_home:next_action.inspect_blocked': 'operator_home:next_action.inspect_blocked',
  'operator_home:next_action.review_approvals': 'operator_home:next_action.review_approvals',
  'operator_home:next_action.review_quality': 'operator_home:next_action.review_quality',
  'operator_home:next_action.acknowledge_inbox': 'operator_home:next_action.acknowledge_inbox',
  'operator_home:next_action.monitor': 'operator_home:next_action.monitor',
  'next_action:verify_missing_runtime_prerequisites':
    'next_action:verify_missing_runtime_prerequisites',
  'next_action:repair_credentials': 'next_action:repair_credentials',
  'next_action:inspect_configured_secrets': 'next_action:inspect_configured_secrets',
  'next_action:fix_write_path_scope': 'next_action:fix_write_path_scope',
  'next_action:request_required_approval': 'next_action:request_required_approval',
  'next_action:resolve_policy_block': 'next_action:resolve_policy_block',
  'next_action:resolve_mission_id': 'next_action:resolve_mission_id',
  'next_action:fix_failing_pipeline_input': 'next_action:fix_failing_pipeline_input',
  'next_action:fix_failing_input': 'next_action:fix_failing_input',
  'next_action:check_remote_dependency_retry': 'next_action:check_remote_dependency_retry',
  'next_action:inspect_failure_rerun': 'next_action:inspect_failure_rerun',
  'next_action:verify_runtime_prerequisites': 'next_action:verify_runtime_prerequisites',
  'next_action:fix_service_setup': 'next_action:fix_service_setup',
  'next_action:bootstrap_runtime': 'next_action:bootstrap_runtime',
  'home.next_action': 'home.next_action',
};

function nextActionJapanese(action: OperatorHomeSummary['nextAction']): string | undefined {
  const title = action?.title;
  if (!title?.trim()) return undefined;
  if (/[^\u0000-\u007f]/u.test(title)) return title;
  const key = action.next_action_key ? NEXT_ACTION_JA_BY_KEY[action.next_action_key] : undefined;
  // Keep newly introduced actions visible until their vocabulary key is
  // registered; the clear-state message must never hide operator work.
  if (!key) return title;
  if (key === 'home.next_action') return t(key, { value: title }, 'ja');
  return t(key, undefined, 'ja');
}
const EXCEPTION_NOTIFICATION_STATUSES = new Set(['attention', 'blocked', 'failed', 'error']);

export function notificationMatchesScope(
  notification: Record<string, unknown>,
  scope?: OperatorHomeScopeFilter
): boolean {
  const scoped = Boolean(
    scope &&
    [scope.tiers, scope.tenantSlugs, scope.organizationIds, scope.projectIds].some((value) =>
      Array.isArray(value)
    )
  );
  if (!scoped) return true;
  const notificationScope = notification.scope;
  const scopeless = !notificationScope || typeof notificationScope !== 'object';
  if (scopeless && !scope?.includeUntenanted) return false;
  // A legacy notification without a scope object is read from its own
  // top-level fields; it is untenanted unless it names a tenant there.
  const scopedRecord = scopeless ? notification : (notificationScope as Record<string, unknown>);
  if (
    Array.isArray(scope?.tiers) &&
    !(scopeless && scopedRecord.tier === undefined) &&
    !scope.tiers.includes(scopedRecord.tier as StorageDataTier)
  )
    return false;
  // Custody admission is the shared rule every viewer-scoped reader follows:
  // tenant rows admit by tenant scope, untenanted rows need the system
  // selection, person-bound rows admit to their owner only.
  if (
    !admitsCustody(
      {
        tenantSlugs: scope?.tenantSlugs ?? 'all',
        includeUntenanted: scope?.includeUntenanted,
        personIds: scope?.personIds,
      },
      custodyOfScope({
        tenant_slug: scopedRecord.tenant_slug,
        owner_nhi: scopedRecord.owner_nhi,
        nhi_id: scopedRecord.nhi_id,
      })
    )
  )
    return false;
  if (
    Array.isArray(scope?.organizationIds) &&
    !scope.organizationIds.includes(String(scopedRecord.organization_id || ''))
  )
    return false;
  if (
    Array.isArray(scope?.projectIds) &&
    !scope.projectIds.includes(String(scopedRecord.project_id || ''))
  )
    return false;
  return true;
}

function toIntentItem(mission: OperatorHomeSummary['activeMissions'][number]): CeoIntentItem {
  const status = String(mission.status || '').toLowerCase();
  return {
    mission_id: mission.missionId,
    title: mission.goalSummary || mission.missionType || mission.missionId,
    status_ja: MISSION_STATUS_JA[status] || status || '進行中',
    attention_needed: ATTENTION_STATUSES.has(status),
    updated_at: mission.updatedAt,
    success_condition: mission.successCondition,
  };
}

function approvalBrief(
  approval: OperatorHomeSummary['pendingApprovals'][number],
  sources: CeoApprovalBriefSources
): DecisionBrief | undefined {
  if (!approval?.id || !approval.title) return undefined;
  try {
    const publication = sources.publicationPreview?.(approval);
    return buildDecisionBrief(approval, {
      ...(publication ? { publication } : {}),
      ...(sources.now !== undefined ? { now: sources.now } : {}),
      reasonText: decisionReasonText,
    });
  } catch {
    // Display only: a record the brief cannot read keeps its title and reason.
    return undefined;
  }
}

/** One pending approval as the approval queue shows it (brief, digest, assurance). */
export function toCeoApprovalItem(
  approval: OperatorHomeSummary['pendingApprovals'][number],
  sources: CeoApprovalBriefSources = {}
): CeoApprovalItem {
  const record = approval as Record<string, any>;
  const brief = approvalBrief(approval, sources);
  const primary = buildApprovalPrimaryActions(approval as ApprovalRequestRecord);
  const always = primary.buttons.find((button) => button.kind === 'allow_always');
  const alwaysEnabled = Boolean(always?.enabled);
  const alwaysScope = primary.scopeLabel || undefined;
  const alwaysDisabledReason = always?.disabledReason;
  return {
    ...(brief ? { brief } : {}),
    ...(approval.decisionCard?.evidence?.length
      ? { evidence: approval.decisionCard.evidence.map(({ label, ref }) => ({ label, ref })) }
      : {}),
    id: String(record.id || ''),
    channel: String(record.channel || 'chronos'),
    storage_channel: String(record.storageChannel || record.channel || 'chronos'),
    title: String(
      record.title || record.sourceText || t('ceo_summary:approval_title_fallback', undefined, 'ja')
    ),
    reason: String(
      record.justification?.summary || record.summary || record.sourceText || record.title || ''
    ),
    requested_at: String(record.requestedAt || ''),
    expires_at: record.expiresAt ? String(record.expiresAt) : undefined,
    mission_id: record.requestedByContext?.missionId
      ? String(record.requestedByContext.missionId)
      : undefined,
    tenant_slug: record.scope?.tenant_slug ? String(record.scope.tenant_slug) : undefined,
    organization_id: record.scope?.organization_id
      ? String(record.scope.organization_id)
      : undefined,
    owner_nhi:
      (record.scope?.owner_nhi ? String(record.scope.owner_nhi) : undefined) ??
      (record.scope?.nhi_id ? String(record.scope.nhi_id) : undefined),
    ...(record.id && record.title
      ? { presented_digest: computeApprovalPresentedDigest(approval) }
      : {}),
    ...(approval.accountability?.finalDecision === 'human_only'
      ? {
          min_assurance: requiredDecisionAssurance(
            approval.accountability,
            String(record.storageChannel || record.channel || '')
          ),
        }
      : {}),
    always_enabled: alwaysEnabled,
    ...(alwaysScope ? { always_scope: alwaysScope } : {}),
    ...(alwaysDisabledReason ? { always_disabled_reason: alwaysDisabledReason } : {}),
  };
}

/** Enrich already scoped Inbox rows, reading each Project once per projection. */
export function createProjectDeliverableProjection(
  decisionActorForTenant?: (tenant?: string) => string | undefined
) {
  const projects = new Map<string, ProjectRecord | null>();
  return (entry: DeliverableInboxEntry): CeoOutcomeItem['project_deliverable'] => {
    if (entry.deliverable_id && entry.scope?.project_id && entry.project_id) {
      if (!projects.has(entry.project_id)) {
        projects.set(entry.project_id, loadProjectRecord(entry.project_id));
      }
      const project = projects.get(entry.project_id);
      const commitment =
        project &&
        project.tier === entry.tier &&
        project.tenant_slug === entry.tenant_slug &&
        project.organization_id === entry.organization_id
          ? project.deliverables?.find((item) => item.deliverable_id === entry.deliverable_id)
          : undefined;
      const evidence = new Map(
        entry.criterion_evidence?.map(({ criterion, evidence_refs }) => [criterion, evidence_refs])
      );
      return {
        id: entry.deliverable_id,
        ...(decisionActorForTenant
          ? {
              can_review: Boolean(
                commitment && decisionActorForTenant(entry.tenant_slug) === commitment.accepting_actor_id
              ),
            }
          : {}),
        ...(commitment && entry.phase_id ? { phase_id: entry.phase_id } : {}),
        criteria: [...new Set(commitment?.outcome.success_criteria.map((item) => item.trim()))].map(
          (criterion) => ({ criterion, evidence_refs: evidence.get(criterion) ?? [] })
        ),
      };
    }
    return entry.deliverable_id ? { id: entry.deliverable_id, criteria: [], can_review: false } : undefined;
  };
}

/**
 * Pure mapping — testable without touching stores. `buildCeoSurfaceSummary`
 * is the impure entry point surfaces call.
 */
export function composeCeoSurfaceSummary(input: {
  home: OperatorHomeSummary;
  projectDeliverableFor?: ReturnType<typeof createProjectDeliverableProjection>;
  notifications: Array<Record<string, any>>;
  now?: string;
  approvalBriefSources?: CeoApprovalBriefSources;
}): CeoSurfaceSummary {
  const { home } = input;
  const intentInbox = home.activeMissions.map(toIntentItem);
  const approvalQueue = home.pendingApprovals.map((approval) =>
    toCeoApprovalItem(approval, input.approvalBriefSources)
  );
  const outcomeFeed: CeoOutcomeItem[] = home.inboxEntries.map((entry) => {
    const projectDeliverable = input.projectDeliverableFor?.(entry);
    return {
      entry_id: entry.entry_id,
      title: entry.title,
      summary: entry.summary,
      artifact_paths: entry.artifact_paths,
      ...(projectDeliverable ? { project_deliverable: projectDeliverable } : {}),
      mission_id: entry.mission_id,
      status: entry.status,
      updated_at: entry.updated_at,
      ...(entry.kind ? { kind: entry.kind } : {}),
      ...(entry.tenant_slug ? { tenant_slug: entry.tenant_slug } : {}),
      ...(entry.tier ? { tier: entry.tier } : {}),
      ...(entry.owner_nhi ? { owner_nhi: entry.owner_nhi } : {}),
      ...(entry.organization_id ? { organization_id: entry.organization_id } : {}),
      ...(entry.project_id ? { project_id: entry.project_id } : {}),
    };
  });
  const exceptionFeed: CeoExceptionItem[] = input.notifications
    .filter((notification) =>
      EXCEPTION_NOTIFICATION_STATUSES.has(String(notification.status || '').toLowerCase())
    )
    .slice(0, 20)
    .map((notification, index) => ({
      id: String(notification.request_id || notification.id || `exception-${index + 1}`),
      title: String(
        notification.title || t('ceo_summary:exception_title_fallback', undefined, 'ja')
      ),
      text: String(notification.text || ''),
      surface: String(notification.surface || 'presence'),
      created_at: String(notification.created_at || ''),
    }));

  const unreadOutcomes = home.counts.unreadInbox;
  const parts: string[] = [];
  if (home.counts.pendingApprovals > 0) {
    parts.push(t('home.briefing_approval', { count: home.counts.pendingApprovals }, 'ja'));
  }
  if (home.counts.activeMissions > 0) {
    parts.push(t('home.briefing_missions', { count: home.counts.activeMissions }, 'ja'));
  }
  if (unreadOutcomes > 0) {
    parts.push(t('home.briefing_outcomes', { count: unreadOutcomes }, 'ja'));
  }
  if (exceptionFeed.length > 0) {
    parts.push(t('home.briefing_exceptions', { count: exceptionFeed.length }, 'ja'));
  }
  const sentence = parts.length
    ? t('home.briefing_summary', { details: parts.join('。') }, 'ja')
    : t('home.briefing_clear', undefined, 'ja');

  return {
    generated_at: input.now || nowIso(),
    briefing: {
      sentence_ja: sentence,
      counts: {
        active_missions: home.counts.activeMissions,
        pending_approvals: home.counts.pendingApprovals,
        unread_outcomes: unreadOutcomes,
        exceptions: exceptionFeed.length,
      },
      next_action_ja: nextActionJapanese(home.nextAction),
    },
    intent_inbox: intentInbox,
    approval_queue: approvalQueue,
    outcome_feed: outcomeFeed,
    exception_feed: exceptionFeed,
    workforce: home.workforceSummary,
    action_queue: home.actionQueue,
    runway: {
      total_usd: home.costSummary.totalUsd,
      ...(home.costSummary.costComplete !== undefined
        ? { cost_complete: home.costSummary.costComplete }
        : {}),
      ...(home.costSummary.unknownCostCalls !== undefined
        ? { unknown_cost_calls: home.costSummary.unknownCostCalls }
        : {}),
      ...(home.costSummary.includedCalls !== undefined
        ? { included_calls: home.costSummary.includedCalls }
        : {}),
      ...(home.costSummary.referenceUsd !== undefined
        ? { reference_usd: home.costSummary.referenceUsd }
        : {}),
      ...(home.costSummary.referenceCostCalls !== undefined
        ? { reference_cost_calls: home.costSummary.referenceCostCalls }
        : {}),
      ...(home.costSummary.partialNotice ? { partial_notice: home.costSummary.partialNotice } : {}),
      ...(home.costSummary.budgetUsd !== undefined
        ? { budget_usd: home.costSummary.budgetUsd }
        : {}),
      remaining_usd: home.costSummary.costComplete === false ? null : home.costSummary.remainingUsd,
      over_budget: home.costSummary.overBudget,
    },
  };
}

export function buildCeoSurfaceSummary(
  input: {
    scope?: OperatorHomeScopeFilter;
    limit?: number;
    approvalSnapshot?: OperatorHomeSummary['pendingApprovals'];
    /** Overrides how approval briefs read display-only enrichment (e.g. under a tenant context). */
    approvalBriefSources?: CeoApprovalBriefSources;
    projectDeliverableDecisionActor?: (tenant?: string) => string | undefined;
  } = {}
): CeoSurfaceSummary {
  const home = collectOperatorHomeSummary({
    limit: input.limit || 20,
    scope: input.scope,
    approvalSnapshot: input.approvalSnapshot,
  });
  let notifications: Array<Record<string, any>> = [];
  try {
    notifications = listSurfaceNotificationsAcrossChannels().filter((notification) =>
      notificationMatchesScope(notification, input.scope)
    );
  } catch {
    notifications = [];
  }
  return composeCeoSurfaceSummary({
    home,
    notifications,
    projectDeliverableFor: createProjectDeliverableProjection(input.projectDeliverableDecisionActor),
    approvalBriefSources: input.approvalBriefSources ?? {
      publicationPreview: readApprovalPublicationPreview,
    },
  });
}
