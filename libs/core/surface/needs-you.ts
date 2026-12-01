/**
 * Needs-you queue — the single definition of "what is waiting for a person".
 *
 * Every surface that shows a count of things to decide reads it from here
 * (contract MSN-SHELL-IA-20261105 §2). Before this module the approval store
 * was read four ways and the screens disagreed (6 / 7 / 43 / 2 / 0 at the same
 * moment), because each one counted something different.
 *
 * ## Count definition (the only one)
 *
 * An item is **open** when all of these hold:
 *   1. it is pending — an approval with status pending whose brief state is
 *      `pending`, a deliverable entry still `unread` / `read`, a memory
 *      candidate still `queued`, a stalled mission still in the hygiene report,
 *      or an exception notification still in an attention status;
 *   2. it is not expired — an approval past its expiry (brief state
 *      `expired`) is gone from the queue; the approval store expires it;
 *   3. it is inside the viewer's server-side scope — the readers admit only
 *      what the viewer may see, and this builder re-checks every item that
 *      names a tenant / organization / project against the viewer, then
 *      applies the client's narrowing (`tenant`, `organization_id`,
 *      `project_id`), which can only remove items;
 *   4. it is deduplicated by decision group — identical approvals (same
 *      `DecisionBrief.groupKey`) fold into one item that keeps the others
 *      decidable inside it and carries the group's true size.
 *
 * `total` = the number of open items after (1)–(4), i.e. folded groups count
 * once. `group_size` on each item says how many records it stands for, so a
 * surface can still say "同じ依頼が 3 件" (review follow-up U4).
 *
 * **Overdue** = the item's deadline has passed, or it has no deadline and has
 * waited longer than {@link NEEDS_YOU_OVERDUE_AFTER_MS} (3 days).
 *
 * Pure apart from {@link readNeedsYouSources}, the default store reader used
 * by MCP; the unified shell passes its own reader (personal approvals,
 * publication previews) through the same builder.
 */

import type { CeoApprovalItem, CeoExceptionItem, CeoOutcomeItem } from './ceo-surface-summary.js';
import { compareDecisionUrgency, groupByDecision } from './decision-brief.js';
import type { DisplayText } from './display-humanize.js';
import { BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL, type GateNoticeKind } from './gate-notice.js';
import {
  admitsCustody,
  admitsScopeAudience,
  viewerPersonIds,
  type SurfaceAuthorizationContext,
} from './surface-authorization.js';

export const NEEDS_YOU_REASONS = [
  'approval',
  'decision',
  'review',
  'knowledge',
  'clarification',
  'failure',
] as const;
export type NeedsYouReason = (typeof NEEDS_YOU_REASONS)[number];

/** The actions a card may offer; each item lists only those that apply. */
/** `mark_handled` closes a customer-decision hand-off the operator has dealt with. */
/** PB-01: `deny` / `allow_once` / `allow_always` are the Concierge primary set. */
/** PB-03: `retry` / `skip` / `reassign` / `accept` are workflow disposition. */
export type NeedsYouAction =
  | 'approve'
  | 'reject'
  | 'request_changes'
  | 'mark_handled'
  | 'later'
  | 'open'
  | 'deny'
  | 'allow_once'
  | 'allow_always'
  | 'retry'
  | 'skip'
  | 'reassign'
  | 'accept';

/** An item without a deadline becomes overdue after waiting this long. */
export const NEEDS_YOU_OVERDUE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

/** Deliverable inbox kinds that are customer-decision hand-offs (CD-11), not reviews. */
const DECISION_INBOX_KINDS = new Set([
  'customer_decision_handoff',
  'customer_decision_manual_reminder',
]);
const OPEN_INBOX_STATUSES = new Set(['unread', 'read']);
const AGENT_REQUESTER_KEYS = new Set([
  'ux_a_actor_agent',
  'ux_a_actor_dot',
  'ux_a_actor_pipeline',
  'ux_a_actor_automation',
]);

export interface NeedsYouKnowledgeInput {
  owner_nhi?: string;
  allowed_audience?: readonly string[];
  id: string;
  candidateKey?: string;
  learningReviewUrl?: string;
  kind: string;
  summary: string;
  source: string;
  source_type?: string;
  sensitivity_tier: string;
  occurrences: number;
  queued_at: string;
  status?: string;
  tenant_slug?: string;
  organization_id?: string;
  project_id?: string;
}

export interface NeedsYouClarificationInput {
  mission_id: string;
  title: string;
  reason: string;
  tier?: string;
  tenant_slug?: string;
  organization_id?: string;
  age_days: number | null;
  waiting_since?: string;
}

/**
 * A paused browser-operator job (BOD) that is waiting on a person (APPR-05).
 * Mapped onto existing reasons so no card, filter or count vocabulary changes:
 * `awaiting_confirm` → `approval`; `awaiting_human_actuation` / `question` →
 * `clarification`. BODs carry no tenant of their own unless the job does, so
 * an untenanted gate is admitted only by the system / all-company view.
 */
export interface NeedsYouOperatorGateInput {
  job_id: string;
  status: 'awaiting_confirm' | 'awaiting_human_actuation' | 'question';
  /** The job's goal — the card title. */
  title: string;
  /** Pause reason, open question text or confirm summary. */
  detail: string;
  /** Human-actuation pause kind (`captcha`, `mfa`, …). */
  kind?: string;
  /** Copyable command that clears the gate; never auto-run. */
  resume_command?: string;
  /** Confirm gate: the approval already in the approval store (deduped against it). */
  approval_request_id?: string;
  updated_at: string;
  /** Pause `expires_at` passed without a resume. */
  stale?: boolean;
  tenant_slug?: string;
  organization_id?: string;
  mission_id?: string;
}

export type NeedsYouOutcomeInput = CeoOutcomeItem & { owner_nhi?: string };
export type NeedsYouFailureInput = CeoExceptionItem & { tenant_slug?: string; owner_nhi?: string };

/** What the readers return, already admitted for the viewer. */
export interface NeedsYouSourceData {
  approvals: readonly CeoApprovalItem[];
  outcomes: readonly NeedsYouOutcomeInput[];
  knowledge: readonly NeedsYouKnowledgeInput[];
  clarifications: readonly NeedsYouClarificationInput[];
  failures: readonly NeedsYouFailureInput[];
  /** Optional: only readers that can see browser-operator jobs supply it. */
  operator_gates?: readonly NeedsYouOperatorGateInput[];
}

export interface NeedsYouItem {
  /** Stable, reason-prefixed id (`approval:<channel>/<id>`, `review:<entry>` …). */
  id: string;
  reason: NeedsYouReason;
  /** One-sentence ask. */
  title: DisplayText;
  /** Who asks; `agent` is true when the asker is an agent or automation. */
  requester: { label: DisplayText; agent: boolean };
  mission_id?: string;
  tenant_slug?: string;
  organization_id?: string;
  project_id?: string;
  /** Person custody marker carried from the source record. */
  owner_nhi?: string;
  allowed_audience?: readonly string[];
  waiting_since?: string;
  deadline?: string;
  overdue: boolean;
  actions: NeedsYouAction[];
  /** How many records this item stands for (1 unless identical approvals were folded). */
  group_size: number;
  /** The folded identical approvals, each still decidable on its own. */
  group?: NeedsYouItem[];
  /** The source record for the kind's governed write endpoint and card body. */
  approval?: CeoApprovalItem;
  outcome?: NeedsYouOutcomeInput;
  knowledge?: NeedsYouKnowledgeInput;
  clarification?: NeedsYouClarificationInput;
  failure?: NeedsYouFailureInput;
  operator_gate?: NeedsYouOperatorGateInput;
}

export type NeedsYouByReason = Record<NeedsYouReason, number>;

/**
 * Open items by structured gate kind (`GateNoticeKind`), derived from the
 * item's own fields (reason, operator-gate status / pause kind) — never from
 * display text. Only kinds with at least one open item are present.
 */
export type NeedsYouByGateKind = Partial<Record<GateNoticeKind, number>>;

export interface NeedsYouSummary {
  ok: true;
  total: number;
  overdue: number;
  oldestWaitingSince?: string;
  byReason: NeedsYouByReason;
  /** Omitted when no open item maps to a gate kind. */
  byGateKind?: NeedsYouByGateKind;
}

/** Client narrowing. It can only remove items; it never widens the viewer. */
export interface NeedsYouNarrowing {
  tenant?: string;
  organization_id?: string;
  project_id?: string;
}

export type NeedsYouViewerScope = Pick<
  SurfaceAuthorizationContext,
  | 'tenantSlugs'
  | 'organizationIds'
  | 'projectIds'
  | 'includeUntenanted'
  | 'memberId'
  | 'principalId'
  | 'principal'
> & { personIds?: readonly string[] };

function ms(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : NaN;
}

function isOverdue(deadline: string | undefined, waitingSince: string | undefined, now: number) {
  const due = ms(deadline);
  if (Number.isFinite(due)) return due < now;
  const since = ms(waitingSince);
  return Number.isFinite(since) && now - since > NEEDS_YOU_OVERDUE_AFTER_MS;
}

function text(value: string | undefined, fallbackKey: string): DisplayText {
  const trimmed = String(value ?? '').trim();
  return trimmed ? { text: trimmed } : { key: fallbackKey };
}

const AGENT: NeedsYouItem['requester'] = {
  label: { key: 'ia_inbox_requester_agent' },
  agent: true,
};

function approvalOpen(item: CeoApprovalItem, now: number): boolean {
  if (item.brief) return item.brief.state === 'pending';
  const expires = ms(item.expires_at);
  return !(Number.isFinite(expires) && expires <= now);
}

function fromApproval(item: CeoApprovalItem, now: number): NeedsYouItem {
  const requesterLabel = item.brief?.requester ?? { key: 'ux_a_actor_automation' };
  const deadline = item.brief?.deadline ?? item.expires_at;
  return {
    id: `approval:${item.storage_channel}/${item.id}`,
    reason: 'approval',
    title: item.brief?.ask ?? text(item.title, 'ux_a_generic_ask_unnamed'),
    requester: {
      label: requesterLabel,
      agent: 'key' in requesterLabel && AGENT_REQUESTER_KEYS.has(requesterLabel.key),
    },
    ...(item.mission_id ? { mission_id: item.mission_id } : {}),
    ...(item.tenant_slug ? { tenant_slug: item.tenant_slug } : {}),
    ...(item.organization_id ? { organization_id: item.organization_id } : {}),
    ...(item.owner_nhi ? { owner_nhi: item.owner_nhi } : {}),
    ...(item.requested_at ? { waiting_since: item.requested_at } : {}),
    ...(deadline ? { deadline } : {}),
    overdue: isOverdue(deadline, item.requested_at, now),
    actions: ['deny', 'allow_once', 'later'],
    group_size: 1,
    approval: item,
  };
}

function fromOutcome(item: NeedsYouOutcomeInput, now: number): NeedsYouItem {
  const decision = DECISION_INBOX_KINDS.has(String(item.kind ?? ''));
  return {
    id: `${decision ? 'decision' : 'review'}:${item.entry_id}`,
    reason: decision ? 'decision' : 'review',
    // A hand-off title carries the raw agenda id; the card names it instead.
    title: decision
      ? { key: 'ia_inbox_decision_title' }
      : text(item.title, 'ia_inbox_review_title'),
    requester: decision ? { label: { key: 'ia_inbox_requester_customer' }, agent: false } : AGENT,
    ...(item.mission_id ? { mission_id: item.mission_id } : {}),
    ...(item.tenant_slug ? { tenant_slug: item.tenant_slug } : {}),
    ...(item.owner_nhi ? { owner_nhi: item.owner_nhi } : {}),
    ...(item.organization_id ? { organization_id: item.organization_id } : {}),
    ...(item.project_id ? { project_id: item.project_id } : {}),
    ...(item.updated_at ? { waiting_since: item.updated_at } : {}),
    overdue: isOverdue(undefined, item.updated_at, now),
    // A hand-off is closed by the operator once dealt with (`/api/outcomes/[id]`
    // accepted, with a human receipt); nothing else resolves it.
    actions: decision
      ? ['mark_handled', 'open', 'later']
      : item.project_deliverable?.can_review === false
        ? ['later']
        : [
            ...(!item.project_deliverable ||
            (item.project_deliverable.criteria.length > 0 &&
              item.project_deliverable.criteria.every((entry) => entry.evidence_refs.length > 0))
              ? ['approve' as const]
              : []),
            'request_changes',
            'reject',
            ...(!item.project_deliverable && item.artifact_paths.length ? ['open' as const] : []),
            'later',
          ],
    group_size: 1,
    outcome: item,
  };
}

function fromKnowledge(item: NeedsYouKnowledgeInput, now: number): NeedsYouItem {
  return {
    id: `knowledge:${item.candidateKey ?? item.id}`,
    reason: 'knowledge',
    title: { key: 'ia_inbox_knowledge_title' },
    requester: AGENT,
    ...(item.tenant_slug ? { tenant_slug: item.tenant_slug } : {}),
    ...(item.owner_nhi ? { owner_nhi: item.owner_nhi } : {}),
    ...(item.allowed_audience ? { allowed_audience: item.allowed_audience } : {}),
    ...(item.organization_id ? { organization_id: item.organization_id } : {}),
    ...(item.project_id ? { project_id: item.project_id } : {}),
    ...(item.queued_at ? { waiting_since: item.queued_at } : {}),
    overdue: isOverdue(undefined, item.queued_at, now),
    // A scoped SOP is curated in the knowledge library, not decided here.
    actions: item.learningReviewUrl ? ['open', 'later'] : ['approve', 'reject', 'later'],
    group_size: 1,
    knowledge: item,
  };
}

function fromClarification(item: NeedsYouClarificationInput, now: number): NeedsYouItem {
  return {
    id: `clarification:${item.mission_id}`,
    reason: 'clarification',
    title: text(item.title, 'ia_inbox_clarification_title'),
    requester: AGENT,
    mission_id: item.mission_id,
    ...(item.tenant_slug ? { tenant_slug: item.tenant_slug } : {}),
    ...(item.organization_id ? { organization_id: item.organization_id } : {}),
    ...(item.waiting_since ? { waiting_since: item.waiting_since } : {}),
    overdue: isOverdue(undefined, item.waiting_since, now),
    actions: ['approve', 'reject', 'later'],
    group_size: 1,
    clarification: item,
  };
}

function fromFailure(item: NeedsYouFailureInput, now: number): NeedsYouItem {
  return {
    id: `failure:${item.id}`,
    reason: 'failure',
    title: text(item.title, 'ia_inbox_failure_title'),
    requester: AGENT,
    ...(item.tenant_slug ? { tenant_slug: item.tenant_slug } : {}),
    ...(item.owner_nhi ? { owner_nhi: item.owner_nhi } : {}),
    ...(item.mission_id ? { mission_id: item.mission_id } : {}),
    ...(item.created_at ? { waiting_since: item.created_at } : {}),
    overdue: isOverdue(undefined, item.created_at, now),
    // A notification alone cannot attest the current WorkItem state or who can change it.
    actions: ['later'],
    group_size: 1,
    failure: item,
  };
}

function fromOperatorGate(item: NeedsYouOperatorGateInput, now: number): NeedsYouItem {
  return {
    id: `operator-gate:${item.job_id}`,
    reason: item.status === 'awaiting_confirm' ? 'approval' : 'clarification',
    title: text(item.title, 'ia_inbox_clarification_title'),
    requester: AGENT,
    ...(item.mission_id ? { mission_id: item.mission_id } : {}),
    ...(item.tenant_slug ? { tenant_slug: item.tenant_slug } : {}),
    ...(item.organization_id ? { organization_id: item.organization_id } : {}),
    waiting_since: item.updated_at,
    // An expired pause has waited longer than the job's own patience.
    overdue: item.stale === true || isOverdue(undefined, item.updated_at, now),
    // The gate clears through its own governed path (approval decision,
    // `handoff resume`, `answer`); the queue only points at it.
    actions: ['later'],
    group_size: 1,
    operator_gate: item,
  };
}

function within(allowed: readonly string[] | 'all', value: string | undefined): boolean {
  return allowed === 'all' || !value || allowed.includes(value);
}

/**
 * Viewer re-check plus client narrowing. An item that names a tenant /
 * organization / project outside the viewer is dropped (defense in depth: the
 * readers already admit by scope). A narrowing value keeps only items that
 * name exactly that value; a narrowing value outside the viewer matches
 * nothing, so the client can never widen the result.
 */
export function narrowNeedsYouItem(
  item: Pick<
    NeedsYouItem,
    'tenant_slug' | 'organization_id' | 'project_id' | 'owner_nhi' | 'allowed_audience'
  >,
  viewer: NeedsYouViewerScope,
  narrowing: NeedsYouNarrowing = {}
): boolean {
  if (!admitsScopeAudience(viewer, item)) return false;
  if (
    item.allowed_audience?.length &&
    !item.allowed_audience.some((id) => viewerPersonIds(viewer).includes(id))
  )
    return false;
  if (!within(viewer.organizationIds, item.organization_id)) return false;
  if (!within(viewer.projectIds, item.project_id)) return false;
  if (narrowing.tenant) {
    if (!admitsCustody(viewer, { kind: 'tenant', ref: narrowing.tenant })) return false;
    if (item.tenant_slug !== narrowing.tenant) return false;
  }
  if (narrowing.organization_id) {
    if (!within(viewer.organizationIds, narrowing.organization_id)) return false;
    if (item.organization_id !== narrowing.organization_id) return false;
  }
  if (narrowing.project_id) {
    if (!within(viewer.projectIds, narrowing.project_id)) return false;
    if (item.project_id !== narrowing.project_id) return false;
  }
  return true;
}

const REASON_RANK: Record<NeedsYouReason, number> = {
  approval: 0,
  decision: 1,
  clarification: 2,
  knowledge: 3,
  review: 4,
  failure: 5,
};

/** Overdue first, then reason urgency, then oldest wait first. */
function compareItems(a: NeedsYouItem, b: NeedsYouItem): number {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  const byReason = REASON_RANK[a.reason] - REASON_RANK[b.reason];
  if (byReason) return byReason;
  return String(a.waiting_since ?? '').localeCompare(String(b.waiting_since ?? ''));
}

/** The open, deduplicated, scope-narrowed queue in urgency order. */
export function buildNeedsYouQueue(
  data: NeedsYouSourceData,
  options: { viewer: NeedsYouViewerScope; narrowing?: NeedsYouNarrowing; now?: number }
): NeedsYouItem[] {
  const now = options.now ?? Date.now();
  const keep = (item: NeedsYouItem) => narrowNeedsYouItem(item, options.viewer, options.narrowing);

  // One record read through two views (e.g. the personal aggregate) is one
  // record: dedupe before folding, or it would inflate the group's count.
  const uniqueApprovals = new Map(
    data.approvals.map((item) => [`${item.storage_channel}/${item.id}`, item] as const)
  );
  const approvals = [...uniqueApprovals.values()]
    .filter((item) => approvalOpen(item, now))
    .sort(compareDecisionUrgency)
    .map((item) => fromApproval(item, now))
    .filter(keep);
  const folded = groupByDecision(
    approvals.map((item) => ({ item, brief: item.approval?.brief }))
  ).map(({ lead, others }) =>
    others.length
      ? {
          ...lead.item,
          overdue: lead.item.overdue || others.some(({ item }) => item.overdue),
          group_size: others.length + 1,
          group: others.map(({ item }) => item),
        }
      : lead.item
  );

  const rest = [
    ...data.outcomes
      .filter((item) => OPEN_INBOX_STATUSES.has(String(item.status)))
      .map((item) => fromOutcome(item, now)),
    ...data.knowledge
      .filter((item) => !item.status || item.status === 'queued')
      .map((item) => fromKnowledge(item, now)),
    ...data.clarifications.map((item) => fromClarification(item, now)),
    ...data.failures.map((item) => fromFailure(item, now)),
    ...(data.operator_gates ?? [])
      // A confirm gate's approval is already queued as an approval; one item, not two.
      .filter(
        (gate) =>
          !gate.approval_request_id ||
          !approvals.some((item) => item.approval?.id === gate.approval_request_id)
      )
      .map((item) => fromOperatorGate(item, now)),
  ].filter(keep);

  const seen = new Set<string>();
  return [...folded, ...rest]
    .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
    .sort(compareItems);
}

export function emptyNeedsYouByReason(): NeedsYouByReason {
  return Object.fromEntries(NEEDS_YOU_REASONS.map((reason) => [reason, 0])) as NeedsYouByReason;
}

/**
 * Human-actuation pause kinds that are a sign-in / secure-input the person must
 * provide (the credential-capture gate); every other pause is a handoff.
 */
const CREDENTIAL_PAUSE_KINDS: ReadonlySet<string> = new Set(['secure_input', 'platform_sign_in']);

/**
 * The structured gate kind of one item, from its fields only (APPR-04):
 * a browser-operator confirm → `browser_operator_confirm`; a paused job →
 * `credential_capture` (sign-in / secure-input pause) or `handoff_pending`;
 * an open job question → `human_actuation`; the approval record of a
 * browser-operator confirm (by its channel) → `browser_operator_confirm`; any
 * other approval → `approval_pending`. Other reasons are not gates (`null`).
 */
export function needsYouItemGateKind(
  item: Pick<NeedsYouItem, 'reason' | 'operator_gate' | 'approval'>
): GateNoticeKind | null {
  const gate = item.operator_gate;
  if (gate) {
    if (gate.status === 'awaiting_confirm') return 'browser_operator_confirm';
    if (gate.status === 'question') return 'human_actuation';
    return gate.kind && CREDENTIAL_PAUSE_KINDS.has(gate.kind)
      ? 'credential_capture'
      : 'handoff_pending';
  }
  if (item.reason !== 'approval') return null;
  // The confirm's approval is queued as an ordinary approval (the gate itself
  // is deduped against it); its channel says it is the confirm gate.
  const confirmApproval =
    item.approval?.channel === BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL ||
    item.approval?.storage_channel === BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL;
  return confirmApproval ? 'browser_operator_confirm' : 'approval_pending';
}

/** The summary every count on every surface comes from. */
export function summarizeNeedsYou(items: readonly NeedsYouItem[]): NeedsYouSummary {
  const byReason = emptyNeedsYouByReason();
  const byGateKind: NeedsYouByGateKind = {};
  let overdue = 0;
  let oldest: string | undefined;
  for (const item of items) {
    byReason[item.reason] += 1;
    const gateKind = needsYouItemGateKind(item);
    if (gateKind) byGateKind[gateKind] = (byGateKind[gateKind] ?? 0) + 1;
    if (item.overdue) overdue += 1;
    const waits = [item.waiting_since, ...(item.group ?? []).map((other) => other.waiting_since)];
    for (const since of waits) {
      if (since && Number.isFinite(ms(since)) && (!oldest || ms(since) < ms(oldest)))
        oldest = since;
    }
  }
  return {
    ok: true,
    total: items.length,
    overdue,
    ...(oldest ? { oldestWaitingSince: oldest } : {}),
    byReason,
    ...(Object.keys(byGateKind).length > 0 ? { byGateKind } : {}),
  };
}

export interface NeedsYouPageQuery {
  reason?: NeedsYouReason;
  overdue?: boolean;
  cursor?: string;
  limit?: number;
}

export interface NeedsYouPage {
  ok: true;
  items: NeedsYouItem[];
  /** Open items matching the reason / overdue filters (before paging). */
  total: number;
  nextCursor?: string;
}

export const NEEDS_YOU_DEFAULT_LIMIT = 50;

/** Filters (reason, overdue) then pages with an opaque offset cursor. */
export function pageNeedsYou(
  items: readonly NeedsYouItem[],
  query: NeedsYouPageQuery = {}
): NeedsYouPage {
  const filtered = items.filter(
    (item) => (!query.reason || item.reason === query.reason) && (!query.overdue || item.overdue)
  );
  const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
  const limit = query.limit ?? NEEDS_YOU_DEFAULT_LIMIT;
  const page = filtered.slice(offset, offset + limit);
  const next = offset + page.length;
  return {
    ok: true,
    items: page,
    total: filtered.length,
    ...(next < filtered.length ? { nextCursor: String(next) } : {}),
  };
}

export {
  triageNeedsYouAttention,
  type AttentionBucket,
  type AttentionReasonKey,
  type AttentionTriagePlan,
  type AttentionTriagedItem,
  type TriageNeedsYouOptions,
} from './attention-triage.js';
