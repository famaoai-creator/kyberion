/**
 * Tool-call repeat governor (KC-01).
 *
 * Detects consecutive executions of the same op with semantically identical
 * arguments and escalates: gentle reminder → detailed warning → dead-end
 * declaration → force stop. Cheap (O(1), no LLM) insurance against runaway
 * loops burning tokens or hammering an actuator with a call that will never
 * start succeeding on its own.
 *
 * Granularity: individual tool/op calls. The mission-item level equivalent is
 * `reasoning-drift-watchdog.ts` (prompt/response signatures); this module is
 * deliberately shaped the same way (pure state advance + encode/hydrate) so a
 * runner can persist both side by side without double bookkeeping.
 */

import { sha256Hex } from '../foundation/hash.js';

export interface ToolCallRepeatGovernorConfig {
  /** Streak length that triggers the first gentle reminder. */
  gentleAt?: number;
  /** Streak length that triggers the detailed warning. */
  detailedAt?: number;
  /** Streak length that declares a dead end. */
  deadEndAt?: number;
  /** Streak length that force-stops the run. */
  forceStopAt?: number;
  /** Additive outcome-cycle bounds; consecutive KC-01 thresholds stay unchanged. */
  cycleMaxPeriod?: number;
  cycleWarnAfter?: number;
  cycleStopAfter?: number;
}

export interface ToolCallRepeatGovernorState {
  streak: number;
  total_calls: number;
  last_signature?: string;
}

export type ToolCallRepeatEscalation = 'none' | 'gentle' | 'detailed' | 'dead_end' | 'force_stop';

export interface ToolCallRepeatDecision {
  state: ToolCallRepeatGovernorState;
  signature: string;
  streak: number;
  /**
   * Set only when a threshold is crossed exactly (not on every call past it),
   * so callers can log/inject without spamming. `force_stop` is the exception:
   * it stays set for every call at or past the force-stop threshold.
   */
  escalation: ToolCallRepeatEscalation;
  /** Human/LLM-facing reminder text for gentle/detailed/dead_end escalations. */
  reminder?: string;
  should_force_stop: boolean;
}

export const TOOL_CALL_REPEAT_ERROR_TAG = '[TOOL_CALL_REPEAT]';

const DEFAULT_CONFIG: Required<ToolCallRepeatGovernorConfig> = {
  gentleAt: 3,
  detailedAt: 5,
  deadEndAt: 8,
  forceStopAt: 12,
  cycleMaxPeriod: 4,
  cycleWarnAfter: 3,
  cycleStopAfter: 5,
};

export interface ToolCallOutcomeState {
  /** Bounded hashes only: no raw tool arguments or output are retained. */
  history: Array<{ signature: string; result_hash: string; repeatable: boolean }>;
}

export interface ToolCallOutcomeDecision {
  state: ToolCallOutcomeState;
  made_progress: boolean;
  should_force_stop: boolean;
  period?: number;
  cycles?: number;
  reminder?: string;
}

export function createToolCallOutcomeState(): ToolCallOutcomeState {
  return { history: [] };
}

/** Observe completed calls; trusted executors, never model input, declare polling/progress. */
export function advanceToolCallOutcomeGovernor(
  state: ToolCallOutcomeState,
  tool: string,
  args: unknown,
  result: {
    resultText: string;
    repeatable?: boolean;
    progress?: boolean;
    externalEffect?: boolean;
  },
  config: ToolCallRepeatGovernorConfig = {}
): ToolCallOutcomeDecision {
  const bounded = (value: number | undefined, fallback: number, max: number) =>
    Number.isFinite(value) && Number(value) >= 2
      ? Math.min(max, Math.floor(Number(value)))
      : fallback;
  const maxPeriod = bounded(config.cycleMaxPeriod, DEFAULT_CONFIG.cycleMaxPeriod, 16);
  const warnAfter = bounded(config.cycleWarnAfter, DEFAULT_CONFIG.cycleWarnAfter, 16);
  const stopAfter = Math.max(
    warnAfter,
    bounded(config.cycleStopAfter, DEFAULT_CONFIG.cycleStopAfter, 32)
  );
  const signature = sha256Hex(buildToolCallSignature(tool, args));
  const result_hash = sha256Hex(result.resultText);
  let previous: ToolCallOutcomeState['history'][number] | undefined;
  for (let index = state.history.length - 1; index >= 0; index--) {
    if (state.history[index].signature === signature) {
      previous = state.history[index];
      break;
    }
  }
  // An external-effect marker only fences rewinds; it does not prove a write
  // changed state (an idempotent/no-op write can still be a repeated cycle).
  const madeProgress =
    result.progress === true || (previous !== undefined && previous.result_hash !== result_hash);
  if (madeProgress)
    return { state: createToolCallOutcomeState(), made_progress: true, should_force_stop: false };
  const history = [
    ...state.history,
    { signature, result_hash, repeatable: result.repeatable === true },
  ].slice(-maxPeriod * stopAfter);
  for (let period = 2; period <= maxPeriod; period++) {
    const tail = history.slice(-period);
    if (
      tail.length < period ||
      tail.every(
        (entry) =>
          entry.signature === tail[0].signature && entry.result_hash === tail[0].result_hash
      )
    )
      continue;
    let cycles = 1;
    while (history.length >= period * (cycles + 1)) {
      const start = history.length - period * (cycles + 1);
      if (
        !Array.from({ length: period }, (_, index) => index).every((index) => {
          const left = history[start + index];
          const right = history[history.length - period + index];
          return left.signature === right.signature && left.result_hash === right.result_hash;
        })
      )
        break;
      cycles++;
    }
    if (cycles < warnAfter || history.slice(-period).every((entry) => entry.repeatable)) continue;
    return {
      state: { history },
      made_progress: false,
      should_force_stop: cycles >= stopAfter,
      period,
      cycles,
      ...(cycles === warnAfter
        ? {
            reminder: `[TOOL_CALL_CYCLE] The same ${period}-call cycle and results repeated ${cycles} times. Inspect the existing results and change the approach.`,
          }
        : {}),
    };
  }
  return {
    state: { history },
    made_progress: result.repeatable === true,
    should_force_stop: false,
  };
}

export function createToolCallRepeatGovernorState(): ToolCallRepeatGovernorState {
  return { streak: 0, total_calls: 0 };
}

/**
 * Canonical JSON: recursively key-sorted objects so semantically identical
 * arguments collide regardless of key order or formatting. Arrays keep order
 * (order is meaningful). Non-serializable values degrade to String().
 */
export function canonicalizeToolCallArgs(args: unknown): string {
  try {
    return JSON.stringify(sortValue(args)) ?? 'undefined';
  } catch {
    return String(args);
  }
}

function sortValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value ?? null;
  if (Array.isArray(value)) return value.map((entry) => sortValue(entry));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortValue((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function buildToolCallSignature(tool: string, args: unknown): string {
  return `${tool}\u0000${canonicalizeToolCallArgs(args)}`;
}

export function advanceToolCallRepeatGovernor(
  state: ToolCallRepeatGovernorState,
  tool: string,
  args: unknown,
  config: ToolCallRepeatGovernorConfig = {}
): ToolCallRepeatDecision {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const signature = buildToolCallSignature(tool, args);
  const streak = signature === state.last_signature ? state.streak + 1 : 1;
  const next: ToolCallRepeatGovernorState = {
    streak,
    total_calls: state.total_calls + 1,
    last_signature: signature,
  };

  let escalation: ToolCallRepeatEscalation = 'none';
  let reminder: string | undefined;
  if (streak >= cfg.forceStopAt) {
    escalation = 'force_stop';
  } else if (streak === cfg.deadEndAt) {
    escalation = 'dead_end';
    reminder =
      `You have now made ${streak} consecutive identical calls to '${tool}'. ` +
      'This is a dead end: repeating this exact call again will not change the outcome. ' +
      'Stop repeating it — step back, reassess the approach, or report the blocker.';
  } else if (streak === cfg.detailedAt) {
    escalation = 'detailed';
    reminder =
      `'${tool}' has been called ${streak} times in a row with identical arguments. ` +
      'An unchanged call cannot produce a new result. Change the inputs, try a different ' +
      'tool, or form a new hypothesis before calling it again.';
  } else if (streak === cfg.gentleAt) {
    escalation = 'gentle';
    reminder =
      `The last ${streak} calls to '${tool}' used identical arguments. ` +
      'If the previous results were not what you needed, adjust the arguments or approach ' +
      'instead of retrying the same call.';
  }

  return {
    state: next,
    signature,
    streak,
    escalation,
    reminder,
    should_force_stop: streak >= cfg.forceStopAt,
  };
}

export function encodeToolCallRepeatGovernorState(
  state: ToolCallRepeatGovernorState
): Record<string, unknown> {
  return {
    streak: state.streak,
    total_calls: state.total_calls,
    last_signature: state.last_signature,
  };
}

export function hydrateToolCallRepeatGovernorState(
  metadata?: Record<string, unknown> | null
): ToolCallRepeatGovernorState {
  if (!metadata || typeof metadata !== 'object') return createToolCallRepeatGovernorState();
  const streak = Number(metadata.streak);
  const total = Number(metadata.total_calls);
  return {
    streak: Number.isFinite(streak) && streak > 0 ? Math.floor(streak) : 0,
    total_calls: Number.isFinite(total) && total > 0 ? Math.floor(total) : 0,
    last_signature:
      typeof metadata.last_signature === 'string' ? metadata.last_signature : undefined,
  };
}

export function buildToolCallRepeatForceStopMessage(tool: string, streak: number): string {
  return (
    `[SAFETY_LIMIT]${TOOL_CALL_REPEAT_ERROR_TAG} '${tool}' repeated ${streak} times in a row ` +
    'with identical arguments — force-stopping this run (dead-end loop).'
  );
}
