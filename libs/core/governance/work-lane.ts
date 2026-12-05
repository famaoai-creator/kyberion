import type { Charter } from './accountability-charter.js';
import { KNOWLEDGE_TIERS, type KnowledgeTier } from '../foundation/knowledge-tier.js';
import { isAgentRelayedCharter } from './relayed-charter-evidence.js';

/**
 * Work lane — how much ceremony the current work needs (harness
 * accountability kernel, D2 extended). A projection over facts that already
 * exist (person charter, tenant binding, active missions, audit chain); it is
 * not a new authority and grants nothing.
 *
 * `light` holds only when every one of these is true:
 *  - the work is public tier: no tenant is bound (environment, persisted
 *    scope or execution scope), the process tier is public, and no active
 *    mission is confidential/personal tier, tenant-bound or unreadable;
 *  - a person-scope charter signed on a surface (not agent-relayed) is in
 *    force whose envelope is the narrow one (`narrowEnvelopeReasons`) and none
 *    of its tripwires has been hit;
 *  - no mandatory work-scope trigger applies (when the caller knows the work);
 *  - nothing escalated in the current window (see `classifyLaneEscalation`).
 *
 * Responsibility comes from the charter, never from the login or the absence
 * of another registered person (actor-identity-and-responsibility-model.md).
 * In the light lane accumulation triggers alone do not promote the work to a
 * mission (work-scope-policy.json `light-lane-accumulation-pass-through`);
 * mandatory triggers, the catalog floor and `goal`/`done` still apply.
 */

export type WorkLane = 'light' | 'full';

export const WORK_LANE_REASONS = [
  'lane_facts_unavailable',
  'operations_halted',
  'tenant_selected',
  'non_public_tier',
  'active_non_public_mission',
  'no_person_charter',
  'charter_agent_relayed',
  'charter_allows_external_effects',
  'charter_allows_spend',
  'charter_allows_irreversible',
  'charter_non_public_data',
  'charter_supersedes_decision_rights',
  'charter_delegates_decisions',
  'charter_tripwire_hit',
  'mandatory_trigger',
  'escalated_tier_write',
  'escalated_egress_request',
  'escalated_approval_request',
] as const;
export type WorkLaneReason = (typeof WORK_LANE_REASONS)[number];

export type WorkLaneEscalationKind = 'tier_write' | 'egress_request' | 'approval_request';

export interface WorkLaneEscalation {
  kind: WorkLaneEscalationKind;
  at: string;
  action: string;
}

export interface WorkLaneMission {
  mission_id: string;
  /** Anything but `public` (including unknown) counts as non-public. */
  tier?: string;
  tenant_slug?: string;
}

/** The decision-vocabulary facts the narrow check reads (charter-decision-vocabulary.json). */
export interface WorkLaneDecisionClass {
  decision_type: string;
  action_class: string;
  reversible: boolean;
}

export interface WorkLanePersonCharter {
  charter: Charter;
  tripwires_hit: string[];
}

export interface WorkLaneFacts {
  operations_halted: boolean;
  /** A tenant is bound (KYBERION_TENANT, the persisted scope or the execution scope), valid or not. */
  tenant_selected: boolean;
  /** The process tier (KYBERION_TIER) is set and is not `public`. */
  non_public_tier?: boolean;
  active_missions: WorkLaneMission[];
  /** Person-scope charters in force. Organization/run-manifest charters do not count. */
  person_charters: WorkLanePersonCharter[];
  /** Decision vocabulary; without it any delegated decision makes the envelope wide. */
  decision_vocabulary?: WorkLaneDecisionClass[];
  /** Mandatory work-scope triggers of the work at hand, when the caller knows them. */
  mandatory_triggers?: string[];
  /** Escalations recorded since `workLaneWindowStart`. */
  escalations: WorkLaneEscalation[];
}

export interface WorkLaneEvaluation {
  lane: WorkLane;
  /** Why the lane is `full` (empty when `light`), in WORK_LANE_REASONS order. */
  reasons: WorkLaneReason[];
}

/** How far back an escalation keeps the lane full when no newer charter was signed. */
export const WORK_LANE_ESCALATION_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Person charters signed by the human on a surface; agent-relayed ones never count. */
export function surfaceSignedCharters<T extends { charter: Charter }>(charters: readonly T[]): T[] {
  return charters.filter(({ charter }) => !isAgentRelayedCharter(charter));
}

/**
 * The escalation window starts at the latest surface-signed person-charter
 * signature, but never more than WORK_LANE_ESCALATION_LOOKBACK_MS ago: a fresh
 * signature is the human's own act and opens a new window; otherwise the last
 * day counts. An agent-relayed charter never opens or resets the window.
 */
export function workLaneWindowStart(charters: readonly Charter[], now: Date): Date {
  const floor = now.getTime() - WORK_LANE_ESCALATION_LOOKBACK_MS;
  const signed = charters
    .filter((charter) => !isAgentRelayedCharter(charter))
    .map((charter) => Date.parse(charter.accountable.accepted_at))
    .filter((ms) => Number.isFinite(ms));
  return new Date(Math.max(floor, ...signed));
}

/** The subset of an audit entry the classifier reads. */
export interface WorkLaneAuditEntry {
  timestamp: string;
  agentId: string;
  action: string;
  operation: string;
  result: string;
  reason?: string;
  tenantSlug?: string;
  metadata?: Record<string, unknown>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(hostname: unknown): boolean {
  if (typeof hostname !== 'string' || !hostname) return false;
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost') || isIpv4Loopback(host);
}

/** A dotted-quad IPv4 literal in 127.0.0.0/8 (not a name such as `127.example.com`). */
function isIpv4Loopback(host: string): boolean {
  const octets = host.split('.');
  return (
    octets.length === 4 &&
    octets.every((o) => /^\d{1,3}$/u.test(o) && Number(o) <= 255) &&
    octets[0] === '127'
  );
}

/** The only approval-gate outcome that is not an escalation: nothing needed approval. */
const NO_APPROVAL_NEEDED_REASON = 'No approval required by policy';

/**
 * Which escalation, if any, one audit entry records. Fail closed: anything
 * that reached outside or went through an approval path counts.
 *  - `tier_write` — a tier-guard tenant-scope denial or brokered cross-tenant
 *    access, a denied file write (`policy_violation` on `file_write`), or any
 *    entry bound to a tenant (confidential work happened in the window);
 *  - `egress_request` — any outbound request to a non-loopback host, whatever
 *    its result (blocked, warned or completed);
 *  - `approval_request` — any approval-gate decision other than "no approval
 *    required": a hold for a human, an existing or session-cached approval,
 *    a charter or decision-rights admission, or a veto window that elapsed.
 */
export function classifyLaneEscalation(entry: WorkLaneAuditEntry): WorkLaneEscalationKind | null {
  if (entry.tenantSlug) return 'tier_write';
  if (
    entry.action === 'tenant.scope_violation' ||
    entry.action === 'tenant.broker_access' ||
    (entry.action === 'policy_violation' && entry.operation === 'file_write')
  )
    return 'tier_write';
  if (entry.action === 'egress_request' && !isLoopbackHost(entry.metadata?.hostname))
    return 'egress_request';
  if (
    entry.action === 'approval_gate' &&
    !(
      entry.result === 'allowed' &&
      entry.reason === NO_APPROVAL_NEEDED_REASON &&
      // A HOTL profile demotion records the same reason with a profile tier: it escalates.
      entry.metadata?.profileTier === undefined
    )
  )
    return 'approval_request';
  return null;
}

/** Configured mission roots (mission-management-config.json `directories`), repo-relative. */
export interface WorkLaneMissionDirectories {
  personal?: string;
  confidential?: string;
  public?: string;
  archive?: string;
}

/** `value` without trailing `/`, in linear time (no backtracking regex on caller paths). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/**
 * The tier of the configured mission root a repo-relative mission path lives
 * under, `archive` for the archive root, or `unknown` for any other path
 * (which the lane treats as non-public).
 */
export function missionDirectoryTier(
  relativePath: string,
  directories: WorkLaneMissionDirectories
): KnowledgeTier | 'archive' | 'unknown' {
  const rel = trimTrailingSlashes(relativePath.replace(/\\/gu, '/'));
  const under = (root: string | undefined) => {
    const r = root === undefined ? undefined : trimTrailingSlashes(root);
    return Boolean(r) && (rel === r || rel.startsWith(`${r}/`));
  };
  if (under(directories.archive)) return 'archive';
  // Configured roots are disjoint, so the tier order does not matter.
  for (const tier of KNOWLEDGE_TIERS) if (under(directories[tier])) return tier;
  return 'unknown';
}

/** What the reader knows about one mission state. */
export interface WorkLaneMissionState {
  status?: string;
  tier?: string;
  tenant_slug?: string;
}

/**
 * Missions that keep the lane full: active ones that are not public by state
 * or by the configured root they live under, the mission MISSION_ID binds
 * when it is not public, and — failing closed — any mission whose state
 * cannot be read outside the public root, or that lives outside every
 * configured root. Archived missions are skipped.
 */
export function collectLaneMissions(
  missions: ReadonlyArray<{ missionId: string; relativePath: string }>,
  directories: WorkLaneMissionDirectories,
  readState: (missionId: string) => WorkLaneMissionState | null,
  boundMissionId?: string
): WorkLaneMission[] {
  const out: WorkLaneMission[] = [];
  let boundSeen = false;
  for (const { missionId, relativePath } of missions) {
    const rootTier = missionDirectoryTier(relativePath, directories);
    if (rootTier === 'archive') continue;
    const bound = boundMissionId !== undefined && missionId === boundMissionId;
    if (bound) boundSeen = true;
    let state: WorkLaneMissionState | null;
    try {
      state = readState(missionId);
    } catch {
      out.push({ mission_id: missionId, tier: rootTier === 'public' ? 'unknown' : rootTier });
      continue;
    }
    if (!state) {
      if (rootTier !== 'public' || bound) out.push({ mission_id: missionId, tier: rootTier });
      continue;
    }
    if (state.status !== 'active' && !bound) continue;
    out.push({
      mission_id: missionId,
      tier: rootTier === 'public' ? state.tier : rootTier,
      ...(state.tenant_slug ? { tenant_slug: state.tenant_slug } : {}),
    });
  }
  // MISSION_ID names a mission we cannot find: unknown, so not public.
  if (boundMissionId !== undefined && !boundSeen)
    out.push({ mission_id: boundMissionId, tier: 'unknown' });
  return out;
}

/** Escalations among the entries at or after `since`. */
export function collectLaneEscalations(
  entries: readonly WorkLaneAuditEntry[],
  since: Date
): WorkLaneEscalation[] {
  const out: WorkLaneEscalation[] = [];
  for (const entry of entries) {
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at) || at < since.getTime()) continue;
    const kind = classifyLaneEscalation(entry);
    if (kind) out.push({ kind, at: entry.timestamp, action: entry.action });
  }
  return out;
}

const granted = (policy: unknown) => policy === 'allow' || policy === 'allow_with_review';

/**
 * Why a charter's envelope is not the narrow one (empty when it is): no
 * external effect, external or manifest operation, or outside information
 * flow; zero spend per action and per day; no irreversible action (`allow`,
 * or `named_actions_only` that names one); public data only; no override of
 * the decision-rights matrix; delegated decisions only for reversible
 * internal decision types known to the vocabulary.
 */
export function narrowEnvelopeReasons(
  charter: Charter,
  vocabulary?: readonly WorkLaneDecisionClass[]
): WorkLaneReason[] {
  const envelope = charter.envelope;
  const reasons: WorkLaneReason[] = [];
  const flow = envelope.information_flow;
  if (
    Object.values(envelope.external_effects ?? {}).some(granted) ||
    (envelope.external_operations ?? []).length > 0 ||
    (envelope.manifest_operations ?? []).length > 0 ||
    (flow !== undefined &&
      ((flow.recipient_classes ?? []).length > 0 || (flow.processor_ids ?? []).length > 0))
  )
    reasons.push('charter_allows_external_effects');
  const money = envelope.money;
  if (!(money && money.per_action === 0 && money.per_day === 0))
    reasons.push('charter_allows_spend');
  if (
    envelope.irreversible === 'allow' ||
    (envelope.irreversible === 'named_actions_only' &&
      (envelope.irreversible_named_actions ?? []).length > 0)
  )
    reasons.push('charter_allows_irreversible');
  const tiers = [...(envelope.data_tier?.read ?? []), ...(envelope.data_tier?.write ?? [])];
  if (tiers.some((tier) => tier !== 'public')) reasons.push('charter_non_public_data');
  if (envelope.supersedes_decision_rights === true)
    reasons.push('charter_supersedes_decision_rights');
  const delegated = Object.entries(envelope.delegated_decisions ?? {}).filter(([, policy]) =>
    granted(policy)
  );
  if (
    delegated.some(([type]) => {
      const entry = vocabulary?.find((d) => d.decision_type === type);
      return !entry || entry.action_class !== 'internal_decision' || !entry.reversible;
    })
  )
    reasons.push('charter_delegates_decisions');
  return reasons;
}

const ESCALATION_REASON: Record<WorkLaneEscalationKind, WorkLaneReason> = {
  tier_write: 'escalated_tier_write',
  egress_request: 'escalated_egress_request',
  approval_request: 'escalated_approval_request',
};

/** Pure lane decision. Missing facts mean `full` (fail closed). */
export function evaluateWorkLane(facts: WorkLaneFacts | null | undefined): WorkLaneEvaluation {
  if (!facts) return { lane: 'full', reasons: ['lane_facts_unavailable'] };
  const found = new Set<WorkLaneReason>();
  if (facts.operations_halted) found.add('operations_halted');
  if (facts.tenant_selected) found.add('tenant_selected');
  if (facts.non_public_tier) found.add('non_public_tier');
  if (facts.active_missions.some((m) => Boolean(m.tenant_slug) || m.tier !== 'public'))
    found.add('active_non_public_mission');
  const signed = surfaceSignedCharters(facts.person_charters);
  if (signed.length === 0)
    found.add(facts.person_charters.length > 0 ? 'charter_agent_relayed' : 'no_person_charter');
  for (const { charter, tripwires_hit } of signed) {
    for (const reason of narrowEnvelopeReasons(charter, facts.decision_vocabulary))
      found.add(reason);
    if (tripwires_hit.length > 0) found.add('charter_tripwire_hit');
  }
  if ((facts.mandatory_triggers ?? []).length > 0) found.add('mandatory_trigger');
  for (const escalation of facts.escalations) found.add(ESCALATION_REASON[escalation.kind]);
  const reasons = WORK_LANE_REASONS.filter((reason) => found.has(reason));
  return { lane: reasons.length === 0 ? 'light' : 'full', reasons };
}
