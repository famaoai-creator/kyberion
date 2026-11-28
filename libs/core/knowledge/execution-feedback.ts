import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  executionFeedbackScopeKey,
  executionFeedbackScopeRoot,
  listExecutionFeedbackCandidates,
  reviseUnreviewedExecutionFeedbackCandidate,
} from './execution-feedback-candidates.js';
export {
  executionFeedbackScopeKey,
  listExecutionFeedbackCandidates,
  migrateLegacyExecutionFeedbackCandidates,
  type ExecutionFeedbackCandidate,
} from './execution-feedback-candidates.js';
import { assertMemoryScope, type MemoryScopeEnvelope } from './memory-scope.js';
import { defineCatalog, type GovernedCatalog } from '../foundation/governed-catalog.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { nowIso } from '../foundation/time.js';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeMkdir, safeWriteFile } from '../secure-io.js';
import type { ExecutionFeedbackCandidate } from './execution-feedback-candidates.js';
import { logger } from '../core.js';
import {
  getIntentPhraseMatcher,
  matchesIntentPhrase,
  type IntentPhraseMatcher,
} from '../intent/intent-phrase-lexicon.js';
import { t } from '../localization/t.js';

const FEEDBACK_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/execution-feedback.schema.json'
);
const FEEDBACK_STORE_PATH = pathResolver.shared('runtime/execution-feedback.json');
const MAX_FEEDBACK_ENTRIES = 500;
const MAX_REPLY_RECEIPTS = 100;
export const CHANNEL_REPLY_RECEIPT_INTENT = 'channel-reply-receipt';
const MAX_FEEDBACK_TEXT_LENGTH = 2000;

export type ExecutionFeedbackOutcome = 'satisfied' | 'partially_satisfied' | 'dissatisfied';

export interface ExecutionFeedbackInput {
  scenario_id: string;
  intent_id: string;
  correlation_id?: string;
  surface?: string;
  outcome: ExecutionFeedbackOutcome;
  comment?: string;
  correction?: string;
  source?: 'user' | 'operator' | 'measurement';
  /** Keep the latest record for this key within its intent, scenario, and scope. */
  retention_key?: string;
  /** Explicit canonical scope; omitted legacy records stay unscoped. */
  scope?: MemoryScopeEnvelope;
}

export interface ExecutionFeedbackRecord extends Required<
  Pick<ExecutionFeedbackInput, 'scenario_id' | 'intent_id' | 'outcome'>
> {
  kind: 'execution-feedback';
  schema_version: '1.0.0';
  feedback_id: string;
  correlation_id?: string;
  surface?: string;
  comment?: string;
  correction?: string;
  source: NonNullable<ExecutionFeedbackInput['source']>;
  retention_key?: string;
  recorded_at: string;
  scope?: MemoryScopeEnvelope;
}

export interface ExecutionFeedbackStore {
  version: '1.0.0';
  entries: ExecutionFeedbackRecord[];
}

export interface ExecutionFeedbackSummary {
  scenario_id: string;
  intent_id: string;
  sample_count: number;
  outcome_counts: Record<ExecutionFeedbackOutcome, number>;
  satisfaction_rate: number;
  common_corrections: string[];
  recent_comments: string[];
  last_outcome?: ExecutionFeedbackOutcome;
  improvement_status: 'none' | 'observing' | 'candidate';
}

export interface ExecutionFeedbackRequest {
  scenario_id: string;
  intent_id: string;
  correlation_id?: string;
  outcomes: ExecutionFeedbackOutcome[];
  structured: true;
}

export interface ExecutionFeedbackCandidateResult {
  summary: ExecutionFeedbackSummary;
  candidate: ExecutionFeedbackCandidate | null;
  /** D8: why a candidate-worthy result was not captured (no scope at capture). */
  not_captured?: string;
}

/**
 * Turn a non-positive execution result into a reviewable improvement item.
 *
 * Feedback is deliberately kept separate from the procedure catalog: a user
 * correction proposes a change, but never silently changes an executable
 * procedure. A human must review the candidate before it can be promoted.
 *
 * D8: the candidate is a MemoryCandidate queue row captured with the
 * feedback's scope (or the caller's explicit `scope`, e.g. the dot charter's).
 * Without a scope nothing is captured — the result says why.
 */
export function materializeExecutionFeedbackCandidate(input: {
  feedback: ExecutionFeedbackRecord;
  procedureId?: string;
  /** Resolved working-memory hypotheses are reviewable lessons even when confirmed. */
  resolvedLearningEvidence?: string[];
  replaceCorrelated?: boolean;
  /** Capture scope when it differs from the feedback store scope. */
  scope?: MemoryScopeEnvelope;
}): ExecutionFeedbackCandidateResult {
  const scenario = {
    scenarioId: input.feedback.scenario_id,
    intentId: input.feedback.intent_id,
    scope: input.feedback.scope,
  };
  const entries = entriesForScenario(scenario);
  const summary = summarizeExecutionFeedbackEntries(scenario, entries);
  const shouldPropose =
    summary.improvement_status === 'candidate' || Boolean(input.resolvedLearningEvidence?.length);
  if (!shouldPropose && !input.replaceCorrelated) return { summary, candidate: null };
  const captureScope = input.scope || input.feedback.scope;
  if (!captureScope) {
    if (!shouldPropose) return { summary, candidate: null };
    const reason = `[MEMORY_SCOPE_REQUIRED] feedback ${input.feedback.feedback_id} has no scope — its improvement proposal is not captured (scope is never inferred)`;
    logger.warn(
      `[execution-feedback] ${reason} | next: record the feedback with an explicit scope | evidence: scenario ${input.feedback.scenario_id}`
    );
    return { summary, candidate: null, not_captured: reason };
  }

  const existing = listExecutionFeedbackCandidates(captureScope).find((candidate) => {
    const metadata = candidate.metadata;
    return (
      !candidate.legacy_read_only &&
      candidate.status === 'proposed' &&
      executionFeedbackScopeKey(candidate.scope) === executionFeedbackScopeKey(captureScope) &&
      metadata?.improvement_kind === 'execution_feedback' &&
      !metadata.learning_link &&
      metadata.scenario_id === input.feedback.scenario_id &&
      metadata.intent_id === input.feedback.intent_id
    );
  });
  if (!shouldPropose) {
    // Queued evidence remains reviewable against its immutable snapshot.
    // Close an unqueued proposal when no current negative sample supports it.
    if (existing) reviseUnreviewedExecutionFeedbackCandidate({ ...existing, status: 'archived' });
    return { summary, candidate: null };
  }
  const negative = input.replaceCorrelated
    ? entries.filter((entry) => entry.outcome !== 'satisfied')
    : [];
  const sample =
    input.feedback.outcome === 'satisfied' ? (negative.at(-1) ?? input.feedback) : input.feedback;
  const evidence = negative.length ? negative : [sample];
  const correction =
    summary.common_corrections[0] ||
    sample.correction ||
    sample.comment ||
    t('recorder:recorder_default_correction', undefined, 'en');
  // Persist a locale-neutral canonical representation. The CLI translates its
  // surrounding state, but a candidate must not change identity or content
  // merely because it was materialized from a different operator locale.
  const title = t(
    'recorder:recorder_candidate_title',
    {
      id: input.procedureId || sample.intent_id,
    },
    'en'
  );
  const candidateInput = {
    source_type: 'task_session' as const,
    scope: assertMemoryScope(captureScope),
    ...(sample.correlation_id ? { task_session_id: sample.correlation_id } : {}),
    title,
    summary: t(
      'recorder:recorder_candidate_summary',
      {
        outcome: sample.outcome,
        correction,
      },
      'en'
    ),
    locale: 'en',
    status: 'proposed' as const,
    target_kind: 'procedure' as const,
    evidence_refs: [
      ...evidence.flatMap((entry) => [
        `execution-feedback:${entry.feedback_id}`,
        ...(entry.correlation_id ? [`correlation:${entry.correlation_id}`] : []),
      ]),
      `intent:${sample.intent_id}`,
      ...(input.resolvedLearningEvidence ?? []),
    ],
    metadata: {
      improvement_kind: 'execution_feedback',
      scenario_id: sample.scenario_id,
      intent_id: sample.intent_id,
      ...(input.procedureId ? { procedure_id: input.procedureId } : {}),
      latest_outcome: sample.outcome,
      common_corrections: summary.common_corrections,
      review_required: true,
      recommended_action: 'review and update the procedure before the next run',
    },
  };
  const candidate = existing
    ? reviseUnreviewedExecutionFeedbackCandidate({
        ...existing,
        title: candidateInput.title,
        summary: candidateInput.summary,
        ...(input.replaceCorrelated ? { task_session_id: candidateInput.task_session_id } : {}),
        evidence_refs: [
          ...new Set([
            ...(existing.evidence_refs || []).filter(
              (ref) =>
                !input.replaceCorrelated ||
                (!ref.startsWith('execution-feedback:') && !ref.startsWith('correlation:'))
            ),
            ...candidateInput.evidence_refs,
          ]),
        ],
        metadata: { ...(existing.metadata || {}), ...candidateInput.metadata },
      })
    : reviseUnreviewedExecutionFeedbackCandidate(candidateInput);
  return { summary, candidate };
}

const FEEDBACK_OUTCOME_CONCEPTS: Array<[string, ExecutionFeedbackOutcome]> = [
  ['execution_feedback.outcome_partially_satisfied', 'partially_satisfied'],
  ['execution_feedback.outcome_dissatisfied', 'dissatisfied'],
  ['execution_feedback.outcome_satisfied', 'satisfied'],
];

function resolveFeedbackOutcome(label: string): ExecutionFeedbackOutcome {
  for (const [concept, outcome] of FEEDBACK_OUTCOME_CONCEPTS) {
    if (matchesIntentPhrase(label, concept)) return outcome;
  }
  return 'dissatisfied';
}

const feedbackReplyPatternCache = new WeakMap<IntentPhraseMatcher, RegExp>();

/**
 * `<feedback prefix> <scenario-id>: <outcome>[: detail]` — prefixes come from the
 * intent phrase lexicon. Compiled once per lexicon matcher (a lexicon edit yields
 * a new matcher and therefore a fresh pattern).
 */
function feedbackReplyPattern(): RegExp {
  const matcher = getIntentPhraseMatcher();
  const cached = feedbackReplyPatternCache.get(matcher);
  if (cached) return cached;
  const compiled = buildFeedbackReplyPattern(matcher);
  feedbackReplyPatternCache.set(matcher, compiled);
  return compiled;
}

function buildFeedbackReplyPattern(matcher: IntentPhraseMatcher): RegExp {
  const prefix = matcher.source('execution_feedback.prefix');
  const outcomeWords = FEEDBACK_OUTCOME_CONCEPTS.map(([concept]) => matcher.source(concept)).join(
    '|'
  );
  return new RegExp(
    `^${prefix}\\s+(use-case-[a-z0-9_-]+)\\s*[:：]\\s*(${outcomeWords})(?:\\s*[:：]\\s*(\\S.*))?$`,
    'iu'
  );
}

export function parseExecutionFeedbackText(text: string): ExecutionFeedbackInput | null {
  const match = text.trim().match(feedbackReplyPattern());
  if (!match) return null;
  const scenarioId = match[1];
  const label = match[2];
  const outcome = resolveFeedbackOutcome(label);
  const detail = normalizeFeedbackText(match[3]);
  return {
    scenario_id: scenarioId,
    intent_id: scenarioId.slice('use-case-'.length),
    outcome,
    ...(detail
      ? {
          ...(outcome === 'satisfied'
            ? { comment: detail }
            : { correction: detail, comment: detail }),
        }
      : {}),
  };
}

function defaultStore(): ExecutionFeedbackStore {
  return { version: '1.0.0', entries: [] };
}

const executionFeedbackCatalog: GovernedCatalog<ExecutionFeedbackStore> = defineCatalog({
  id: 'execution-feedback',
  path: FEEDBACK_STORE_PATH,
  schema: FEEDBACK_SCHEMA_PATH,
});

function validateStore(store: unknown): ExecutionFeedbackStore {
  try {
    return executionFeedbackCatalog.validate(store, FEEDBACK_STORE_PATH);
  } catch (error) {
    throw new Error(
      `Invalid execution feedback store: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function loadStoreFromDisk(scope?: MemoryScopeEnvelope): ExecutionFeedbackStore {
  const filePath = resolveExecutionFeedbackPath(scope);
  if (!safeExistsSync(filePath)) return defaultStore();
  return defineCatalog<ExecutionFeedbackStore>({
    id: 'execution-feedback',
    path: filePath,
    schema: FEEDBACK_SCHEMA_PATH,
  }).load();
}

function normalizeFeedbackText(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return normalized.slice(0, MAX_FEEDBACK_TEXT_LENGTH);
}

export function resolveExecutionFeedbackPath(scope?: MemoryScopeEnvelope): string {
  return scope
    ? path.join(executionFeedbackScopeRoot(scope), 'feedback.json')
    : FEEDBACK_STORE_PATH;
}

export function loadExecutionFeedbackStore(scope?: MemoryScopeEnvelope): ExecutionFeedbackStore {
  const store = loadStoreFromDisk(scope);
  return {
    ...store,
    entries: store.entries.filter(
      (entry) => executionFeedbackScopeKey(entry.scope) === executionFeedbackScopeKey(scope)
    ),
  };
}

function retainExecutionFeedback(entries: ExecutionFeedbackRecord[]): ExecutionFeedbackRecord[] {
  const settings = new Map<string, number>();
  const history: number[] = [];
  const replyReceipts: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.intent_id === CHANNEL_REPLY_RECEIPT_INTENT) {
      replyReceipts.push(index);
    } else if (entry.retention_key) {
      settings.set(
        JSON.stringify([entry.intent_id, entry.scenario_id, entry.retention_key]),
        index
      );
    } else {
      history.push(index);
    }
  });
  const remaining = MAX_FEEDBACK_ENTRIES - settings.size;
  if (remaining < 0) throw new Error('[FEEDBACK_SETTINGS_LIMIT] Too many retained settings');
  const retained = [
    ...settings.values(),
    ...history.slice(Math.max(0, history.length - remaining)),
    ...replyReceipts.slice(-MAX_REPLY_RECEIPTS),
  ];
  return retained.sort((left, right) => left - right).map((index) => entries[index]!);
}

export function recordExecutionFeedback(
  input: ExecutionFeedbackInput,
  check?: (entries: readonly ExecutionFeedbackRecord[]) => void,
  options: { replaceCorrelated?: boolean } = {}
): ExecutionFeedbackRecord {
  executionFeedbackScopeKey(input.scope);
  const scope = input.scope ? assertMemoryScope(input.scope) : undefined;
  const record: ExecutionFeedbackRecord = {
    kind: 'execution-feedback',
    schema_version: '1.0.0',
    feedback_id: randomUUID(),
    scenario_id: input.scenario_id.trim(),
    intent_id: input.intent_id.trim(),
    outcome: input.outcome,
    source: input.source || 'user',
    ...(input.retention_key ? { retention_key: input.retention_key } : {}),
    recorded_at: nowIso(),
    ...(scope ? { scope } : {}),
    ...(input.correlation_id?.trim() ? { correlation_id: input.correlation_id.trim() } : {}),
    ...(input.surface?.trim() ? { surface: input.surface.trim() } : {}),
    ...(normalizeFeedbackText(input.comment)
      ? { comment: normalizeFeedbackText(input.comment) }
      : {}),
    ...(normalizeFeedbackText(input.correction)
      ? { correction: normalizeFeedbackText(input.correction) }
      : {}),
  };
  const filePath = resolveExecutionFeedbackPath(scope);
  const lockKey = createHash('sha256').update(filePath).digest('hex');
  return withLockSync(`execution-feedback:${lockKey}`, () => {
    const store = loadStoreFromDisk(scope);
    if (check) {
      const key = executionFeedbackScopeKey(scope);
      check(store.entries.filter((entry) => executionFeedbackScopeKey(entry.scope) === key));
    }
    const matches =
      options.replaceCorrelated && record.correlation_id
        ? store.entries.filter(
            (entry) =>
              entry.correlation_id === record.correlation_id &&
              entry.scenario_id === record.scenario_id &&
              entry.intent_id === record.intent_id &&
              entry.source === record.source &&
              entry.surface === record.surface &&
              executionFeedbackScopeKey(entry.scope) === executionFeedbackScopeKey(scope)
          )
        : [];
    const latest = matches.at(-1);
    if (
      matches.length === 1 &&
      latest?.outcome === record.outcome &&
      latest.comment === record.comment &&
      latest.correction === record.correction
    )
      return latest;
    const superseded = new Set(matches);
    const nextStore = validateStore({
      version: '1.0.0',
      entries: retainExecutionFeedback([
        ...store.entries.filter((entry) => !superseded.has(entry)),
        record,
      ]),
    });
    safeMkdir(path.dirname(filePath), { recursive: true });
    safeWriteFile(filePath, JSON.stringify(nextStore, null, 2));
    return record;
  });
}

export type FeedbackIntakeOutcome = ExecutionFeedbackOutcome | 'withdrawn';

/**
 * Persist through the domain's authorized store and acknowledge only after it
 * succeeds. Domain adapters must bind and authorize the subject before calling.
 */
export function acceptFeedback<T, Domain extends string>(
  feedback: { domain: Domain; subject_ref: string; outcome: FeedbackIntakeOutcome },
  persist: () => T
) {
  const record = persist();
  return { record, receipt: { status: 'recorded' as const, ...feedback } };
}

export type ExecutionFeedbackReceipt = ReturnType<
  typeof acceptFeedback<ExecutionFeedbackRecord, 'execution'>
>['receipt'];

type ExecutionFeedbackReview = Pick<
  Parameters<typeof materializeExecutionFeedbackCandidate>[0],
  'procedureId' | 'resolvedLearningEvidence'
> & { replaceCorrelated?: boolean };
type ExecutionFeedbackCheck = Parameters<typeof recordExecutionFeedback>[1];

type ExecutionFeedbackSubmission = {
  feedback: ExecutionFeedbackRecord;
  receipt: ExecutionFeedbackReceipt;
  review_argv?: string[];
};

/** Record an evaluation and optionally assess it for review in the same scope. */
export function submitExecutionFeedback(
  input: ExecutionFeedbackInput,
  review: ExecutionFeedbackReview,
  check?: ExecutionFeedbackCheck
): {
  improvement: ExecutionFeedbackCandidateResult;
} & ExecutionFeedbackSubmission;
export function submitExecutionFeedback(
  input: ExecutionFeedbackInput,
  review?: ExecutionFeedbackReview,
  check?: ExecutionFeedbackCheck
): {
  improvement: ExecutionFeedbackCandidateResult | null;
} & ExecutionFeedbackSubmission;
export function submitExecutionFeedback(
  input: ExecutionFeedbackInput,
  review?: ExecutionFeedbackReview,
  check?: ExecutionFeedbackCheck
) {
  const submit = () => {
    const { record: feedback, receipt } = acceptFeedback(
      {
        domain: 'execution',
        subject_ref: input.correlation_id?.trim() || input.scenario_id,
        outcome: input.outcome,
      },
      () => recordExecutionFeedback(input, check, { replaceCorrelated: review?.replaceCorrelated })
    );
    const improvement = review
      ? materializeExecutionFeedbackCandidate({ feedback, ...review })
      : null;
    const candidateId = improvement?.candidate?.candidate_id;
    return {
      feedback,
      receipt,
      improvement,
      ...(candidateId
        ? { review_argv: ['pnpm', 'kyberion', 'improvements', '--review', candidateId] }
        : {}),
    };
  };
  if (!review || !input.scope) return submit();
  // Serialize the read/decide/write of the proposal with its feedback update.
  // The feedback store and promotion queue retain their own narrower locks.
  const key = createHash('sha256').update(resolveExecutionFeedbackPath(input.scope)).digest('hex');
  return withLockSync(`execution-feedback-review:${key}`, submit);
}

type FeedbackScenario = {
  scenarioId: string;
  intentId: string;
  scope?: MemoryScopeEnvelope;
};

function entriesForScenario(input: FeedbackScenario): ExecutionFeedbackRecord[] {
  return loadExecutionFeedbackStore(input.scope).entries.filter(
    (entry) => entry.scenario_id === input.scenarioId && entry.intent_id === input.intentId
  );
}

export function summarizeExecutionFeedback(input: FeedbackScenario): ExecutionFeedbackSummary {
  return summarizeExecutionFeedbackEntries(input, entriesForScenario(input));
}

function summarizeExecutionFeedbackEntries(
  input: FeedbackScenario,
  entries: ExecutionFeedbackRecord[]
): ExecutionFeedbackSummary {
  const outcomeCounts: Record<ExecutionFeedbackOutcome, number> = {
    satisfied: 0,
    partially_satisfied: 0,
    dissatisfied: 0,
  };
  const correctionCounts = new Map<string, number>();
  for (const entry of entries) {
    outcomeCounts[entry.outcome] += 1;
    if (entry.correction) {
      correctionCounts.set(entry.correction, (correctionCounts.get(entry.correction) || 0) + 1);
    }
  }
  const commonCorrections = [...correctionCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 5)
    .map(([correction]) => correction);
  const recentComments = entries
    .slice(-3)
    .reverse()
    .map((entry) => entry.comment)
    .filter((comment): comment is string => Boolean(comment));
  const sampleCount = entries.length;
  const nonSatisfied = outcomeCounts.partially_satisfied + outcomeCounts.dissatisfied;
  return {
    scenario_id: input.scenarioId,
    intent_id: input.intentId,
    sample_count: sampleCount,
    outcome_counts: outcomeCounts,
    satisfaction_rate:
      sampleCount === 0 ? 0 : Number((outcomeCounts.satisfied / sampleCount).toFixed(4)),
    common_corrections: commonCorrections,
    recent_comments: recentComments,
    ...(entries.at(-1)?.outcome ? { last_outcome: entries.at(-1)?.outcome } : {}),
    improvement_status: sampleCount === 0 ? 'none' : nonSatisfied > 0 ? 'candidate' : 'observing',
  };
}

export function buildExecutionFeedbackHints(summary: ExecutionFeedbackSummary): string[] {
  if (summary.sample_count === 0) return [];
  const hints: string[] = [];
  if (summary.common_corrections.length > 0) {
    hints.push(
      `Prior user corrections for this scenario: ${summary.common_corrections.join(' / ')}`
    );
  }
  if (summary.outcome_counts.dissatisfied > 0) {
    hints.push(
      'Previous user feedback included dissatisfaction; confirm scope and success conditions before repeating the same handoff.'
    );
  } else if (summary.outcome_counts.partially_satisfied > 0) {
    hints.push(
      'Previous user feedback was partially satisfied; address known gaps before presenting the scenario as complete.'
    );
  }
  return hints;
}

export function validateExecutionFeedback(value: unknown): {
  valid: boolean;
  errors: string[];
  value?: ExecutionFeedbackStore;
} {
  try {
    return { valid: true, errors: [], value: executionFeedbackCatalog.validate(value) };
  } catch (error) {
    return {
      valid: false,
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
}

export {
  inspectExecutionFeedbackLearning,
  queueExecutionFeedbackLearning,
} from './execution-feedback-learning.js';
