import { t } from '../localization/t.js';
import type { SupportedLocale } from '../foundation/locale-normalize.js';
import {
  approvalDelegationCommand,
  charterAcceptsDelegation,
  type ApprovalDelegationDemand,
} from './approval-delegation-demand.js';
import { isAgentRelayedCharter } from './relayed-charter-evidence.js';
import {
  evaluateWorkLane,
  type WorkLane,
  type WorkLaneFacts,
  type WorkLaneReason,
} from './work-lane.js';
import type { CharterScope } from '../foundation/charter-scope.js';
import type {
  AcceptanceCandidate,
  AcceptanceCandidateVerdictWord,
} from './acceptance-candidate.js';
import type {
  Charter,
  CharterUsage,
  ExternalEffectClass,
  ExternalEffectPolicy,
  IrreversiblePolicy,
} from './accountability-charter.js';

export { summarizeApprovalDelegationDemand } from './approval-delegation-demand.js';

/**
 * `kyberion now` — the agent's single pre-work call (harness accountability
 * kernel, D1/D2): who is responsible, what the agent may do right now, the
 * work in progress and its acceptance condition, and the next thing to ask
 * the human for. Pure builder + renderer over facts the caller reads from the
 * existing stores; it never decides anything and never grants authority.
 *
 * Mode follows D2: a halt or a standing tripwire stops work; otherwise an
 * in-force charter means `chartered`, and no charter or no onboarded identity
 * means `safe` (reads, reversible changes, no external effects, zero spend).
 *
 * Lane (work-lane.ts) says how much ceremony the work needs: `light` (public
 * tier, narrow person charter, nothing escalated) means accumulation triggers
 * alone do not ask for a mission; `full` keeps the mission gate. Without lane
 * facts the lane is `full`.
 */

export type OperatorNowMode = 'chartered' | 'safe' | 'halted';

export type OperatorNowModeReason =
  'operations_halted' | 'tripwire' | 'charter_in_force' | 'no_charter' | 'not_onboarded';

export type OperatorNowNextAction =
  | { kind: 'clear_halt' }
  | { kind: 'onboard' }
  | { kind: 'propose_charter' }
  | { kind: 'await_charter_signature'; scope: string }
  /** A pending draft failed the proposal-store check; it cannot be signed. */
  | { kind: 'redraft_charter'; scope: string; reason: string }
  | {
      kind: 'delegate_repeated_approval';
      operation_id: string;
      requests: number;
      /** Existing command that drafts the delegation; the human still signs. */
      command: string;
    }
  /**
   * The person's prompt stated a condition or verdict (conversational capture,
   * acceptance-candidate.ts): ask them once to confirm it. A candidate records
   * nothing until `goal|done --confirm-candidate <id>`.
   */
  | {
      kind: 'confirm_acceptance_candidate';
      candidate_id: string;
      candidate_kind: 'condition' | 'verdict';
      /** The condition text; null for a verdict or when withheld (non-public target). */
      text: string | null;
      verdict: AcceptanceCandidateVerdictWord | null;
      /** Null for a session-scoped candidate (light lane, no mission). */
      mission_id: string | null;
    }
  | { kind: 'ask_acceptance_condition'; mission_id: string }
  | { kind: 'ask_verdict'; mission_id: string }
  | { kind: 'proceed' };

export interface OperatorNowCharterSource {
  charter: Charter;
  usage: CharterUsage;
}

export interface OperatorNowMissionSource {
  mission_id: string;
  requested_result?: string;
  success_criteria: string[];
  verification_method?: string;
  status?: string;
  /** Latest recorded verdict (`mission-acceptance.ts`), if any. */
  verdict?: { verdict: string; source: 'human' | 'relayed'; at: string } | null;
  /** Timestamp of the mission's latest history event. */
  last_event_at?: string;
}

/** Delivered work waiting this long without a verdict is shown as `silent` (D3). */
export const ACCEPTANCE_SILENCE_MS = 72 * 60 * 60 * 1000;

/** Mission statuses in which the work has been handed over for acceptance. */
export const DELIVERED_MISSION_STATUSES: ReadonlySet<string> = new Set([
  'validating',
  'distilling',
  'completed',
]);

export type OperatorVerdictState =
  'accepted' | 'accepted_with_edits' | 'reworked' | 'rejected' | 'awaiting' | 'silent' | null;

/**
 * The verdict as the human should read it: the latest recorded verdict, or —
 * for delivered work checked by the requester — `awaiting`, turning `silent`
 * after ACCEPTANCE_SILENCE_MS. Silence is reported, never read as acceptance.
 */
export function deriveVerdictState(
  source: Pick<
    OperatorNowMissionSource,
    'verdict' | 'status' | 'verification_method' | 'last_event_at'
  >,
  now: Date
): OperatorVerdictState {
  if (source.verdict) return source.verdict.verdict as OperatorVerdictState;
  if (source.verification_method !== 'human_acceptance') return null;
  if (!source.status || !DELIVERED_MISSION_STATUSES.has(source.status)) return null;
  const since = source.last_event_at ? Date.parse(source.last_event_at) : NaN;
  return Number.isFinite(since) && now.getTime() - since >= ACCEPTANCE_SILENCE_MS
    ? 'silent'
    : 'awaiting';
}

export interface OperatorNowSources {
  now: Date;
  /** Onboarded identity display name; null when onboarding has not run. */
  identity_name: string | null;
  operations_halted: boolean;
  charters: OperatorNowCharterSource[];
  missions: OperatorNowMissionSource[];
  /** A charter draft waiting for the accountable human (`kyberion charter propose`). */
  pending_charter_proposal?: { scope: string; proposed_at: string } | null;
  /** A draft the proposal-store check refused (`[CHARTER_PROPOSAL_TAMPERED]` / `_UNVERIFIABLE`). */
  refused_charter_proposal?: { scope: string; reason: string } | null;
  /** Approvals asked for repeatedly that a charter could cover. */
  delegation_demand?: ApprovalDelegationDemand[];
  /** Repository-relative active profile directory, for printed commands. */
  profile_dir?: string;
  /** Facts for the work lane; absent or null means the lane is `full`. */
  lane_facts?: WorkLaneFacts | null;
  /** Pending acceptance candidates of this host session (oldest first); the newest confirmable one is asked. */
  acceptance_candidates?: AcceptanceCandidate[];
  /** This host session has a session-scoped acceptance condition (light lane, no mission). */
  session_condition_recorded?: boolean;
  /**
   * Past lessons prompt-time recall showed this host session that a person has
   * not resolved yet (host-session-lessons.ts `pendingLessonsHint`; read-only).
   */
  session_lessons_shown?: number;
}

/** What `--confirm-candidate` checks on a mission (shared with the CLI). */
export interface CandidateMissionFacts {
  status: string | null;
  human_acceptance: boolean;
  /** The agreed condition in the requester's words, if any. */
  agreed_condition: string | null;
  verdict: OperatorVerdictState;
}

/**
 * Whether a candidate can be confirmed on its mission: a condition while the
 * mission is in progress (`active`) and has no different agreed condition; a
 * verdict while the mission, checked by `human_acceptance`, waits for one
 * (delivered, `awaiting` or `silent`). `now` and `goal|done --confirm-candidate`
 * both apply it.
 */
export function candidateMissionRefusal(
  kind: 'condition' | 'verdict',
  text: string | null,
  mission: CandidateMissionFacts | null
):
  | 'mission_not_found'
  | 'not_in_progress'
  | 'agreed_condition_differs'
  | 'no_condition'
  | 'not_awaiting_verdict'
  | null {
  if (!mission) return 'mission_not_found';
  if (kind === 'condition') {
    if (mission.status !== null && mission.status !== 'active') return 'not_in_progress';
    return mission.agreed_condition && text && mission.agreed_condition !== text
      ? 'agreed_condition_differs'
      : null;
  }
  if (!mission.human_acceptance) return 'no_condition';
  return mission.verdict === 'awaiting' || mission.verdict === 'silent'
    ? null
    : 'not_awaiting_verdict';
}

/**
 * Whether `goal|done --confirm-candidate` could record this candidate now; an
 * unconfirmable candidate is not offered and does not hold back `proceed`.
 * A mission candidate follows `candidateMissionRefusal`; a session candidate
 * needs no active mission and the light lane (a verdict also needs a session
 * condition).
 */
function candidateConfirmable(
  candidate: AcceptanceCandidate,
  sources: OperatorNowSources,
  work: readonly OperatorNowWorkView[],
  lane: WorkLane
): boolean {
  if (candidate.status !== 'pending') return false;
  const target = candidate.target;
  if (target.scope === 'mission') {
    const source = sources.missions.find((m) => m.mission_id === target.mission_id);
    const item = work.find((w) => w.mission_id === target.mission_id);
    const facts: CandidateMissionFacts | null =
      source && item
        ? {
            status: source.status ?? null,
            human_acceptance: item.human_acceptance,
            agreed_condition: item.human_acceptance ? (item.acceptance[0] ?? null) : null,
            verdict: item.verdict,
          }
        : null;
    return candidateMissionRefusal(candidate.kind, candidate.text, facts) === null;
  }
  const missionActive = sources.missions.some((m) => !m.status || m.status === 'active');
  if (missionActive || lane !== 'light') return false;
  return candidate.kind === 'verdict' ? sources.session_condition_recorded === true : true;
}

export interface OperatorNowCharterView {
  charter_id: string;
  scope: CharterScope;
  accountable: string;
  expires_at: string;
  money: {
    currency: string;
    per_action: number;
    per_day: number;
    spent_today: number;
    remaining_today: number;
  };
  external_effects: Array<{ effect: ExternalEffectClass; policy: ExternalEffectPolicy }>;
  irreversible: IrreversiblePolicy;
  tripwires_hit: string[];
  /** Agreed in chat through the agent (relayed-charter.ts), not signed on a surface. */
  agent_relayed: boolean;
}

export interface OperatorNowWorkView {
  mission_id: string;
  goal: string | null;
  acceptance: string[];
  /** True only when the criteria are verified by the requester (`human_acceptance`). */
  human_acceptance: boolean;
  verdict: OperatorVerdictState;
  /** `relayed` when no human member was named on the verdict. */
  verdict_source: 'human' | 'relayed' | null;
}

export interface OperatorNowSnapshot {
  generated_at: string;
  responsible: {
    actor: string | null;
    name: string | null;
    basis: 'charter' | 'identity' | 'none';
  };
  mode: OperatorNowMode;
  mode_reason: OperatorNowModeReason;
  /** What the agent may always do without asking, given the mode. */
  baseline: { reads: boolean; reversible_changes: boolean };
  charters: OperatorNowCharterView[];
  work: OperatorNowWorkView[];
  /** How much ceremony the work needs (work-lane.ts). */
  lane: WorkLane;
  /** Why the lane is `full`; empty in the light lane. */
  lane_reasons: WorkLaneReason[];
  next: OperatorNowNextAction[];
  /**
   * Lessons shown in this session while a verdict is pending: the person can
   * confirm which helped together with the verdict (`done --lessons-used`).
   */
  lessons_hint?: { count: number };
}

function charterView(source: OperatorNowCharterSource): OperatorNowCharterView {
  const { charter, usage } = source;
  const money = charter.envelope.money;
  const effects = Object.entries(charter.envelope.external_effects ?? {})
    .filter((entry): entry is [ExternalEffectClass, ExternalEffectPolicy] => {
      const policy = entry[1];
      return policy === 'allow' || policy === 'allow_with_review';
    })
    .map(([effect, policy]) => ({ effect, policy }))
    .sort((a, b) => a.effect.localeCompare(b.effect));
  return {
    charter_id: charter.charter_id,
    scope: charter.scope,
    accountable: charter.accountable.actor,
    expires_at: charter.accountable.expires_at,
    money: {
      currency: money.currency,
      per_action: money.per_action,
      per_day: money.per_day,
      spent_today: usage.spent_today,
      remaining_today: Math.max(0, money.per_day - usage.spent_today),
    },
    external_effects: effects,
    irreversible: charter.envelope.irreversible,
    tripwires_hit: [...usage.tripwires_hit].sort(),
    agent_relayed: isAgentRelayedCharter(charter),
  };
}

function workView(source: OperatorNowMissionSource, now: Date): OperatorNowWorkView {
  const goal = source.requested_result?.trim() || null;
  return {
    mission_id: source.mission_id,
    goal,
    acceptance: source.success_criteria.map((c) => c.trim()).filter(Boolean),
    human_acceptance: source.verification_method === 'human_acceptance',
    verdict: deriveVerdictState(source, now),
    verdict_source: source.verdict?.source ?? null,
  };
}

export function buildOperatorNow(sources: OperatorNowSources): OperatorNowSnapshot {
  const charters = sources.charters.map(charterView).sort((a, b) =>
    // Person scope first: it is the operator's own standing declaration.
    a.scope.kind === b.scope.kind
      ? a.charter_id.localeCompare(b.charter_id)
      : a.scope.kind === 'person'
        ? -1
        : b.scope.kind === 'person'
          ? 1
          : a.scope.kind.localeCompare(b.scope.kind)
  );
  const work = sources.missions
    .map((m) => workView(m, sources.now))
    .sort((a, b) => a.mission_id.localeCompare(b.mission_id));

  const tripwire = charters.some((c) => c.tripwires_hit.length > 0);
  let mode: OperatorNowMode;
  let modeReason: OperatorNowModeReason;
  if (sources.operations_halted) {
    mode = 'halted';
    modeReason = 'operations_halted';
  } else if (tripwire) {
    mode = 'halted';
    modeReason = 'tripwire';
  } else if (charters.length > 0) {
    mode = 'chartered';
    modeReason = 'charter_in_force';
  } else if (!sources.identity_name) {
    mode = 'safe';
    modeReason = 'not_onboarded';
  } else {
    mode = 'safe';
    modeReason = 'no_charter';
  }

  const primary = charters[0];
  const responsible: OperatorNowSnapshot['responsible'] = primary
    ? { actor: primary.accountable, name: sources.identity_name, basis: 'charter' }
    : sources.identity_name
      ? { actor: null, name: sources.identity_name, basis: 'identity' }
      : { actor: null, name: null, basis: 'none' };

  const next: OperatorNowNextAction[] = [];
  if (mode === 'halted') next.push({ kind: 'clear_halt' });
  if (modeReason === 'not_onboarded') next.push({ kind: 'onboard' });
  const refused = sources.refused_charter_proposal;
  if (charters.length === 0) {
    next.push(
      sources.pending_charter_proposal
        ? { kind: 'await_charter_signature', scope: sources.pending_charter_proposal.scope }
        : refused
          ? { kind: 'redraft_charter', scope: refused.scope, reason: refused.reason }
          : { kind: 'propose_charter' }
    );
  } else if (refused) {
    next.push({ kind: 'redraft_charter', scope: refused.scope, reason: refused.reason });
  }
  // A personal charter that can be amended exists and the same delegable approval
  // keeps coming back. Not while halted or while a draft is waiting for a signature.
  if (
    mode === 'chartered' &&
    !sources.pending_charter_proposal &&
    sources.charters.some(({ charter }) => charterAcceptsDelegation(charter))
  ) {
    for (const demand of sources.delegation_demand ?? []) {
      next.push({
        kind: 'delegate_repeated_approval',
        operation_id: demand.grant.operation_id,
        requests: demand.requests,
        command: approvalDelegationCommand(demand, sources.now, sources.profile_dir),
      });
    }
  }
  // A captured candidate is the one question to ask: it replaces the generic
  // acceptance/verdict question for the same target.
  const lane = evaluateWorkLane(sources.lane_facts);
  // The newest candidate the person can actually confirm; others are not asked.
  const candidate =
    [...(sources.acceptance_candidates ?? [])]
      .reverse()
      .find((c) => candidateConfirmable(c, sources, work, lane.lane)) ?? null;
  const candidateMission =
    candidate && candidate.target.scope === 'mission' ? candidate.target.mission_id : null;
  if (candidate)
    next.push({
      kind: 'confirm_acceptance_candidate',
      candidate_id: candidate.id,
      candidate_kind: candidate.kind,
      text: candidate.text,
      verdict: candidate.verdict,
      mission_id: candidateMission,
    });
  for (const item of work) {
    if (item.mission_id === candidateMission) continue;
    if (!item.human_acceptance)
      next.push({ kind: 'ask_acceptance_condition', mission_id: item.mission_id });
    else if (item.verdict === 'awaiting' || item.verdict === 'silent')
      next.push({ kind: 'ask_verdict', mission_id: item.mission_id });
  }
  // Light lane: proceed without a mission, unless the human still has to be
  // asked for an acceptance condition, a verdict or a candidate's confirmation.
  const asksHuman = next.some(
    (n) =>
      n.kind === 'ask_acceptance_condition' ||
      n.kind === 'ask_verdict' ||
      n.kind === 'confirm_acceptance_candidate'
  );
  if (next.length === 0 || (lane.lane === 'light' && !asksHuman)) next.push({ kind: 'proceed' });
  // A verdict is pending: asked for a mission, captured as a candidate, or a
  // light-lane session condition waits for one.
  const verdictPending =
    next.some(
      (n) =>
        n.kind === 'ask_verdict' ||
        (n.kind === 'confirm_acceptance_candidate' && n.candidate_kind === 'verdict')
    ) ||
    (lane.lane === 'light' && work.length === 0 && sources.session_condition_recorded === true);
  const lessonsShown = sources.session_lessons_shown ?? 0;

  return {
    generated_at: sources.now.toISOString(),
    responsible,
    mode,
    mode_reason: modeReason,
    baseline: { reads: true, reversible_changes: mode !== 'halted' },
    charters,
    work,
    lane: lane.lane,
    lane_reasons: lane.reasons,
    next,
    ...(verdictPending && lessonsShown > 0 ? { lessons_hint: { count: lessonsShown } } : {}),
  };
}

/** One line on the work lane, with the reasons in plain words when it is full. */
export function renderLaneLine(
  lane: WorkLane,
  reasons: readonly WorkLaneReason[],
  locale: SupportedLocale
): string {
  if (lane === 'light') return t('cli:now_lane_light', undefined, locale);
  const words = reasons.map((reason) => t(`cli:now_lane_reason_${reason}`, undefined, locale));
  return t('cli:now_lane_full', { reasons: words.join(', ') }, locale);
}

function scopeLabel(scope: CharterScope, locale: SupportedLocale): string {
  switch (scope.kind) {
    case 'person':
      return t('cli:now_scope_person', undefined, locale);
    case 'organization':
      return t('cli:now_scope_organization', { tenant: scope.tenant_slug }, locale);
    case 'run_manifest':
      return t('cli:now_scope_run_manifest', { tenant: scope.tenant_slug }, locale);
  }
}

function modeLine(snapshot: OperatorNowSnapshot, locale: SupportedLocale): string {
  switch (snapshot.mode_reason) {
    case 'operations_halted':
      return t('cli:now_mode_halted_operations', undefined, locale);
    case 'tripwire':
      return t('cli:now_mode_halted_tripwire', undefined, locale);
    case 'charter_in_force':
      return t('cli:now_mode_chartered', undefined, locale);
    case 'no_charter':
    case 'not_onboarded':
      return t('cli:now_mode_safe', undefined, locale);
  }
}

const CANDIDATE_VERDICT_KEYS = {
  ok: 'cli:verdict_accepted',
  tweak: 'cli:verdict_accepted_with_edits',
  redo: 'cli:verdict_reworked',
  no: 'cli:verdict_rejected',
} as const;

/** The one confirmation question for a captured candidate, with both answers as commands. */
function confirmCandidateLine(
  action: Extract<OperatorNowNextAction, { kind: 'confirm_acceptance_candidate' }>,
  locale: SupportedLocale
): string {
  const target = action.mission_id
    ? t('cli:now_candidate_target_mission', { mission: action.mission_id }, locale)
    : t('cli:now_candidate_target_session', undefined, locale);
  const params = { id: action.candidate_id, target };
  if (action.candidate_kind === 'verdict' && action.verdict)
    return t(
      'cli:now_next_confirm_candidate_verdict',
      { ...params, verdict: t(CANDIDATE_VERDICT_KEYS[action.verdict], undefined, locale) },
      locale
    );
  return action.text
    ? t('cli:now_next_confirm_candidate_condition', { ...params, text: action.text }, locale)
    : t('cli:now_next_confirm_candidate_withheld', params, locale);
}

function nextLine(action: OperatorNowNextAction, locale: SupportedLocale): string {
  switch (action.kind) {
    case 'clear_halt':
      return t('cli:now_next_clear_halt', undefined, locale);
    case 'onboard':
      return t('cli:now_next_onboard', undefined, locale);
    case 'propose_charter':
      return t('cli:now_next_propose_charter', undefined, locale);
    case 'await_charter_signature':
      return t(
        'cli:now_next_await_charter',
        {
          scope:
            action.scope === 'person'
              ? t('cli:now_scope_person', undefined, locale)
              : t('cli:now_scope_organization', { tenant: action.scope }, locale),
        },
        locale
      );
    case 'redraft_charter':
      return t(
        'cli:now_next_redraft_charter',
        {
          scope:
            action.scope === 'person'
              ? t('cli:now_scope_person', undefined, locale)
              : t('cli:now_scope_organization', { tenant: action.scope }, locale),
          reason: action.reason,
        },
        locale
      );
    case 'delegate_repeated_approval':
      return t(
        'cli:now_next_delegate_repeated',
        {
          operation: action.operation_id,
          requests: String(action.requests),
          command: action.command,
        },
        locale
      );
    case 'confirm_acceptance_candidate':
      return confirmCandidateLine(action, locale);
    case 'ask_acceptance_condition':
      return t('cli:now_next_ask_acceptance', { mission: action.mission_id }, locale);
    case 'ask_verdict':
      return t('cli:now_next_ask_verdict', { mission: action.mission_id }, locale);
    case 'proceed':
      return t('cli:now_next_proceed', undefined, locale);
  }
}

const VERDICT_KEYS = {
  accepted: 'cli:verdict_accepted',
  accepted_with_edits: 'cli:verdict_accepted_with_edits',
  reworked: 'cli:verdict_reworked',
  rejected: 'cli:verdict_rejected',
  awaiting: 'cli:verdict_awaiting',
  silent: 'cli:verdict_silent',
} as const;

/** One indented line for a work item's verdict, or null when there is none to show. */
export function renderVerdictLine(
  verdict: OperatorVerdictState,
  source: 'human' | 'relayed' | null,
  locale: SupportedLocale
): string | null {
  if (!verdict) return null;
  const label = t(VERDICT_KEYS[verdict], undefined, locale);
  return source === 'relayed'
    ? t('cli:now_verdict_relayed', { verdict: label }, locale)
    : t('cli:now_verdict', { verdict: label }, locale);
}

/** Short plain text for the human who typed `kyberion now` (D1). */
export function renderOperatorNowText(
  snapshot: OperatorNowSnapshot,
  options: { locale?: SupportedLocale } = {}
): string {
  const locale = options.locale ?? 'en';
  const lines: string[] = [
    t('cli:now_title', { time: snapshot.generated_at.slice(0, 16).replace('T', ' ') }, locale),
  ];

  const who = snapshot.responsible;
  lines.push(
    who.basis === 'charter'
      ? t('cli:now_responsible_charter', { actor: who.actor ?? '', name: who.name ?? '' }, locale)
      : who.basis === 'identity'
        ? t('cli:now_responsible_identity', { name: who.name ?? '' }, locale)
        : t('cli:now_responsible_none', undefined, locale)
  );
  lines.push(modeLine(snapshot, locale));
  lines.push(renderLaneLine(snapshot.lane, snapshot.lane_reasons, locale));

  if (snapshot.charters.length === 0) {
    lines.push(t('cli:now_charters_none', undefined, locale));
  }
  for (const c of snapshot.charters) {
    const effects =
      c.external_effects.length > 0
        ? c.external_effects.map((e) => e.effect).join(', ')
        : t('cli:now_effects_none', undefined, locale);
    lines.push(
      t(
        'cli:now_charter_line',
        {
          charter: c.charter_id,
          scope: scopeLabel(c.scope, locale),
          expires: c.expires_at.slice(0, 10),
          remaining: String(c.money.remaining_today),
          per_day: String(c.money.per_day),
          currency: c.money.currency,
          effects,
          irreversible: c.irreversible,
        },
        locale
      )
    );
    if (c.agent_relayed) lines.push(t('cli:now_charter_relayed', undefined, locale));
    if (c.tripwires_hit.length > 0) {
      lines.push(t('cli:now_charter_tripwires', { items: c.tripwires_hit.join(', ') }, locale));
    }
  }

  if (snapshot.work.length === 0) {
    lines.push(t('cli:now_work_none', undefined, locale));
  }
  for (const w of snapshot.work) {
    lines.push(t('cli:now_work_line', { mission: w.mission_id }, locale));
    if (w.goal) lines.push(t('cli:now_work_goal', { goal: w.goal }, locale));
    if (w.acceptance.length === 0) {
      lines.push(t('cli:now_acceptance_missing', undefined, locale));
    } else {
      const key = w.human_acceptance
        ? 'cli:now_acceptance_human'
        : 'cli:now_acceptance_unconfirmed';
      lines.push(t(key, { criteria: w.acceptance.join(' / ') }, locale));
    }
    const verdictLine = renderVerdictLine(w.verdict, w.verdict_source, locale);
    if (verdictLine) lines.push(verdictLine);
  }

  lines.push(t('cli:now_next_title', undefined, locale));
  for (const action of snapshot.next) lines.push(`  - ${nextLine(action, locale)}`);
  if (snapshot.lessons_hint)
    lines.push(t('cli:now_lessons_hint', { count: String(snapshot.lessons_hint.count) }, locale));
  return lines.join('\n');
}
