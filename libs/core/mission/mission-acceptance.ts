import { auditChain } from '../governance/audit-chain.js';
import type { WorkLaneEvaluation } from '../governance/work-lane.js';
import { emitMissionLifecycleIntentSnapshot } from './mission-intent-delta.js';
import { loadState, saveState } from './mission-state.js';
import type {
  HumanDecidedBy,
  MissionAcceptanceVerdictRecord,
  MissionState,
} from './mission-types.js';

/**
 * Acceptance (harness accountability kernel P3, D3/D5): the requester's own
 * words for "done", and their verdict on what was delivered.
 *
 * - The condition is an Outcome success criterion verified with the existing
 *   `human_acceptance` method. An agreed condition is never replaced here;
 *   changing it goes through the approval-mediated `scope-approve` flow.
 * - The verdict is recorded on the mission (its Result). `silent` is never
 *   recorded by hand: silence is derived, and it is not acceptance.
 * - A verdict carries `decided_by` only when a human member is named; without
 *   one it is `relayed` — an agent reporting what it heard, not a decision.
 */

export const ACCEPTANCE_VERDICTS = [
  'accepted',
  'accepted_with_edits',
  'reworked',
  'rejected',
] as const;
export type AcceptanceVerdict = (typeof ACCEPTANCE_VERDICTS)[number];

export type AcceptanceVerdictRecord = MissionAcceptanceVerdictRecord;

const TERMINAL_STATUSES = new Set(['archived']);

function normalize(text: string | undefined): string {
  return (text ?? '').replace(/\s+/gu, ' ').trim();
}

function loadMission(missionId: string): MissionState {
  const state = loadState(missionId);
  if (!state) throw new Error(`[ACCEPTANCE] Mission ${missionId} was not found.`);
  if (TERMINAL_STATUSES.has(state.status)) {
    throw new Error(`[ACCEPTANCE] Mission ${missionId} is ${state.status}; nothing to accept.`);
  }
  return state;
}

export interface AcceptanceConditionResult {
  mission_id: string;
  condition: string;
  changed: boolean;
}

/** Record the requester's acceptance condition, in their own words. */
export async function recordMissionAcceptanceCondition(input: {
  missionId: string;
  condition: string;
  recordedBy: string;
  decidedBy?: HumanDecidedBy;
  now?: Date;
}): Promise<AcceptanceConditionResult> {
  const missionId = input.missionId.toUpperCase();
  const condition = normalize(input.condition);
  if (!condition) throw new Error('[ACCEPTANCE] An acceptance condition needs words.');
  if (condition.length > 500) {
    throw new Error('[ACCEPTANCE] Keep the acceptance condition to one sentence (500 characters).');
  }
  const state = loadMission(missionId);
  const agreed = normalize(state.intent?.success_condition);
  if (agreed && agreed !== condition) {
    throw new Error(
      `[ACCEPTANCE] Mission ${missionId} already has an agreed acceptance condition ("${agreed}") — it is not replaced here | next: \`pnpm mission scope-approve ${missionId} --success-condition "<new>" --request-approval\``
    );
  }
  const contract = state.outcome_contract;
  const alreadyRecorded =
    contract?.verification_method === 'human_acceptance' &&
    normalize(contract.success_criteria?.[0]) === condition;
  if (alreadyRecorded) return { mission_id: missionId, condition, changed: false };

  const at = (input.now ?? new Date()).toISOString();
  state.intent = { ...(state.intent ?? {}), success_condition: condition };
  if (contract) {
    // Without an agreed condition the criteria were inferred placeholders; the
    // requester's words replace them. With one, keep the rest after it.
    const rest = agreed
      ? (contract.success_criteria ?? []).filter((c) => normalize(c) !== condition)
      : [];
    contract.success_criteria = [condition, ...rest];
    contract.verification_method = 'human_acceptance';
  }
  state.history.push({
    ts: at,
    event: 'ACCEPTANCE_CONDITION',
    note: `Acceptance condition recorded: ${condition}`,
    ...(input.decidedBy ? { decided_by: input.decidedBy } : {}),
  });
  await saveState(missionId, state);
  auditChain.record({
    agentId: input.recordedBy,
    action: 'mission.acceptance_condition',
    operation: `goal:${missionId}`,
    result: 'completed',
    metadata: {
      mission_id: missionId,
      condition,
      ...(input.decidedBy ? { decided_by: input.decidedBy.id } : {}),
    },
  });
  return { mission_id: missionId, condition, changed: true };
}

/** Record the requester's verdict on what was delivered. */
export async function recordMissionAcceptanceVerdict(input: {
  missionId: string;
  verdict: AcceptanceVerdict;
  recordedBy: string;
  decidedBy?: HumanDecidedBy;
  note?: string;
  now?: Date;
}): Promise<AcceptanceVerdictRecord> {
  const missionId = input.missionId.toUpperCase();
  if (!ACCEPTANCE_VERDICTS.includes(input.verdict)) {
    throw new Error(`[ACCEPTANCE] Unknown verdict: ${String(input.verdict)}`);
  }
  const state = loadMission(missionId);
  if (state.outcome_contract?.verification_method !== 'human_acceptance') {
    throw new Error(
      `[ACCEPTANCE] Mission ${missionId} has no acceptance condition in the requester's words — a verdict needs one | next: \`pnpm kyberion goal "<condition>" --mission ${missionId}\``
    );
  }
  const note = normalize(input.note);
  const record: AcceptanceVerdictRecord = {
    verdict: input.verdict,
    at: (input.now ?? new Date()).toISOString(),
    recorded_by: input.recordedBy,
    source: input.decidedBy ? 'human' : 'relayed',
    ...(input.decidedBy ? { decided_by: input.decidedBy } : {}),
    ...(note ? { note } : {}),
  };
  state.acceptance_verdicts = [...(state.acceptance_verdicts ?? []), record];
  state.history.push({
    ts: record.at,
    event: 'ACCEPTANCE_VERDICT',
    note: `Verdict: ${record.verdict} (${record.source})${note ? ` — ${note}` : ''}`,
    ...(input.decidedBy ? { decided_by: input.decidedBy } : {}),
  });
  await saveState(missionId, state);
  auditChain.record({
    agentId: input.recordedBy,
    action: 'mission.acceptance_verdict',
    operation: `done:${missionId}`,
    result: 'completed',
    metadata: {
      mission_id: missionId,
      verdict: record.verdict,
      source: record.source,
      ...(input.decidedBy ? { decided_by: input.decidedBy.id } : {}),
      ...(note ? { note } : {}),
    },
  });
  return record;
}

/**
 * Session-scoped acceptance (light lane, work-lane.ts): with no active mission
 * in the light lane, the condition and the verdict are still recorded — to the
 * audit chain, with no mission id. Same rules as the mission records: a
 * verdict names a human only through `decidedBy` (the CLI honours it only
 * through the host permission dialog), otherwise it is `relayed`; silence is
 * never recorded and never acceptance. The writers take the evaluated lane and
 * refuse outside the light lane, and a verdict needs a condition recorded
 * earlier for the same session (the caller looks it up in the lane window).
 * `hostSession` ties the records to the agent host's session so `explain`
 * can show this session's records.
 */
export const SESSION_ACCEPTANCE_CONDITION_ACTION = 'session.acceptance_condition';
export const SESSION_ACCEPTANCE_VERDICT_ACTION = 'session.acceptance_verdict';

export interface SessionAcceptanceConditionResult {
  scope: 'session';
  condition: string;
  goal?: string;
  changed: true;
}

function assertLightLane(lane: WorkLaneEvaluation): void {
  if (lane.lane !== 'light') {
    throw new Error(
      `[ACCEPTANCE] Session-scoped records exist only in the light lane; this work is in the full lane (${lane.reasons.join(', ')}) | next: start a mission and record it there`
    );
  }
}

export function recordSessionAcceptanceCondition(input: {
  condition: string;
  recordedBy: string;
  lane: WorkLaneEvaluation;
  hostSession?: string;
  goal?: string;
  decidedBy?: HumanDecidedBy;
}): SessionAcceptanceConditionResult {
  assertLightLane(input.lane);
  const condition = normalize(input.condition);
  if (!condition) throw new Error('[ACCEPTANCE] An acceptance condition needs words.');
  if (condition.length > 500) {
    throw new Error('[ACCEPTANCE] Keep the acceptance condition to one sentence (500 characters).');
  }
  const goal = normalize(input.goal);
  if (goal.length > 500) {
    throw new Error('[ACCEPTANCE] Keep the goal to one sentence (500 characters).');
  }
  auditChain.record({
    agentId: input.recordedBy,
    action: SESSION_ACCEPTANCE_CONDITION_ACTION,
    operation: 'goal:session',
    result: 'completed',
    metadata: {
      scope: 'session',
      lane: input.lane.lane,
      ...(input.hostSession ? { host_session: input.hostSession } : {}),
      condition,
      ...(goal ? { goal } : {}),
      source: input.decidedBy ? 'human' : 'relayed',
      ...(input.decidedBy ? { decided_by: input.decidedBy.id } : {}),
    },
  });
  return { scope: 'session', condition, ...(goal ? { goal } : {}), changed: true };
}

export function recordSessionAcceptanceVerdict(input: {
  verdict: AcceptanceVerdict;
  recordedBy: string;
  lane: WorkLaneEvaluation;
  /** The session's acceptance condition recorded earlier in the lane window, if any. */
  sessionCondition: { at: string; condition: string } | null;
  hostSession?: string;
  decidedBy?: HumanDecidedBy;
  note?: string;
  now?: Date;
}): AcceptanceVerdictRecord & { scope: 'session' } {
  assertLightLane(input.lane);
  if (!ACCEPTANCE_VERDICTS.includes(input.verdict)) {
    throw new Error(`[ACCEPTANCE] Unknown verdict: ${String(input.verdict)}`);
  }
  if (!input.sessionCondition) {
    throw new Error(
      `[ACCEPTANCE] This session has no acceptance condition in the requester's words — a verdict needs one | next: \`pnpm kyberion goal "<condition>"\``
    );
  }
  const note = normalize(input.note);
  const record: AcceptanceVerdictRecord = {
    verdict: input.verdict,
    at: (input.now ?? new Date()).toISOString(),
    recorded_by: input.recordedBy,
    source: input.decidedBy ? 'human' : 'relayed',
    ...(input.decidedBy ? { decided_by: input.decidedBy } : {}),
    ...(note ? { note } : {}),
  };
  auditChain.record({
    agentId: input.recordedBy,
    action: SESSION_ACCEPTANCE_VERDICT_ACTION,
    operation: 'done:session',
    result: 'completed',
    metadata: {
      scope: 'session',
      lane: input.lane.lane,
      ...(input.hostSession ? { host_session: input.hostSession } : {}),
      condition: input.sessionCondition.condition,
      verdict: record.verdict,
      source: record.source,
      ...(input.decidedBy ? { decided_by: input.decidedBy.id } : {}),
      ...(note ? { note } : {}),
    },
  });
  return { scope: 'session', ...record };
}

/** The latest verdict, or null when none was recorded. */
export function latestAcceptanceVerdict(
  state: Pick<MissionState, 'acceptance_verdicts'>
): AcceptanceVerdictRecord | null {
  const list = state.acceptance_verdicts ?? [];
  return list.length > 0 ? list[list.length - 1] : null;
}

export interface GoalBaselineResult {
  mission_id: string;
  goal: string;
  changed: boolean;
}

/**
 * Record a mission's first agreed goal (harness accountability kernel P4,
 * D2). A first record is not a change, so — like `mission start --goal` on a
 * planned mission — it needs no approval. An agreed goal is never replaced
 * here; `scope-approve` owns that change. The goal becomes the outcome's
 * requested result and a user-provenance intake snapshot for the drift gate.
 */
export async function recordMissionGoalBaseline(input: {
  missionId: string;
  goal: string;
  recordedBy: string;
  decidedBy?: HumanDecidedBy;
  now?: Date;
}): Promise<GoalBaselineResult> {
  const missionId = input.missionId.toUpperCase();
  const goal = normalize(input.goal);
  if (!goal) throw new Error('[ACCEPTANCE] A goal needs words.');
  if (goal.length > 500) {
    throw new Error('[ACCEPTANCE] Keep the goal to one sentence (500 characters).');
  }
  const state = loadMission(missionId);
  const agreed = normalize(state.intent?.goal_summary);
  if (agreed === goal) return { mission_id: missionId, goal, changed: false };
  if (agreed) {
    throw new Error(
      `[ACCEPTANCE] Mission ${missionId} already has an agreed goal ("${agreed}") — it is not replaced here | next: \`pnpm mission scope-approve ${missionId} --goal "<new>" --request-approval\``
    );
  }
  const at = (input.now ?? new Date()).toISOString();
  state.intent = {
    ...(state.intent ?? {}),
    goal_summary: goal,
    source_text: state.intent?.source_text ?? goal,
  };
  if (state.outcome_contract) state.outcome_contract.requested_result = goal;
  state.history.push({
    ts: at,
    event: 'GOAL_BASELINE',
    note: `First agreed goal recorded: ${goal}`,
    ...(input.decidedBy ? { decided_by: input.decidedBy } : {}),
  });
  await saveState(missionId, state);
  auditChain.record({
    agentId: input.recordedBy,
    action: 'mission.goal_baseline',
    operation: `goal:${missionId}`,
    result: 'completed',
    metadata: {
      mission_id: missionId,
      goal,
      ...(input.decidedBy ? { decided_by: input.decidedBy.id } : {}),
    },
  });
  await emitMissionLifecycleIntentSnapshot({
    missionId,
    stage: 'intake',
    text: goal,
    source: 'user_prompt',
    extraction: 'canonical_only',
    // A first record is not a change: it becomes the drift baseline.
    kind: 'origin',
  });
  return { mission_id: missionId, goal, changed: true };
}
