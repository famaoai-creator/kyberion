import { appendJsonLine, parseSafeJsonObjectValue } from '../foundation/json.js';
import { defineCatalog, type GovernedCatalog } from '../foundation/governed-catalog.js';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withLockSync } from '../foundation/lock-utils.js';
import type { KnowledgeTier } from '../foundation/knowledge-tier.js';
import { boundTenant } from '../governance/owner-scope.js';
import { isBoundTenantInvalid } from '../foundation/project-scope-env.js';
import { PARTITIONED_RUNTIME_STATE_ROOTS, storagePartitionSegments } from '../storage-layout.js';
import {
  loadModelRegistry,
  resolveRegisteredModelId as resolveObservedModelId,
} from './reasoning-model-routing.js';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeWriteFile,
} from '../secure-io.js';
import { nowIso } from '../foundation/time.js';
import { compileSchema } from '../foundation/ajv.js';
import { getFoundationIo, type FoundationRangeReader } from '../foundation/io.js';
import { currentResourceAccessScope } from '../foundation/resource-access-scope.js';
import {
  fileEndsWithNewline,
  readJsonLinesBackward,
  streamJsonLines,
} from '../storage/jsonl-read.js';

/**
 * Model×role performance feedback used by future team staffing.
 *
 * Objective outcomes come from mission retrospectives. Explicit ratings are
 * operator/user observations and are intentionally kept separate in the
 * journal so either source can be audited and weighted independently.
 */

export interface ModelRoleOutcome {
  mission_id: string;
  task_id: string;
  team_role: string;
  provider?: string;
  model_id: string;
  model_id_source?: 'provider_reported';
  final_status: string;
  recorded_at: string;
}

export interface ModelRoleFeedback {
  feedback_id: string;
  model_id: string;
  team_role: string;
  rating: 1 | 2 | 3 | 4 | 5;
  mission_id?: string;
  task_id?: string;
  comment?: string;
  source: 'user' | 'operator';
  recorded_at: string;
}

export interface ModelRolePerformance {
  samples: number;
  success: number;
  review: number;
  blocked: number;
  success_rate: number;
  feedback_samples: number;
  average_rating: number;
}

export interface ModelPerformanceIndex {
  by_model_role: Record<string, ModelRolePerformance>;
}

const OUTCOMES_PATH = 'observability/retrospectives/model-role-outcomes.jsonl';
const FEEDBACK_PATH = 'observability/retrospectives/model-role-feedback.jsonl';
const INDEX_PATH = 'observability/retrospectives/model-performance.json';
const INDEX_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/model-performance-index.schema.json'
);
const OUTCOME_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/model-role-outcome.schema.json'
);
const FEEDBACK_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/model-role-feedback.schema.json'
);

function performanceIndexCatalog(filePath: string) {
  return defineCatalog<ModelPerformanceIndex>({
    id: 'model-performance-index',
    path: filePath,
    schema: INDEX_SCHEMA_PATH,
  });
}

function modelRoleOutcomeCatalog(filePath: string): GovernedCatalog<ModelRoleOutcome> {
  return defineCatalog<ModelRoleOutcome>({
    id: 'model-role-outcome',
    path: filePath,
    schema: OUTCOME_SCHEMA_PATH,
  });
}

function modelRoleFeedbackCatalog(filePath: string): GovernedCatalog<ModelRoleFeedback> {
  return defineCatalog<ModelRoleFeedback>({
    id: 'model-role-feedback',
    path: filePath,
    schema: FEEDBACK_SCHEMA_PATH,
  });
}

export {
  activeModelPerformanceScope,
  resolveModelReportMissionOwner,
} from './model-performance-scope.js';

export const MODEL_PERFORMANCE_MIN_SAMPLES = 5;
const MAX_MODEL_ID_LENGTH = 160;
const MAX_TEAM_ROLE_LENGTH = 80;
const MAX_REFERENCE_LENGTH = 160;
const MAX_COMMENT_LENGTH = 2_000;
const OBSERVED_STATUSES = new Set([
  'done',
  'completed',
  'accepted',
  'review',
  'reviewed',
  'blocked',
  'failed',
]);

export interface ModelPerformanceScope {
  tier: KnowledgeTier;
  tenant_slug?: string;
  mission_id?: string;
  nhi_id?: string;
}

export interface ModelPerformanceLineage {
  mission_id: string;
  task_id?: string;
}

function matchesLineage(
  row: { mission_id?: string; task_id?: string },
  filter: ModelPerformanceLineage
): boolean {
  return (
    row.mission_id?.toUpperCase() === filter.mission_id.toUpperCase() &&
    (filter.task_id === undefined || row.task_id === filter.task_id)
  );
}

export { resolveObservedModelId };

function evidencePath(legacyPath: string, scope?: ModelPerformanceScope): string {
  if (!scope) {
    return assertSafeRepositoryPath(pathResolver.shared(legacyPath), { allowMissingLeaf: true });
  }
  const tenant = boundTenant();
  if (isBoundTenantInvalid() || (tenant && scope.tenant_slug?.trim().toLowerCase() !== tenant)) {
    throw new Error('[MODEL_PERFORMANCE_SCOPE] evidence is outside the active tenant scope');
  }
  if (scope.tier === 'confidential' && !scope.tenant_slug?.trim()) {
    throw new Error('[MODEL_PERFORMANCE_SCOPE] confidential evidence requires a tenant');
  }
  const segments = storagePartitionSegments({
    kind: 'tier',
    tier: scope.tier,
    tenant: scope.tenant_slug,
  });
  if (scope.tier === 'personal') {
    // A personal mission reuses its own evaluations even when the caller also has an NHI.
    const mission = scope.mission_id?.trim();
    const owner = scope.nhi_id?.trim();
    if (mission) {
      pathResolver.assertMissionIdArgument(mission);
      segments.push('missions', mission.toUpperCase());
    } else if (owner) {
      segments.push('owners', createHash('sha256').update(owner).digest('hex'));
    } else {
      throw new Error('[MODEL_PERFORMANCE_SCOPE] personal evidence requires an owner or mission');
    }
  }
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(
      path.join(
        PARTITIONED_RUNTIME_STATE_ROOTS.model_performance,
        ...segments,
        legacyPath === FEEDBACK_PATH ? 'feedback' : 'outcomes',
        path.basename(legacyPath)
      )
    ),
    { allowMissingLeaf: true }
  );
}

export function modelRoleOutcomesPath(scope?: ModelPerformanceScope): string {
  return evidencePath(OUTCOMES_PATH, scope);
}

export function modelRoleFeedbackPath(scope?: ModelPerformanceScope): string {
  return evidencePath(FEEDBACK_PATH, scope);
}

export function modelPerformanceIndexPath(): string {
  return evidencePath(INDEX_PATH);
}

function withEvidenceLock<T>(scope: ModelPerformanceScope, run: () => T): T {
  const directory = path.dirname(path.dirname(modelRoleOutcomesPath(scope)));
  return withLockSync(
    'model-performance-' + createHash('sha256').update(directory).digest('hex'),
    run
  );
}

function keyFor(modelId: string, teamRole: string): string {
  return `${modelId.toLowerCase()}|${teamRole.toLowerCase()}`;
}

function outcomeKey(
  outcome: Pick<ModelRoleOutcome, 'mission_id' | 'task_id' | 'team_role' | 'model_id'>
): string {
  return JSON.stringify(
    [outcome.mission_id, outcome.task_id, outcome.team_role, outcome.model_id].map((value) =>
      String(value || '')
        .trim()
        .toLowerCase()
    )
  );
}

function scoreStatus(status: string): { success: number; review: number; blocked: number } {
  const normalized = status.toLowerCase();
  if (['done', 'completed', 'accepted'].includes(normalized)) {
    return { success: 1, review: 0, blocked: 0 };
  }
  if (['review', 'reviewed'].includes(normalized)) {
    return { success: 0, review: 1, blocked: 0 };
  }
  return { success: 0, review: 0, blocked: 1 };
}

function assertExactKeys(
  record: Record<string, unknown>,
  expected: readonly string[],
  label: string
): void {
  const expectedKeys = new Set(expected);
  const unknown = Object.keys(record).filter((key) => !expectedKeys.has(key));
  if (unknown.length > 0) {
    throw new Error(`${label} contains unknown field(s): ${unknown.join(', ')}`);
  }
}

function parsePerformanceRecord(value: unknown, label: string): ModelRolePerformance {
  const record = parseSafeJsonObjectValue(value, label);
  assertExactKeys(
    record,
    [
      'samples',
      'success',
      'review',
      'blocked',
      'success_rate',
      'feedback_samples',
      'average_rating',
    ],
    label
  );
  const counters = ['samples', 'success', 'review', 'blocked', 'feedback_samples'] as const;
  for (const field of counters) {
    const count = record[field];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`${label}.${field} must be a non-negative integer`);
    }
  }
  const successRate = record.success_rate;
  if (
    typeof successRate !== 'number' ||
    !Number.isFinite(successRate) ||
    successRate < 0 ||
    successRate > 1
  ) {
    throw new Error(`${label}.success_rate must be a number between 0 and 1`);
  }
  const averageRating = record.average_rating;
  if (
    typeof averageRating !== 'number' ||
    !Number.isFinite(averageRating) ||
    averageRating < 0 ||
    averageRating > 5
  ) {
    throw new Error(`${label}.average_rating must be a number between 0 and 5`);
  }
  return {
    samples: record.samples as number,
    success: record.success as number,
    review: record.review as number,
    blocked: record.blocked as number,
    success_rate: successRate,
    feedback_samples: record.feedback_samples as number,
    average_rating: averageRating,
  };
}

/** Parse the persisted model x role performance projection before routing uses it. */
export function parseModelPerformanceIndex(value: unknown): ModelPerformanceIndex {
  const root = parseSafeJsonObjectValue(value, 'model performance index');
  assertExactKeys(root, ['by_model_role'], 'model performance index');
  const byModelRole = parseSafeJsonObjectValue(
    root.by_model_role,
    'model performance index.by_model_role'
  );
  const parsed: Record<string, ModelRolePerformance> = {};
  for (const [key, valueForKey] of Object.entries(byModelRole)) {
    if (!key.trim() || !key.includes('|')) {
      throw new Error(`model performance index.by_model_role key must be "model|role": ${key}`);
    }
    parsed[key] = parsePerformanceRecord(
      valueForKey,
      `model performance index.by_model_role.${key}`
    );
  }
  return { by_model_role: parsed };
}

function readJsonl<T>(
  filePath: string,
  catalog: GovernedCatalog<T>,
  reader?: FoundationRangeReader | null,
  newestFirst = false
): Iterable<T> {
  if (reader === null || (!reader && !safeExistsSync(filePath))) return [];
  if (!reader && !safeLstat(filePath).isFile()) {
    throw new Error(`[MODEL_PERFORMANCE] record log must be a regular file: ${filePath}`);
  }
  // A scoped cache miss scans the very descriptors whose versions were checked.
  const source = reader
    ? {
        size: () => reader.size,
        readRange: (_file: string, position: number, length: number) =>
          reader.read(position, length),
      }
    : undefined;
  const scan = newestFirst ? readJsonLinesBackward<T> : streamJsonLines<T>;
  return scan(filePath, {
    source,
    onMalformed: 'skip',
    map: (value, lineNumber) => catalog.validate(value, `${filePath}:${lineNumber}`),
  });
}

function appendJsonl<T>(
  filePath: string,
  records: T[],
  catalog: GovernedCatalog<T>,
  scoped: boolean
): void {
  if (records.length === 0) return;
  safeMkdir(path.dirname(filePath), { recursive: true });
  if (safeExistsSync(filePath) && !safeLstat(filePath).isFile()) {
    throw new Error(`[MODEL_PERFORMANCE] record log must be a regular file: ${filePath}`);
  }
  let leadingNewline = scoped && !fileEndsWithNewline(filePath);
  for (const record of records) {
    appendJsonLine(filePath, catalog.validate(record, filePath), { leadingNewline });
    leadingNewline = false;
  }
}

export function recordModelRoleOutcomes(
  outcomes: ModelRoleOutcome[],
  scope?: ModelPerformanceScope
): void {
  if (!outcomes.length) return;
  if (scope) {
    const registered = loadModelRegistry().models;
    const confirmed = outcomes.flatMap((outcome) => {
      if (scope.mission_id && outcome.mission_id.toUpperCase() !== scope.mission_id.toUpperCase()) {
        throw new Error('[MODEL_PERFORMANCE_SCOPE] outcome mission does not match its source');
      }
      if (
        outcome.model_id_source !== 'provider_reported' ||
        !OBSERVED_STATUSES.has(outcome.final_status)
      )
        return [];
      const modelId = resolveObservedModelId(outcome.model_id, registered);
      return modelId ? [{ ...outcome, model_id: modelId }] : [];
    });
    if (confirmed.length) withEvidenceLock(scope, () => appendModelRoleOutcomes(confirmed, scope));
    return;
  }
  appendModelRoleOutcomes(outcomes);
}

function appendModelRoleOutcomes(
  outcomes: ModelRoleOutcome[],
  scope?: ModelPerformanceScope
): void {
  const valid = outcomes.filter((outcome) => outcome.model_id?.trim() && outcome.team_role?.trim());
  if (valid.length === 0) return;
  const outcomesPath = modelRoleOutcomesPath(scope);
  const catalog = modelRoleOutcomeCatalog(outcomesPath);
  const validated = valid.map((outcome) => catalog.validate(outcome, outcomesPath));
  const pending = new Set(validated.map(outcomeKey));
  const latestByOutcome = new Map<string, ModelRoleOutcome>();
  for (const previous of readJsonl(outcomesPath, catalog, undefined, true)) {
    if (scope && previous.model_id_source !== 'provider_reported') continue;
    const key = outcomeKey(previous);
    if (pending.delete(key)) latestByOutcome.set(key, previous);
    if (pending.size === 0) break;
  }
  const append = validated.filter((outcome) => {
    const key = outcomeKey(outcome);
    const previous = latestByOutcome.get(key);
    if (scope && previous && Date.parse(previous.recorded_at) > Date.parse(outcome.recorded_at))
      return false;
    latestByOutcome.set(key, outcome);
    return (
      !previous ||
      (scope && Date.parse(previous.recorded_at) < Date.parse(outcome.recorded_at)) ||
      previous.final_status !== outcome.final_status ||
      previous.provider !== outcome.provider
    );
  });
  appendJsonl(outcomesPath, append, catalog, Boolean(scope));
  if (scope) return;
  if (append.length > 0) {
    rebuildModelPerformanceIndex();
    return;
  }

  // Replays are common, but still repair a missing or invalid projection just
  // as the previous unconditional rebuild did.
  const indexPath = modelPerformanceIndexPath();
  if (!safeExistsSync(indexPath)) {
    rebuildModelPerformanceIndex();
    return;
  }
  try {
    loadModelPerformanceIndexAtPath(indexPath);
  } catch {
    rebuildModelPerformanceIndex();
  }
}

interface ModelRoleFeedbackInput {
  modelId: string;
  teamRole: string;
  rating: number;
  missionId?: string;
  taskId?: string;
  comment?: string;
  source?: 'user' | 'operator';
}

export class ModelRoleFeedbackValidationError extends Error {}

/** Validate and canonicalize a proposed rating without opening the journal for writing. */
export function prepareModelRoleFeedback(
  input: ModelRoleFeedbackInput,
  scope?: ModelPerformanceScope
): ModelRoleFeedback {
  const modelId = input.modelId.trim();
  const teamRole = input.teamRole.trim();
  if (!modelId) throw new ModelRoleFeedbackValidationError('modelId is required');
  if (modelId.length > MAX_MODEL_ID_LENGTH)
    throw new ModelRoleFeedbackValidationError('modelId is too long');
  if (!teamRole) throw new ModelRoleFeedbackValidationError('teamRole is required');
  if (teamRole.length > MAX_TEAM_ROLE_LENGTH)
    throw new ModelRoleFeedbackValidationError('teamRole is too long');
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    throw new ModelRoleFeedbackValidationError('rating must be an integer from 1 to 5');
  }
  if (input.missionId && input.missionId.trim().length > MAX_REFERENCE_LENGTH) {
    throw new ModelRoleFeedbackValidationError('missionId is too long');
  }
  if (input.taskId && input.taskId.trim().length > MAX_REFERENCE_LENGTH) {
    throw new ModelRoleFeedbackValidationError('taskId is too long');
  }
  if (input.comment && input.comment.trim().length > MAX_COMMENT_LENGTH) {
    throw new ModelRoleFeedbackValidationError('comment is too long');
  }
  if (input.source !== undefined && input.source !== 'user' && input.source !== 'operator') {
    throw new ModelRoleFeedbackValidationError('source must be user or operator');
  }
  if (
    scope?.mission_id &&
    input.missionId &&
    scope.mission_id.toUpperCase() !== input.missionId.trim().toUpperCase()
  ) {
    throw new Error('[MODEL_PERFORMANCE_SCOPE] feedback mission does not match its source');
  }
  const feedback: ModelRoleFeedback = {
    feedback_id: `MFB-${randomUUID().toUpperCase()}`,
    model_id: scope ? resolveObservedModelId(modelId) || modelId : modelId,
    team_role: teamRole,
    rating: input.rating as ModelRoleFeedback['rating'],
    ...(input.missionId?.trim() ? { mission_id: input.missionId.trim() } : {}),
    ...(input.taskId?.trim() ? { task_id: input.taskId.trim() } : {}),
    ...(input.comment?.trim() ? { comment: input.comment.trim() } : {}),
    source: input.source || 'user',
    recorded_at: nowIso(),
  };
  const feedbackPath = modelRoleFeedbackPath(scope);
  return modelRoleFeedbackCatalog(feedbackPath).validate(feedback, feedbackPath);
}

export function recordModelRoleFeedback(
  input: ModelRoleFeedbackInput,
  scope?: ModelPerformanceScope
): ModelRoleFeedback {
  const feedback = prepareModelRoleFeedback(input, scope);
  const feedbackPath = modelRoleFeedbackPath(scope);
  const append = () =>
    appendJsonl(feedbackPath, [feedback], modelRoleFeedbackCatalog(feedbackPath), Boolean(scope));
  if (scope) {
    withEvidenceLock(scope, append);
  } else {
    append();
    rebuildModelPerformanceIndex();
  }
  return feedback;
}

function aggregateModelPerformance(
  scope?: ModelPerformanceScope,
  journals?: { outcomes: FoundationRangeReader | null; feedback: FoundationRangeReader | null },
  filter?: ModelPerformanceLineage
): Record<string, ModelRolePerformance> {
  const byKey: Record<string, ModelRolePerformance> = {};
  const latestOutcomes = new Map<string, ModelRoleOutcome>();
  const outcomesPath = modelRoleOutcomesPath(scope);
  for (const outcome of readJsonl<ModelRoleOutcome>(
    outcomesPath,
    modelRoleOutcomeCatalog(outcomesPath),
    journals?.outcomes
  )) {
    if (!outcome.model_id || !outcome.team_role) continue;
    if (filter && !matchesLineage(outcome, filter)) continue;
    if (
      scope &&
      (outcome.model_id_source !== 'provider_reported' ||
        !OBSERVED_STATUSES.has(outcome.final_status))
    )
      continue;
    latestOutcomes.set(outcomeKey(outcome), outcome);
  }
  for (const outcome of latestOutcomes.values()) {
    if (!outcome.model_id || !outcome.team_role) continue;
    const bucket = (byKey[keyFor(outcome.model_id, outcome.team_role)] ||= {
      samples: 0,
      success: 0,
      review: 0,
      blocked: 0,
      success_rate: 0,
      feedback_samples: 0,
      average_rating: 0,
    });
    const scored = scoreStatus(String(outcome.final_status || ''));
    bucket.samples += 1;
    bucket.success += scored.success;
    bucket.review += scored.review;
    bucket.blocked += scored.blocked;
  }

  const feedbackPath = modelRoleFeedbackPath(scope);
  const seenFeedback = new Set<string>();
  for (const feedback of readJsonl<ModelRoleFeedback>(
    feedbackPath,
    modelRoleFeedbackCatalog(feedbackPath),
    journals?.feedback
  )) {
    if (
      !feedback.model_id ||
      !feedback.team_role ||
      (filter && !matchesLineage(feedback, filter)) ||
      (scope && seenFeedback.has(feedback.feedback_id))
    )
      continue;
    if (scope) seenFeedback.add(feedback.feedback_id);
    const bucket = (byKey[keyFor(feedback.model_id, feedback.team_role)] ||= {
      samples: 0,
      success: 0,
      review: 0,
      blocked: 0,
      success_rate: 0,
      feedback_samples: 0,
      average_rating: 0,
    });
    bucket.feedback_samples += 1;
    bucket.average_rating += feedback.rating;
  }

  for (const bucket of Object.values(byKey)) {
    bucket.success_rate =
      bucket.samples > 0 ? (bucket.success + bucket.review * 0.5) / bucket.samples : 0;
    if (bucket.feedback_samples > 0) {
      bucket.average_rating /= bucket.feedback_samples;
    }
  }

  return byKey;
}

export function rebuildModelPerformanceIndex(): Record<string, ModelRolePerformance> {
  const byKey = aggregateModelPerformance();
  const indexPath = modelPerformanceIndexPath();
  safeMkdir(path.dirname(indexPath), { recursive: true });
  const validated = performanceIndexCatalog(indexPath).validate(
    { by_model_role: byKey },
    indexPath
  );
  safeWriteFile(indexPath, JSON.stringify(validated, null, 2));
  cachedIndex = null;
  return byKey;
}

let cachedIndex: { loadedAt: number; byKey: Record<string, ModelRolePerformance> } | null = null;
const INDEX_CACHE_TTL_MS = 30_000;

// Cache one partition's numeric projection only. Histories with an unusually high
// number of distinct roles/models are served normally without retaining them.
const MAX_CACHED_MODEL_ROLE_PAIRS = 1024;
let lastScopedProjection:
  | {
      key: string;
      outcomeValidator?: ReturnType<typeof compileSchema>;
      feedbackValidator?: ReturnType<typeof compileSchema>;
      byKey: Record<string, ModelRolePerformance>;
    }
  | undefined;

/** Reopen both journals with the current caller's content permissions even on a cache hit.
 * Exact resource ceilings are evaluated on each scan, without sharing a previous projection. */
export function loadScopedModelPerformanceIndex(
  scope: ModelPerformanceScope,
  filter?: ModelPerformanceLineage
): Record<string, ModelRolePerformance> {
  if (!scope) throw new Error('[MODEL_PERFORMANCE_SCOPE] a scope is required');
  if (filter) {
    if (
      !filter.mission_id?.trim() ||
      (scope.mission_id && scope.mission_id.toUpperCase() !== filter.mission_id.toUpperCase()) ||
      (filter.task_id !== undefined && !filter.task_id.trim())
    ) {
      throw new Error(
        '[MODEL_PERFORMANCE_SCOPE] expected a matching mission and valid task filter'
      );
    }
    return aggregateModelPerformance(scope, undefined, filter);
  }
  const io = getFoundationIo();
  const open = io.openRangeReader;
  if (!open || currentResourceAccessScope()) return aggregateModelPerformance(scope);
  const outcomesPath = modelRoleOutcomesPath(scope);
  const feedbackPath = modelRoleFeedbackPath(scope);
  const openJournal = (file: string) => {
    if (!safeExistsSync(file)) return null;
    try {
      return open.call(io, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  };
  const outcomes = openJournal(outcomesPath);
  let feedback: FoundationRangeReader | null = null;
  try {
    feedback = openJournal(feedbackPath);
    const key =
      (!outcomes || outcomes.version) && (!feedback || feedback.version)
        ? JSON.stringify([outcomesPath, outcomes?.version, feedback?.version])
        : undefined;
    // A schema repair or tightening must invalidate a snapshot of unchanged journals.
    const outcomeValidator = outcomes?.size ? compileSchema(OUTCOME_SCHEMA_PATH) : undefined;
    const feedbackValidator = feedback?.size ? compileSchema(FEEDBACK_SCHEMA_PATH) : undefined;
    if (
      key &&
      lastScopedProjection?.key === key &&
      lastScopedProjection.outcomeValidator === outcomeValidator &&
      lastScopedProjection.feedbackValidator === feedbackValidator
    ) {
      return structuredClone(lastScopedProjection.byKey);
    }
    const byKey = aggregateModelPerformance(scope, { outcomes, feedback });
    const pairs = Object.keys(byKey);
    lastScopedProjection =
      key &&
      pairs.length <= MAX_CACHED_MODEL_ROLE_PAIRS &&
      pairs.every((pair) => pair.length <= MAX_MODEL_ID_LENGTH + MAX_TEAM_ROLE_LENGTH + 1)
        ? { key, outcomeValidator, feedbackValidator, byKey: structuredClone(byKey) }
        : undefined;
    return byKey;
  } finally {
    try {
      feedback?.close();
    } finally {
      outcomes?.close();
    }
  }
}

export function resetModelPerformanceIndexCache(): void {
  cachedIndex = null;
  lastScopedProjection = undefined;
}

/** Load every validated model x role performance bucket for read-only consumers. */
export function loadModelPerformanceIndex(): Record<string, ModelRolePerformance> {
  const indexPath = modelPerformanceIndexPath();
  if (!safeExistsSync(indexPath)) return {};
  return loadModelPerformanceIndexAtPath(indexPath).by_model_role;
}

/** Load a model performance projection through the governed catalog boundary. */
export function loadModelPerformanceIndexAtPath(filePath: string): ModelPerformanceIndex {
  const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: true });
  if (!safeLstat(safeFilePath).isFile()) {
    throw new Error(`[MODEL_PERFORMANCE] index must be a regular file: ${filePath}`);
  }
  const indexed = performanceIndexCatalog(safeFilePath).load();
  return parseModelPerformanceIndex(indexed);
}

export function getModelRolePerformance(
  modelId: string,
  teamRole: string,
  scope?: ModelPerformanceScope
): ModelRolePerformance | null {
  if (scope) {
    try {
      const registeredId = resolveObservedModelId(modelId) || modelId;
      return loadScopedModelPerformanceIndex(scope)[keyFor(registeredId, teamRole)] || null;
    } catch {
      return null;
    }
  }
  const now = Date.now();
  if (!cachedIndex || now - cachedIndex.loadedAt > INDEX_CACHE_TTL_MS) {
    let byKey: Record<string, ModelRolePerformance> = {};
    try {
      byKey = loadModelPerformanceIndex();
    } catch {
      byKey = {};
    }
    cachedIndex = { loadedAt: now, byKey };
  }
  return cachedIndex.byKey[keyFor(modelId, teamRole)] || null;
}

/**
 * Keep learned preference bounded and silent until there is enough evidence.
 * Explicit role/model preferences still outweigh this small adjustment.
 */
export function modelPerformanceScoreAdjustment(
  modelId: string,
  teamRole: string,
  scope?: ModelPerformanceScope
): number {
  return modelRolePerformanceAdjustment(getModelRolePerformance(modelId, teamRole, scope));
}

export function modelRolePerformanceAdjustment(
  performance: ModelRolePerformance | null | undefined
): number {
  if (!performance) return 0;
  const evidenceSamples = performance.samples + performance.feedback_samples;
  if (evidenceSamples < MODEL_PERFORMANCE_MIN_SAMPLES) return 0;
  return Math.round((modelRoleQualityScore(performance) - 0.5) * 8);
}

export function modelRoleQualityScore(performance: ModelRolePerformance): number {
  const ratingScore =
    performance.feedback_samples > 0 ? performance.average_rating / 5 : performance.success_rate;
  return performance.samples > 0 ? performance.success_rate * 0.7 + ratingScore * 0.3 : ratingScore;
}
