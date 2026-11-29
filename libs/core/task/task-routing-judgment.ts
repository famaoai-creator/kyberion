/**
 * Judgment assist for picking how much model a task needs.
 *
 * `resolveTaskModelHint()` already routes by phase kind, risk and scope — a
 * declared mapping, not a reading of the work. This asks a bounded question
 * over the task text instead: is this mechanical enough for the small tier?
 *
 * ## Why this call site is different from the other four
 *
 * Every other integration here has the same shape of danger: a wrong
 * judgment produces a wrong outcome nobody is asked about. A misfiled error
 * category drives the wrong repair; a wrongly dropped document leaves a
 * worker short of context and silent about it. That is why they all default
 * to `requireCalibrated` and sit inert.
 *
 * Routing is not like that. Send a task to too small a model and it fails,
 * visibly, and dispatch escalates and retries. The cost of being wrong is a
 * round trip, and — this is the part that matters — **the retry is a label**.
 * "Small was chosen, small failed, large succeeded" is exactly the
 * (input, correct answer) pair that every other call site here lacks and
 * could not manufacture. `recordRoutingOutcome()` writes those down.
 *
 * So this is the one place where a corpus accumulates from real work rather
 * than from whoever wrote the bench, which makes it the first call site with
 * a route to `judgment-calibration.json` that does not depend on someone
 * finding time to label things.
 *
 * ## Which direction a judgment may move the tier
 *
 * Downward only, and only from the baseline the deterministic router chose:
 *
 * - **Down** (`standard` → `small`) is the saving, and its failure mode is a
 *   visible retry. Allowed on a confident judgment.
 * - **Up** is not this function's business. Escalation belongs to dispatch,
 *   which knows the task actually failed; a judgment guessing that something
 *   looks hard would only spend money on a suspicion.
 * - **Never below `floorTier`**, and never for a phase the caller marked
 *   as unsuitable — a downgrade that cannot be retried is not a saving.
 */

import { assistWithJudgment, choiceAnswer } from '../reasoning/judgment-assist.js';
import type { JudgmentQuestion } from '../reasoning/judgment-backend.js';
import { appendJsonLine, readJsonLines } from '../foundation/json.js';
import { nowIso } from '../foundation/time.js';
import { safeMkdir } from '../secure-io.js';
import { isVitestProcess } from '../foundation/env.js';
import { createLogger } from '../logger.js';
import {
  loadModelRegistry,
  narrowTaskModelHint,
  type TaskModelHint,
} from '../reasoning/reasoning-model-routing.js';
import { resolveObservedModelId } from '../reasoning/model-performance-index.js';
import type { TaskModelPhaseKind, TaskModelTier } from '../reasoning/reasoning-level-policy.js';
import type { TierLevel } from '../types.js';
import * as nodePath from 'node:path';
import {
  isSupervisorRefreshContractFailure,
  isUncertainSupervisorTransportFailure,
} from '../agent/supervisor-transport-uncertainty.js';

const logger = createLogger('task-routing-judgment');

export const TASK_TIER_QUESTION = 'task.model_tier';

const TIER_ORDER: TaskModelTier[] = ['small', 'standard', 'large'];

export const TASK_TIER_DESCRIPTIONS: Record<TaskModelTier, string> = {
  small:
    'mechanical work with the answer already determined: renaming, moving text, applying a stated edit, filling a known template',
  standard:
    'ordinary work needing judgement but not exploration: writing a function against a clear spec, reviewing a small diff, summarising',
  large:
    'work needing design, exploration across many files, or weighing trade-offs with no single right answer',
};

export function taskTierQuestion(): JudgmentQuestion {
  return {
    kind: 'choice',
    id: TASK_TIER_QUESTION,
    options: TIER_ORDER,
    optionDescriptions: TASK_TIER_DESCRIPTIONS,
    instructions:
      'This is a task about to be given to a coding agent. How much model does it need?',
  };
}

export interface RouteTaskInput {
  /** What the worker has been asked to do. */
  task: string;
  /** What `resolveTaskModelHint()` decided; never exceeded. */
  baseline: TaskModelHint;
  phaseKind?: TaskModelPhaseKind;
  /** Never go below this. Default 'small'. */
  floorTier?: TaskModelTier;
  /** Task text is work-in-progress material: personal unless told otherwise. */
  tier?: TierLevel;
  tenantSlug?: string;
  minConfidence?: number;
  timeoutMs?: number;
  /**
   * Unlike the other call sites this defaults to **false**, because a wrong
   * answer here costs a visible retry rather than a silent error, and the
   * retry is the label that makes calibration possible at all. A caller
   * whose dispatch cannot escalate should set it to true.
   */
  requireCalibrated?: boolean;
}

export interface RouteTaskResult {
  hint: TaskModelHint;
  source: 'baseline' | 'judgment';
  reason: string;
  /** Set when a judgment moved the tier down; dispatch must be able to retry. */
  downgradedFrom?: TaskModelTier;
}

const TASK_MODEL_TIER_ORDER: TaskModelTier[] = ['small', 'standard', 'large'];

/** The next larger tier to try after a model attempt did not complete. */
export function nextTaskModelTier(tier: TaskModelTier): TaskModelTier | undefined {
  const index = TASK_MODEL_TIER_ORDER.indexOf(tier);
  return index >= 0 ? TASK_MODEL_TIER_ORDER[index + 1] : undefined;
}

/**
 * Narrow the model tier for a task, or keep what the router chose.
 */
export async function routeTaskWithJudgment(input: RouteTaskInput): Promise<RouteTaskResult> {
  const floor = input.floorTier ?? 'small';
  const baselineIndex = TIER_ORDER.indexOf(input.baseline.tier);
  const floorIndex = TIER_ORDER.indexOf(floor);

  if (baselineIndex <= floorIndex) {
    return {
      hint: input.baseline,
      source: 'baseline',
      reason: `already at or below the floor tier '${floor}'`,
    };
  }

  const result = await assistWithJudgment<TaskModelHint>({
    baseline: input.baseline,
    state: input.task,
    questions: [taskTierQuestion()],
    tier: input.tier ?? 'personal',
    ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
    ...(input.minConfidence !== undefined ? { minConfidence: input.minConfidence } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    requireCalibrated: input.requireCalibrated === true,
    label: TASK_TIER_QUESTION,
    accept(answers, baseline) {
      const answer = choiceAnswer(answers, TASK_TIER_QUESTION);
      const proposed = answer?.value as TaskModelTier | undefined;
      if (!proposed || !TIER_ORDER.includes(proposed)) return undefined;
      const proposedIndex = TIER_ORDER.indexOf(proposed);
      // Down only, and not past the floor. Escalation is dispatch's job: it
      // knows the task failed, where this only has a hunch that it might.
      if (proposedIndex >= baselineIndex) return undefined;
      if (proposedIndex < floorIndex) return undefined;
      return narrowTaskModelHint(baseline, proposed);
    },
  });

  return {
    hint: result.value,
    source: result.source,
    reason: result.reason,
    ...(result.source === 'judgment' ? { downgradedFrom: input.baseline.tier } : {}),
  };
}

// --- outcome ledger ----------------------------------------------------------

/**
 * Failures that happen before any model sees the task.
 *
 * Matched on the codes dispatch already emits. Anything unrecognised is
 * treated as attempted — misfiling a real model failure as infrastructure
 * would hide exactly the signal the corpus exists to collect, so the list
 * only grows when a code is known to fire before the model runs.
 */
const NOT_ATTEMPTED_CODES = [
  'CONTEXT_EGRESS_DENIED',
  'PROVIDER_EGRESS_DENIED',
  'EXECUTION_SURFACE_UNAVAILABLE',
  'AGENT_RUNTIME_AWAITING_HUMAN',
  'AGENT_APPROVAL_PENDING',
  'PROVIDER_PROFILE_REFUSED',
  'ADVISORY_BACKEND_DENIED',
  'TASK_TOOL_BINDING',
  'TASK_TOOL_SCOPE_DENIED',
  'TASK_TOOL_LEASE_LOST',
  'TASK_TOOL_UNAVAILABLE',
  // A person declined a prompt the agent stopped on. Mid-turn the model has
  // run, but what ended the turn was a person's decision, not its capability.
  'AGENT_RUNTIME_PROMPT_DECLINED',
  'MISSION_WORKITEM_SCOPE_REQUIRED',
  'SCOPE_CONTEXT_INVALID',
  'SCOPE_ENVELOPE_INVALID',
  'EVENT_SCOPE_LINEAGE_CONFLICT',
  'EVENT_SCOPE_INVALID',
  'A2A_SCOPE_INVALID',
  'RUNTIME_SCOPE_MISMATCH',
  'AGENT_RUNTIME_BINDING_CONFLICT',
  'MISSION_TEAM_SELECTION_INVALID',
  'WORKITEM_MODEL_INVALID',
  'WORKITEM_MODEL_SELECTION_FAILED',
  'AGENT_RUNTIME_PREWARM_FAILED',
  'SUPERVISOR_PREASK_FAILED',
];

/** Infrastructure/policy failure code; transport loss does not prove a pre-model failure. */
export function classifyDispatchFailure(notes: readonly string[]): string | undefined {
  for (const note of notes) {
    for (const code of NOT_ATTEMPTED_CODES) {
      if (note.includes(`[${code}]`)) return code;
    }
    if (/A2A task contract validation failed:/iu.test(note)) return 'A2A_TASK_CONTRACT_INVALID';
    if (isSupervisorRefreshContractFailure(note)) return 'SUPERVISOR_REFRESH_CONTRACT_INVALID';
    if (isUncertainSupervisorTransportFailure(note)) return 'SUPERVISOR_TRANSPORT_UNAVAILABLE';
    // These provider diagnostics mean no model could attempt the task.
    // Raising the model tier cannot repair login or workspace trust.
    if (
      /\[auth\]|not signed in|not logged in|workspace has not been trusted|hasTrustDialogAccepted/iu.test(
        note
      )
    )
      return 'PROVIDER_AUTH_REQUIRED';
  }
  return undefined;
}

/** A lost transport reply does not prove whether the model or its tools ran. */
export function classifyDispatchAttemptOutcome(
  notes: readonly string[]
): 'attempted' | 'not_attempted' | 'unknown' {
  const failure = classifyDispatchFailure(notes);
  return failure === 'SUPERVISOR_TRANSPORT_UNAVAILABLE'
    ? 'unknown'
    : failure
      ? 'not_attempted'
      : 'attempted';
}

export interface RoutingOutcome {
  /** Task text, truncated; the input half of a labelled pair. */
  task_excerpt: string;
  phase_kind?: TaskModelPhaseKind;
  /** What the deterministic router chose. */
  baseline_tier: TaskModelTier;
  /** Requested size. The backend may serve a different model. */
  chosen_tier: TaskModelTier;
  actual_model_id?: string;
  actual_tier?: TaskModelTier;
  chosen_by: 'baseline' | 'judgment';
  /** Whether the task met its completion and review criteria. */
  succeeded: boolean;
  model_evaluation_excluded?: string;
  /**
   * Whether the model was ever asked.
   *
   * A dispatch that fails before the model runs says nothing about the
   * model. The first six entries this ledger ever held were all like that —
   * four with no A2A route and two refused by the egress gate — and every
   * one was recorded as the small tier failing a task it never saw. Those
   * are infrastructure and policy outcomes, and treating them as model
   * failures would teach a router that small models are bad at things they
   * were not allowed to attempt.
   *
   * `unknown` retains transport loss without asserting whether effects ran;
   * it never becomes a model capability label. `not_attempted` entries stay in the ledger, because they are useful for
   * seeing what keeps blocking dispatch, and `exportRoutingCorpus()` ignores
   * them. Absent on older entries; read as `attempted`.
   */
  outcome?: 'attempted' | 'not_attempted' | 'unknown';
  /** Why a `not_attempted` entry never reached the model. */
  not_attempted_reason?: string;
  unknown_reason?: string;
  /** The tier that did complete it, when the chosen one did not. */
  escalated_to?: TaskModelTier;
  recorded_at: string;
}

const EXCERPT_LEN = 300;

/** Keep routing evidence inside the mission that supplied the task text. */
export function routingOutcomeLedgerPath(missionPath: string): string {
  return nodePath.join(missionPath, 'evidence', 'routing-outcomes.jsonl');
}

/**
 * Record what a routing decision turned out to be worth.
 *
 * This is the labelled corpus. A task that ran on `small` and succeeded is a
 * positive for `small`; one that failed and completed on `large` is a
 * positive for `large` and a labelled mistake for whatever chose `small`.
 * Both halves come from work that was going to happen anyway.
 *
 * Skipped under vitest for the same reason the unclassified-error registry
 * is: a suite that exercises routing on purpose would otherwise fill the
 * corpus with fixtures, and fixtures must not become evidence.
 */
export function recordRoutingOutcome(
  outcome: Omit<RoutingOutcome, 'recorded_at' | 'task_excerpt' | 'actual_tier'> & { task: string },
  options: { ledgerPath: string }
): void {
  if (isVitestProcess()) return;
  try {
    const models = outcome.actual_model_id ? loadModelRegistry().models : [];
    const id = outcome.actual_model_id && resolveObservedModelId(outcome.actual_model_id, models);
    const served = id && models.find((m) => m.model_id === id);
    const record: RoutingOutcome = {
      task_excerpt: String(outcome.task || '').slice(0, EXCERPT_LEN),
      ...(outcome.phase_kind ? { phase_kind: outcome.phase_kind } : {}),
      baseline_tier: outcome.baseline_tier,
      chosen_tier: outcome.chosen_tier,
      ...(outcome.actual_model_id ? { actual_model_id: outcome.actual_model_id } : {}),
      ...(served ? { actual_tier: served.tier } : {}),
      chosen_by: outcome.chosen_by,
      succeeded: outcome.succeeded,
      ...(outcome.model_evaluation_excluded
        ? { model_evaluation_excluded: outcome.model_evaluation_excluded }
        : {}),
      ...(outcome.outcome ? { outcome: outcome.outcome } : {}),
      ...(outcome.not_attempted_reason
        ? { not_attempted_reason: outcome.not_attempted_reason }
        : {}),
      ...(outcome.unknown_reason ? { unknown_reason: outcome.unknown_reason } : {}),
      ...(outcome.escalated_to ? { escalated_to: outcome.escalated_to } : {}),
      recorded_at: nowIso(),
    };
    const file = options.ledgerPath;
    safeMkdir(nodePath.dirname(file), { recursive: true });
    appendJsonLine(file, record);
  } catch (error: unknown) {
    // Losing a label must never fail the work that produced it.
    logger.warn(
      `[task-routing-judgment] could not record routing outcome: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * The accumulated outcomes, as evaluation or calibration input.
 *
 * `expected_tier` is the smallest tier observed to succeed for that task —
 * which is what a correct router would have chosen.
 */
export function loadRoutingOutcomes(ledgerPath?: string): RoutingOutcome[] {
  if (!ledgerPath) return [];
  try {
    const file = ledgerPath;
    return readJsonLines<RoutingOutcome>(file, { onMalformed: 'skip' });
  } catch (error: unknown) {
    logger.warn(
      `[task-routing-judgment] routing outcome ledger unreadable: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return [];
  }
}

export interface RoutingCorpusItem {
  task_excerpt: string;
  phase_kind?: TaskModelPhaseKind;
  /** The smallest tier observed to complete this task. */
  expected_tier: TaskModelTier;
  observations: number;
}

function collapseRoutingCorpus(outcomes: readonly RoutingOutcome[]): RoutingCorpusItem[] {
  const byTask = new Map<string, RoutingOutcome[]>();
  for (const outcome of outcomes) {
    // A policy refusal or a missing route is not evidence about any tier.
    if (
      outcome.outcome === 'not_attempted' ||
      outcome.outcome === 'unknown' ||
      outcome.model_evaluation_excluded ||
      !outcome.actual_model_id ||
      !outcome.actual_tier ||
      !TIER_ORDER.includes(outcome.actual_tier)
    )
      continue;
    const key = JSON.stringify([outcome.phase_kind, outcome.task_excerpt]);
    const list = byTask.get(key) || [];
    list.push(outcome);
    byTask.set(key, list);
  }

  const items: RoutingCorpusItem[] = [];
  for (const outcomes of byTask.values()) {
    const succeeded = outcomes
      .filter((outcome) => outcome.succeeded && outcome.actual_model_id)
      .map((outcome) => outcome.actual_tier)
      .filter((tier): tier is TaskModelTier => tier !== undefined && TIER_ORDER.includes(tier));
    if (succeeded.length === 0) continue;
    const smallest = succeeded.reduce((best, tier) =>
      TIER_ORDER.indexOf(tier) < TIER_ORDER.indexOf(best) ? tier : best
    );
    const phase = outcomes.find((outcome) => outcome.phase_kind)?.phase_kind;
    items.push({
      task_excerpt: outcomes[0]!.task_excerpt,
      ...(phase ? { phase_kind: phase } : {}),
      expected_tier: smallest,
      observations: outcomes.length,
    });
  }
  return items;
}

/** Collapse one mission-local ledger into one labelled item per task. */
export function exportRoutingCorpus(ledgerPath?: string): RoutingCorpusItem[] {
  return collapseRoutingCorpus(loadRoutingOutcomes(ledgerPath));
}

/**
 * Build a corpus from explicitly authorized mission paths.
 *
 * A no-argument global scan would make confidential task excerpts discoverable
 * across tenants. Callers must first resolve and authorize the mission set,
 * then pass only those paths here; the function reads each mission's evidence
 * ledger and never falls back to the retired shared runtime ledger.
 */
export function exportRoutingCorpusAcrossMissions(
  missionPaths: readonly string[]
): RoutingCorpusItem[] {
  const outcomes = missionPaths.flatMap((missionPath) =>
    loadRoutingOutcomes(routingOutcomeLedgerPath(missionPath))
  );
  return collapseRoutingCorpus(outcomes);
}
