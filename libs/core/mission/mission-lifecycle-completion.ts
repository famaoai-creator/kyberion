/**
 * Mission completion preparation: evidence collection, deliverable publication,
 * task reconciliation, and goal/repair task materialization.
 */

import { guardSupersedeState } from './mission-next-tasks-supersede-guard.js';
import * as path from 'node:path';
import { createActuatorTrace } from '../actuator/actuator-trace.js';
import * as customerResolver from '../authn/stance-resolver.js';
import * as pathResolver from '../path-resolver.js';
import { findMissionPath } from '../path-resolver.js';
import { logger } from '../core.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import {
  assertSafeRepositoryPath,
  safeAppendFileSync,
  safeCopyFileSync,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
  safeStat,
  safeWriteFile,
} from '../secure-io.js';
import {
  loadVolatileSidecarAtPath,
  saveVolatileSidecarAtPath,
  volatileSidecarPath,
} from '../knowledge/volatile-knowledge.js';
import {
  evaluateArtifactReviews,
  hashArtifactForReview,
  inferArtifactReviewKind,
  loadArtifactReviewReceipt,
  receiptToArtifactReviewDecision,
} from '../workforce/artifact-review.js';
import { loadState } from './mission-state.js';
import { isSupersedeProven, isSupersedeProvenForGate } from './mission-task-supersede-proof.js';
import { nowIso } from '../foundation/time.js';
import { readTextFile } from '../foundation/text.js';
import type { IntentReconciliationInput } from '../intent/intent-reconciliation.js';
import {
  loadMissionNextTaskObjectsAtPath,
  validateMissionNextTaskObjects,
} from './mission-next-task-reader.js';
import {
  provisionMissionEntry,
  writeProvisionedJsonFrom,
} from './mission-orchestration-journal.js';

const DELIVERY_PACK_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/delivery-pack.schema.json'
);
const deliveryPackCatalog = defineCatalog<Record<string, unknown>>({
  id: 'delivery-pack',
  path: DELIVERY_PACK_SCHEMA_PATH,
  schema: DELIVERY_PACK_SCHEMA_PATH,
});

function safeMissionDir(missionDir: string, allowMissingLeaf = false): string {
  return assertSafeRepositoryPath(missionDir, { allowMissingLeaf });
}

function safeMissionPath(
  missionDir: string,
  relativePath: string,
  allowMissingLeaf = false
): string {
  const safeDir = safeMissionDir(missionDir, allowMissingLeaf);
  if (path.isAbsolute(relativePath)) {
    throw new Error(
      `[RESOURCE_PATH_SCOPE] mission-relative path must not be absolute: ${relativePath}`
    );
  }
  const resolved = path.resolve(safeDir, relativePath);
  if (resolved !== safeDir && !resolved.startsWith(`${safeDir}${path.sep}`)) {
    throw new Error(
      `[RESOURCE_PATH_SCOPE] mission path escapes mission directory: ${relativePath}`
    );
  }
  return assertSafeRepositoryPath(resolved, { allowMissingLeaf });
}

function requireSafeMissionId(missionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(missionId)) {
    throw new Error(`[RESOURCE_PATH_SCOPE] invalid mission id: ${missionId}`);
  }
  return missionId;
}

export function collectMissionEvidence(missionDir: string): Array<{ ref: string; text?: string }> {
  const safeDir = safeMissionDir(missionDir, true);
  const evidenceDir = safeMissionPath(safeDir, 'evidence', true);
  if (!safeExistsSync(evidenceDir)) return [];
  return safeReaddir(evidenceDir)
    .filter((entry) => entry !== '.gitkeep')
    .map((entry) => safeMissionPath(safeDir, path.join('evidence', entry)))
    .filter((ref) => {
      try {
        return safeStat(ref).isFile();
      } catch {
        return false;
      }
    })
    .map((ref) => {
      let text: string | undefined;
      try {
        text = readTextFile(ref).slice(0, 2000);
      } catch (err) {
        logger.warn(`[mission-lifecycle] suppressed error in collectMissionEvidence: ${err}`);
      }
      return { ref, text };
    });
}
export interface MissionCompletionReconciliationContext {
  reconciliationInput: IntentReconciliationInput;
  completionGoal: { summary: string; success_condition: string };
  evidence: Array<{ ref: string; text?: string }>;
  evidenceRefs: string[];
}

/**
 * SO-04: the exact `reconciliationInput` construction `finishMission` below
 * builds from mission state + evidence, extracted so the surface-steering
 * finish verb (`libs/core/surface/surface-mission-steering.ts`) can run the SAME
 * IL-04 check BEFORE it ever calls the lifecycle facade's `finish`, using
 * the identical goal/evidence shape instead of re-deriving its own —
 * avoiding drift between "what the CLI-owned finish path checks" and "what
 * the surface-owned finish verb checks". Accepts pre-loaded state/missionDir
 * so `finishMission` (which already loaded both) doesn't re-read them.
 */
export function buildMissionCompletionReconciliationInput(
  missionId: string,
  preloaded?: { state?: ReturnType<typeof loadState>; missionDir?: string | null }
): MissionCompletionReconciliationContext | null {
  const upperId = missionId.toUpperCase();
  const missionDir =
    preloaded?.missionDir !== undefined ? preloaded.missionDir : findMissionPath(upperId);
  if (!missionDir) return null;
  const state = preloaded?.state !== undefined ? preloaded.state : loadState(upperId);
  if (!state) return null;

  const evidence = collectMissionEvidence(missionDir);
  // Repo-relative refs: absolute paths embed the operator's machine layout in
  // the shared inbox store — a path must travel with the repo, not the host.
  const evidenceRefs = evidence.map((item) =>
    pathResolver.toRepoRelative(item.ref).split(path.sep).join('/')
  );
  const completionGoal = {
    summary:
      state.intent?.goal_summary ||
      state.outcome_contract?.requested_result ||
      `Mission ${upperId}`,
    success_condition:
      state.intent?.success_condition ||
      state.outcome_contract?.success_criteria?.join('; ') ||
      state.outcome_contract?.requested_result ||
      `Mission ${upperId}`,
  };
  return {
    reconciliationInput: {
      goal: completionGoal,
      evidenceRefs,
      requestedResult: state.outcome_contract?.requested_result,
    },
    completionGoal,
    evidence,
    evidenceRefs,
  };
}

export function publishMeetingDeliverablesIfNeeded(input: {
  missionId: string;
  missionDir: string;
  state: any;
  completionNextAction: any;
  traceCtx: ReturnType<typeof createActuatorTrace>;
}): void {
  if (input.state.mission_type !== 'meeting_facilitation') return;

  let activeCustomerSlug: string | null = null;
  try {
    activeCustomerSlug = customerResolver.activeStance(process.env);
  } catch (err: any) {
    logger.warn(
      `⚠️ [DELIVERY] Meeting deliverables skipped for ${input.missionId}: ${err?.message || err}`
    );
    input.traceCtx.addEvent('meeting_delivery.skipped', {
      reason: 'invalid_customer_slug',
    });
    return;
  }

  const tenantSlug = String(input.state.tenant_slug || '').trim();
  if (!tenantSlug || !activeCustomerSlug || activeCustomerSlug !== tenantSlug) {
    input.traceCtx.addEvent('meeting_delivery.skipped', {
      reason: !tenantSlug ? 'missing_tenant_slug' : 'customer_mismatch',
    });
    return;
  }

  const stanceRoot = customerResolver.stanceRoot('', process.env);
  if (!stanceRoot || !safeExistsSync(stanceRoot)) {
    logger.warn(
      `⚠️ [DELIVERY] Meeting deliverables skipped for ${input.missionId}: customer root missing for ${tenantSlug}.`
    );
    input.traceCtx.addEvent('meeting_delivery.skipped', {
      reason: 'customer_root_missing',
    });
    return;
  }

  const safeMissionPathRoot = safeMissionDir(input.missionDir);
  const safeCustomerRoot = assertSafeRepositoryPath(stanceRoot);
  const safeMissionId = requireSafeMissionId(input.missionId);
  const evidenceDir = safeMissionPath(safeMissionPathRoot, 'evidence');
  const deliverablesRoot = assertSafeRepositoryPath(path.join(safeCustomerRoot, 'deliverables'), {
    allowMissingLeaf: true,
  });
  const missionDeliverablesDir = assertSafeRepositoryPath(
    path.join(deliverablesRoot, safeMissionId),
    { allowMissingLeaf: true }
  );
  safeMkdir(missionDeliverablesDir, { recursive: true });

  const copiedArtifacts: Array<{ kind: string; path: string; description: string }> = [];
  const copyArtifact = (relativeName: string, kind: string, description: string): void => {
    const sourcePath = assertSafeRepositoryPath(path.join(evidenceDir, relativeName));
    if (!safeExistsSync(sourcePath)) return;
    if (!safeLstat(sourcePath).isFile()) {
      throw new Error(`[DELIVERY_RESOURCE] evidence must be a regular file: ${sourcePath}`);
    }
    const destinationPath = assertSafeRepositoryPath(
      path.join(missionDeliverablesDir, relativeName),
      { allowMissingLeaf: true }
    );
    safeMkdir(path.dirname(destinationPath), { recursive: true });
    safeCopyFileSync(sourcePath, destinationPath);
    copiedArtifacts.push({
      kind,
      path: path.relative(safeCustomerRoot, destinationPath),
      description,
    });
  };

  copyArtifact('minutes.md', 'minutes', 'Meeting minutes for the follow-up delivery.');
  copyArtifact(
    'action-items.jsonl',
    'action-items',
    'Structured action items captured from the meeting.'
  );
  copyArtifact(
    'meeting-followup-pack.json',
    'delivery-pack-source',
    'Pipeline-generated follow-up pack.'
  );

  if (copiedArtifacts.length === 0) {
    logger.warn(
      `⚠️ [DELIVERY] Meeting deliverables skipped for ${input.missionId}: no follow-up evidence found under ${evidenceDir}.`
    );
    input.traceCtx.addEvent('meeting_delivery.skipped', {
      reason: 'no_followup_evidence',
    });
    return;
  }

  let minutesExcerpt = '';
  const minutesPath = assertSafeRepositoryPath(path.join(missionDeliverablesDir, 'minutes.md'));
  if (safeExistsSync(minutesPath)) {
    if (!safeLstat(minutesPath).isFile()) {
      throw new Error(`[DELIVERY_RESOURCE] minutes must be a regular file: ${minutesPath}`);
    }
    const minutes = readTextFile(minutesPath);
    minutesExcerpt = minutes.split(/\r?\n/u).slice(0, 8).join('\n').trim();
  }

  const summary = [
    `Meeting follow-up delivered for ${input.missionId} to customer ${tenantSlug}.`,
    input.completionNextAction?.request || input.state.outcome_contract?.requested_result || '',
  ]
    .filter(Boolean)
    .join(' ');
  const pack = {
    kind: 'delivery-pack',
    pack_id: `${input.missionId}-meeting-delivery`,
    summary,
    request_text:
      input.completionNextAction?.request || input.state.outcome_contract?.requested_result,
    ...(minutesExcerpt ? { conversation_summary: minutesExcerpt } : {}),
    recommended_next_action: input.completionNextAction?.next_step,
    artifacts_by_role: {
      primary: [
        path.relative(safeCustomerRoot, path.join(missionDeliverablesDir, 'delivery-summary.md')),
      ],
      evidence: copiedArtifacts.map((artifact) => artifact.path),
    },
    artifacts: copiedArtifacts.map((artifact, index) => ({
      id: `${input.missionId}-${index + 1}`,
      kind: artifact.kind,
      path: artifact.path,
      description: artifact.description,
    })),
  };

  safeWriteFile(
    assertSafeRepositoryPath(path.join(missionDeliverablesDir, 'delivery-summary.md'), {
      allowMissingLeaf: true,
    }),
    [
      `# Meeting Delivery Summary`,
      ``,
      `- Mission: ${input.missionId}`,
      `- Tenant: ${tenantSlug}`,
      `- Summary: ${summary}`,
      `- Deliverables:`,
      ...copiedArtifacts.map((artifact) => `  - ${artifact.path} (${artifact.kind})`),
    ].join('\n')
  );
  const deliveryPackPath = assertSafeRepositoryPath(
    path.join(missionDeliverablesDir, 'delivery-pack.json'),
    { allowMissingLeaf: true }
  );
  const validatedPack = deliveryPackCatalog.validate(pack, deliveryPackPath);
  safeWriteFile(deliveryPackPath, JSON.stringify(validatedPack, null, 2));

  const deliveryLogPath = assertSafeRepositoryPath(
    path.join(deliverablesRoot, 'delivery-log.jsonl'),
    {
      allowMissingLeaf: true,
    }
  );
  safeAppendFileSync(
    deliveryLogPath,
    `${JSON.stringify({
      mission_id: input.missionId,
      tenant_slug: tenantSlug,
      delivered_at: nowIso(),
      deliverable_dir: path.relative(pathResolver.rootDir(), missionDeliverablesDir),
      artifacts: copiedArtifacts.map((artifact) => artifact.path),
      summary,
    })}\n`
  );

  input.traceCtx.addEvent('meeting_delivery.published', {
    artifact_count: copiedArtifacts.length,
  });
  logger.info(
    `📦 [DELIVERY] Published meeting deliverables for ${input.missionId} to ${path.relative(
      pathResolver.rootDir(),
      missionDeliverablesDir
    )}.`
  );
}

export function extractPromotableMissionMemory(raw: string): string | null {
  const lines = raw.split(/\r?\n/u);
  const collected: string[] = [];
  let capturing = false;

  for (const line of lines) {
    if (/^##\s+(Decisions|Lessons Learned)\s*$/iu.test(line.trim())) {
      capturing = true;
      continue;
    }
    if (capturing && /^##\s+/u.test(line.trim())) {
      capturing = false;
    }
    const t = line.trim();
    if (capturing && t && !(t.startsWith('<!--') && t.endsWith('-->'))) {
      collected.push(t);
    }
  }

  const summary = collected.join('\n').trim();
  return summary ? summary.slice(0, 1200) : null;
}

export function updateMissionMemorySidecar(mdPath: string, candidateId: string): void {
  const safeMarkdownPath = assertSafeRepositoryPath(mdPath, { allowMissingLeaf: true });
  const sidecarPath = volatileSidecarPath(safeMarkdownPath);
  if (!safeExistsSync(sidecarPath)) return;
  if (!safeStat(sidecarPath).isFile()) {
    throw new Error(`Volatile knowledge sidecar must be a regular file: ${sidecarPath}`);
  }
  const sidecar = loadVolatileSidecarAtPath(sidecarPath);
  if (!sidecar) throw new Error(`Invalid volatile knowledge sidecar at ${sidecarPath}`);
  saveVolatileSidecarAtPath(sidecarPath, {
    ...sidecar,
    promotion_candidate_id: candidateId,
    status: 'nominated',
    updated_at: nowIso(),
  });
}

export function readMissionNextTasks(
  missionDir: string,
  options: { strict?: boolean } = {}
): Array<Record<string, unknown>> {
  const nextTasksPath = safeMissionPath(missionDir, 'NEXT_TASKS.json', true);
  if (!safeExistsSync(nextTasksPath)) {
    if (options.strict)
      throw new Error(`[MISSION_NEXT_TASKS] missing task board: ${nextTasksPath}`);
    return [];
  }
  try {
    const tasks = loadMissionNextTaskObjectsAtPath(
      nextTasksPath,
      path.basename(safeMissionDir(missionDir, true))
    );
    if (tasks === null && options.strict)
      throw new Error(`[MISSION_NEXT_TASKS] invalid task board: ${nextTasksPath}`);
    return tasks || [];
  } catch (error) {
    if (options.strict) throw error;
    return [];
  }
}

/**
 * The next board, given the board on disk; `undefined` leaves the board as it is.
 * It runs under the board's writer lease, so it must not write the board itself.
 */
export type MissionNextTasksUpdate = (
  onDisk: Array<Record<string, unknown>>
) => Array<Record<string, unknown>> | undefined;

export interface MissionNextTasksWriteOptions {
  /** supersede-task's own write: it may introduce a `superseded` task. */
  allowSupersede?: boolean;
  /**
   * A board rebuilt from canonical state may carry a `superseded` task the
   * mission proves (an approved supersede-task record); an unproven one is
   * still dropped.
   */
  acceptProvenSupersede?: boolean;
}

/**
 * The one writer of a mission's NEXT_TASKS.json. The board on disk is read
 * under the writer lease, right before the write, and keeps every supersede a
 * stale in-memory copy would undo (M2, {@link guardSupersedeState}); only
 * supersede-task passes `allowSupersede`. An update function is applied to
 * that same board, so no other writer lands between its read and its write.
 * Returns whether the board was written.
 */
export function writeMissionNextTasks(
  missionDir: string,
  tasks: Array<Record<string, unknown>> | MissionNextTasksUpdate,
  options: MissionNextTasksWriteOptions = {}
): boolean {
  const nextTasksPath = safeMissionPath(missionDir, 'NEXT_TASKS.json', true);
  const missionId = path.basename(safeMissionDir(missionDir, true));
  const written = writeProvisionedJsonFrom({
    missionId,
    filePath: nextTasksPath,
    targetPath: 'NEXT_TASKS.json',
    missionPathHint: missionDir,
    build: () => {
      const onDisk = readMissionNextTasks(missionDir);
      // The update gets its own copy: one that edits it in place must not
      // change the board the supersede guard compares against.
      const incoming = typeof tasks === 'function' ? tasks(structuredClone(onDisk)) : tasks;
      if (!incoming) return undefined;
      return provisionMissionEntry(
        validateMissionNextTaskObjects(
          guardSupersedeState(missionId, incoming, onDisk, {
            allowSupersede: options.allowSupersede,
            ...(options.acceptProvenSupersede
              ? {
                  isSupersedeProven: (task: object) => isSupersedeProven(missionId, task),
                }
              : {}),
          }),
          nextTasksPath
        )
      );
    },
  });
  return written !== undefined;
}

export const MISSION_TASK_COMPLETED_STATUSES = new Set([
  'done',
  'completed',
  'accepted',
  'reviewed',
]);

/**
 * A task `mission_controller supersede-task` replaced with another task
 * (human-approved). It never ran to success, so it never satisfies a
 * dependency (its dependents were rewritten to the replacement) — but it no
 * longer keeps the mission open either.
 */
export const MISSION_TASK_SUPERSEDED_STATUS = 'superseded';

/** Statuses that close a task for the finish gate: completed ∪ superseded. */
export const MISSION_TASK_CLOSED_STATUSES: ReadonlySet<string> = new Set([
  ...MISSION_TASK_COMPLETED_STATUSES,
  MISSION_TASK_SUPERSEDED_STATUS,
]);

/**
 * Is the task closed for a reader that grants authority on it (finish gate,
 * record-evidence auto-complete)? Completed, or superseded with the
 * mission-side proof ({@link isSupersedeProvenForGate}); an unproven
 * `superseded` status counts as pending.
 */
export function isTaskClosedForGate(
  missionDir: string,
  task: Record<string, unknown>,
  reader: string
): boolean {
  const status = String(task.status || 'planned').toLowerCase();
  if (MISSION_TASK_COMPLETED_STATUSES.has(status)) return true;
  if (status !== MISSION_TASK_SUPERSEDED_STATUS) return false;
  return isSupersedeProvenForGate(path.basename(missionDir), String(task.task_id || ''), reader);
}

/**
 * Why a write must not touch this task, or null. ANY `superseded` status is
 * refused (N1): a proven one names its replacement; an unproven one (a hand
 * edit, or a proof that cannot be read right now) asks the operator to repair
 * it — completing it would erase the supersede record. Gates still count an
 * unproven supersede as pending ({@link isTaskClosedForGate}).
 */
export function supersededTaskRefusal(
  missionDir: string,
  task: Record<string, unknown> | null | undefined,
  reader: string
): string | null {
  if (!task || !isTaskSuperseded(task)) return null;
  const missionId = path.basename(missionDir).toUpperCase();
  const taskId = String(task.task_id || '');
  const record =
    task.superseded && typeof task.superseded === 'object'
      ? (task.superseded as Record<string, unknown>)
      : {};
  const by = typeof record.by_task_id === 'string' ? record.by_task_id : '';
  if (isTaskProvenSuperseded(missionDir, task, reader)) {
    return `Task ${taskId} of ${missionId} is superseded${by ? ` by ${by}` : ''}; record it on the replacement task.`;
  }
  return `Task ${taskId} of ${missionId} has status superseded but the supersede is not proven (no approved supersede-task record could be verified) — repair it: re-run pnpm mission supersede-task ${missionId} ${taskId} --by ${by || '<new_task_id>'} --reason <text> --approval-request-id <id> with its approval, or restore the task's status; it is not completed meanwhile.`;
}

/** Is the task superseded with the mission-side proof (not just its status)? */
export function isTaskProvenSuperseded(
  missionDir: string,
  task: Record<string, unknown> | null | undefined,
  reader: string
): boolean {
  return Boolean(task) && isTaskSuperseded(task) && isTaskClosedForGate(missionDir, task!, reader);
}

/** Was the task replaced by `supersede-task` (status, case-insensitive)? */
export function isTaskSuperseded(task: { status?: unknown } | null | undefined): boolean {
  return String(task?.status || '').toLowerCase() === MISSION_TASK_SUPERSEDED_STATUS;
}

/**
 * A review-kind task — identified the same way `mission-process-task-expansion.ts`
 * and `mission-governance.ts`'s artifact-review gate independently do, ORed
 * together since neither alone is authoritative across every task origin
 * (process-template expansion always sets `phase_kind`; hand-authored /
 * dispatched tasks may only set `assigned_to.role` or `review_target`).
 */
export function isReviewKindTask(task: Record<string, unknown>): boolean {
  if (task.phase_kind === 'review') return true;
  const role = String((task.assigned_to as { role?: string } | undefined)?.role || '')
    .trim()
    .toLowerCase();
  if (role === 'reviewer' || role === 'qa') return true;
  return typeof task.review_target === 'string' && task.review_target.length > 0;
}

/**
 * Review-kind tasks require a real `ArtifactReviewReceipt` (see
 * `recordArtifactReview` in `mission-maintenance.ts`), not bare file
 * existence — a file merely existing at the expected review path proves
 * nothing about whether a review actually happened, let alone by the right
 * team composition. This closes exactly the gap an adversarial review of
 * this mission's own process found: `echo '# review' > REVIEW-x.md` +
 * plain `record-evidence` previously satisfied a review task with zero
 * review having occurred.
 *
 * Independence defaults to REQUIRED even when no `artifact_review_profile`
 * is set (fail-safe): a review task with no profile at all has not been
 * through `recordArtifactReview`, so it has no receipt either and this
 * returns false regardless.
 */
function isReviewTaskSatisfied(
  missionDir: string,
  task: Record<string, unknown>,
  requireIdentityBinding = false
): boolean {
  const receiptRef = String(task.artifact_review_receipt || '').trim();
  if (!receiptRef) return false;
  let receiptPath: string;
  try {
    receiptPath = safeMissionPath(missionDir, receiptRef);
  } catch {
    return false;
  }
  if (!safeExistsSync(receiptPath)) return false;

  try {
    const receipt = loadArtifactReviewReceipt(receiptPath);
    if (
      requireIdentityBinding &&
      (receipt.mission_id.toUpperCase() !== path.basename(missionDir).toUpperCase() ||
        receipt.review_task_id !== task.task_id)
    )
      return false;
    const reviewTargetId = String(task.review_target || '');
    if (reviewTargetId && receipt.review_target_task_id !== reviewTargetId) return false;

    // receipt.artifact.path is repo-root-relative (matches
    // validateMissionArtifactReviewGate's pathResolver.rootResolve and
    // mission-governance.test.ts's convention), not mission-relative.
    const artifactPath = assertSafeRepositoryPath(pathResolver.rootResolve(receipt.artifact.path));
    if (!safeExistsSync(artifactPath)) return false;
    const currentSha256 = hashArtifactForReview(artifactPath);

    const profile = task.artifact_review_profile as
      | {
          implementer_agent_ids?: string[];
          independence_required?: boolean;
          required_reviewer_roles?: string[];
          artifact_path?: string;
          artifact_sha256?: string;
          artifact_kind?: string;
        }
      | undefined;

    // Exact projection binding is opt-in; legacy mutation semantics are unchanged.
    if (
      requireIdentityBinding &&
      (receipt.artifact.kind !== inferArtifactReviewKind(receipt.artifact.path) ||
        (profile?.artifact_path && receipt.artifact.path !== profile.artifact_path) ||
        (profile?.artifact_sha256 && receipt.artifact.sha256 !== profile.artifact_sha256) ||
        (profile?.artifact_kind && receipt.artifact.kind !== profile.artifact_kind))
    )
      return false;

    const evaluation = evaluateArtifactReviews({
      artifacts: [
        { path: receipt.artifact.path, sha256: currentSha256, kind: receipt.artifact.kind },
      ],
      reviews: [receiptToArtifactReviewDecision(receipt)],
      requiredReviewerRoles: profile?.required_reviewer_roles || [],
      implementerAgentIds: profile?.implementer_agent_ids || [],
      requireIndependence: profile?.independence_required !== false,
    });
    return evaluation.ready;
  } catch {
    return false;
  }
}

/**
 * A task is auto-completable once its own deliverable file exists AND every
 * dependency it lists is already in a completed status. This is the same
 * bar `evaluateMissionFinishExitGate` already trusts for `repair-`/`goal-gap-`
 * tasks; `tryAutoCompleteTaskFromEvidence` below applies it more generally,
 * gated on an explicit `record-evidence` call rather than bare file presence
 * at finish-time — the explicit, task_id-scoped act of recording evidence is
 * what makes trusting a deliverable-exists check safe for a normal task.
 *
 * Review-kind tasks are held to a strictly higher bar (see
 * `isReviewTaskSatisfied`): deliverable existence is necessary but not
 * sufficient for them.
 * Read-only closure projections additionally require exact receipt mission/task
 * identity via `requireReviewIdentityBinding`; the legacy mutation callers keep
 * their existing semantics and their independent finish-time governance gate.
 */
export function isTaskDeliverableSatisfied(
  missionDir: string,
  task: Record<string, unknown>,
  statusByTaskId: Map<string, string>,
  options: { requireReviewIdentityBinding?: boolean } = {}
): boolean {
  const taskId = String(task.task_id || '');
  const dependencies = Array.isArray(task.dependencies)
    ? task.dependencies
        .map((dependency) => String(dependency))
        .filter((dependency) => dependency !== taskId)
    : [];
  const deliverable = String(task.deliverable || task.target_path || '');
  const dependenciesComplete = dependencies.every((dependency) =>
    MISSION_TASK_COMPLETED_STATUSES.has(statusByTaskId.get(dependency) || 'planned')
  );
  let deliverablePath: string | null = null;
  if (deliverable.length > 0) {
    try {
      deliverablePath = safeMissionPath(missionDir, deliverable);
    } catch {
      deliverablePath = null;
    }
  }
  const deliverableExists = Boolean(deliverablePath && safeExistsSync(deliverablePath));
  if (!dependenciesComplete || !deliverableExists) return false;
  if (isReviewKindTask(task))
    return isReviewTaskSatisfied(missionDir, task, options.requireReviewIdentityBinding);
  return true;
}

/**
 * Called from `record-evidence` (see `mission-maintenance.ts`) so the flow
 * `execution.md` already documents — checkpoint + record-evidence per task —
 * actually closes the task out in `NEXT_TASKS.json`, instead of only
 * appending to the execution ledger and leaving `finish` to fail with
 * "Pending tasks remain" until the agent separately discovers `reconcile-work`.
 * No-ops (returns `completed: false`) when the task is unknown, already
 * completed, or its deliverable/dependencies aren't actually satisfied yet —
 * recording evidence for a task never rubber-stamps a task whose deliverable
 * doesn't exist. The checks (deliverables, review receipts, the options'
 * callbacks) run on a snapshot of the board, outside its writer lease, so a
 * long cascade cannot hold the lease past its timeout; the completions are
 * then written under the lease only if the board still equals that snapshot.
 * A board changed in between (a worker's status write) is re-checked; after
 * {@link AUTO_COMPLETE_SNAPSHOT_ATTEMPTS} changed snapshots the checks run
 * under the lease, as before. The callbacks must not write the board.
 */
export function tryAutoCompleteTaskFromEvidence(
  missionDir: string,
  taskId: string,
  options: AutoCompleteOptions = {}
): AutoCompleteResult {
  for (let attempt = 0; attempt < AUTO_COMPLETE_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const snapshot = readMissionNextTasks(missionDir);
    const snapshotJson = JSON.stringify(snapshot);
    const planned = autoCompleteOnBoard(missionDir, snapshot, taskId, options);
    if (!planned.completed) return planned;
    const completedIds = new Set([taskId, ...planned.cascaded]);
    let unchanged = false;
    writeMissionNextTasks(missionDir, (onDisk) => {
      if (JSON.stringify(onDisk) !== snapshotJson) return undefined;
      unchanged = true;
      for (const task of onDisk) {
        if (completedIds.has(String(task.task_id || ''))) task.status = 'completed';
      }
      return onDisk;
    });
    if (unchanged) return planned;
  }
  let result: AutoCompleteResult = {
    completed: false,
    reason: `task '${taskId}' not found in NEXT_TASKS.json`,
    cascaded: [],
  };
  writeMissionNextTasks(missionDir, (nextTasks) => {
    result = autoCompleteOnBoard(missionDir, nextTasks, taskId, options);
    return result.completed ? nextTasks : undefined;
  });
  return result;
}

/** Snapshots auto-complete checks outside the board lease before it checks under it. */
const AUTO_COMPLETE_SNAPSHOT_ATTEMPTS = 3;

interface AutoCompleteOptions {
  /**
   * CD-09: a task waiting for a customer decision (unresolved
   * requires_customer hold) is never auto-completed, nor cascaded.
   */
  isHeld?: (taskId: string) => boolean;
  /** A caller may require task-specific provenance before adopting a dependent's output. */
  canCascade?: (taskId: string) => boolean;
  /** Only supplied after the canonical claim fence hashes this exact source target. Never cascaded. */
  verifiedSourceTarget?: string;
}

export interface TaskCompletionBlockers {
  /** Mission-relative deliverable path that does not exist yet. */
  missing_deliverable?: string;
  /** The task declares neither `deliverable` nor `target_path`. */
  deliverable_unset?: boolean;
  /** Dependency task ids not completed yet (with their current status). */
  pending_dependencies?: Array<{ task_id: string; status: string }>;
  /** A review-kind task whose deliverable exists but whose review receipt does not. */
  review_receipt_missing?: boolean;
}

export interface AutoCompleteResult {
  completed: boolean;
  reason: string;
  cascaded: string[];
  /** Why the task stayed open, when its deliverable/dependency check failed. */
  blockers?: TaskCompletionBlockers;
}

/**
 * Explains why {@link isTaskDeliverableSatisfied} is false for `task`, so a
 * caller can tell the operator which file to write or which task to close.
 */
export function describeTaskCompletionBlockers(
  missionDir: string,
  task: Record<string, unknown>,
  statusByTaskId: Map<string, string>
): TaskCompletionBlockers {
  const taskId = String(task.task_id || '');
  const blockers: TaskCompletionBlockers = {};
  const pending = (Array.isArray(task.dependencies) ? task.dependencies : [])
    .map((dependency) => String(dependency))
    .filter((dependency) => dependency !== taskId)
    .map((dependency) => ({
      task_id: dependency,
      status: statusByTaskId.get(dependency) || 'missing',
    }))
    .filter((dependency) => !MISSION_TASK_COMPLETED_STATUSES.has(dependency.status));
  if (pending.length > 0) blockers.pending_dependencies = pending;
  const deliverable = String(task.deliverable || task.target_path || '');
  if (!deliverable) {
    blockers.deliverable_unset = true;
  } else {
    let exists = false;
    try {
      exists = safeExistsSync(safeMissionPath(missionDir, deliverable));
    } catch {
      exists = false;
    }
    if (!exists) blockers.missing_deliverable = deliverable;
    else if (pending.length === 0 && isReviewKindTask(task)) blockers.review_receipt_missing = true;
  }
  return blockers;
}

/** One-line human summary of {@link TaskCompletionBlockers}. */
export function formatTaskCompletionBlockers(blockers: TaskCompletionBlockers): string {
  const parts: string[] = [];
  if (blockers.missing_deliverable)
    parts.push(`deliverable missing: ${blockers.missing_deliverable}`);
  if (blockers.deliverable_unset) parts.push('task declares no deliverable or target_path');
  if (blockers.pending_dependencies?.length) {
    parts.push(
      `dependencies not completed: ${blockers.pending_dependencies
        .map((dependency) => `${dependency.task_id} (${dependency.status})`)
        .join(', ')}`
    );
  }
  if (blockers.review_receipt_missing) parts.push('review receipt missing (run review-task)');
  return parts.join('; ') || 'deliverable file missing or a dependency is not yet completed';
}

/** Completes the task (and its satisfied dependents) on `nextTasks` in place. */
function autoCompleteOnBoard(
  missionDir: string,
  nextTasks: Array<Record<string, unknown>>,
  taskId: string,
  options: AutoCompleteOptions
): AutoCompleteResult {
  const statusByTaskId = new Map(
    nextTasks.map((task) => [
      String(task.task_id || ''),
      String(task.status || 'planned').toLowerCase(),
    ])
  );
  const task = nextTasks.find((entry) => String(entry.task_id || '') === taskId);
  if (!task)
    return {
      completed: false,
      reason: `task '${taskId}' not found in NEXT_TASKS.json`,
      cascaded: [],
    };

  const currentStatus = String(task.status || 'planned').toLowerCase();
  if (MISSION_TASK_COMPLETED_STATUSES.has(currentStatus)) {
    return { completed: false, reason: 'already completed', cascaded: [] };
  }
  // N1: a superseded status is never completed, proven or not (completing it
  // would erase the supersede record); an unproven one is reported for repair.
  if (isTaskSuperseded(task)) {
    return {
      completed: false,
      reason: isTaskProvenSuperseded(missionDir, task, 'record-evidence')
        ? 'superseded by another task'
        : 'superseded but not proven — repair the supersede (it is not completed meanwhile)',
      cascaded: [],
    };
  }
  const verifiedSourceSatisfied = Boolean(
    options.verifiedSourceTarget &&
    !task.deliverable &&
    task.target_path === options.verifiedSourceTarget &&
    !isReviewKindTask(task) &&
    (Array.isArray(task.dependencies) ? task.dependencies : []).every(
      (dependency) =>
        dependency === taskId ||
        MISSION_TASK_COMPLETED_STATUSES.has(statusByTaskId.get(String(dependency)) || 'planned')
    )
  );
  if (!verifiedSourceSatisfied && !isTaskDeliverableSatisfied(missionDir, task, statusByTaskId)) {
    const blockers = describeTaskCompletionBlockers(missionDir, task, statusByTaskId);
    return {
      completed: false,
      reason: formatTaskCompletionBlockers(blockers),
      cascaded: [],
      blockers,
    };
  }
  if (options.isHeld?.(taskId)) {
    return { completed: false, reason: 'awaiting a customer decision', cascaded: [] };
  }

  task.status = 'completed';
  // Cascade: completing one task may satisfy dependents whose deliverables
  // already exist (e.g. a review-task closing late after record-evidence ran
  // for downstream tasks). Re-evaluate until no task flips so a single
  // record-evidence / review-task call drains the satisfied suffix instead of
  // requiring a manual re-record per dependent. Review-kind tasks still pass
  // through isReviewTaskSatisfied inside isTaskDeliverableSatisfied — the
  // cascade cannot rubber-stamp a missing review receipt.
  const cascaded: string[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const candidate of nextTasks) {
      const candidateId = String(candidate.task_id || '');
      const candidateStatus = String(candidate.status || 'planned').toLowerCase();
      if (
        !candidateId ||
        candidateId === taskId ||
        // A completed or superseded task (proven or not) is never completed by a cascade.
        MISSION_TASK_COMPLETED_STATUSES.has(candidateStatus) ||
        candidateStatus === MISSION_TASK_SUPERSEDED_STATUS
      )
        continue;
      const refreshedStatuses = new Map(
        nextTasks.map((entry) => [
          String(entry.task_id || ''),
          String(entry.status || 'planned').toLowerCase(),
        ])
      );
      if (
        isTaskDeliverableSatisfied(missionDir, candidate, refreshedStatuses) &&
        (options.canCascade?.(candidateId) ?? true) &&
        !options.isHeld?.(candidateId)
      ) {
        candidate.status = 'completed';
        cascaded.push(candidateId);
        progressed = true;
      }
    }
  }
  return {
    completed: true,
    reason: 'deliverable present and dependencies satisfied',
    cascaded,
  };
}

/**
 * Goal Satisfaction Loop: when finish-time reconciliation says the mission
 * does NOT yet satisfy the user's actual goal, convert the concrete gaps into
 * implementer+reviewer tasks and hand the mission back to the orchestration
 * worker — the ⑤→④ back-edge that turns "report the gap" into "close the
 * gap". Bounded by KYBERION_GOAL_LOOP_MAX_ROUNDS (default 2); exhaustion
 * escalates to the operator through the standard finish-gate failure path.
 */
export function upsertGoalGapTasks(input: {
  missionDir: string;
  round: number;
  gaps: string[];
  goal: { summary: string; success_condition: string };
}): string[] {
  const created: string[] = [];
  const upserted: Record<string, unknown>[] = [];
  input.gaps.slice(0, 3).forEach((gap, index) => {
    const gapText = String(gap || '').trim() || 'unresolved goal gap';
    const taskId = `goal-gap-r${input.round}-${index + 1}`;
    const reviewTaskId = `${taskId}-review`;
    upserted.push({
      task_id: taskId,
      status: 'planned',
      assigned_to: { role: 'implementer' },
      description: `Close this gap between the delivered evidence and the user's goal: ${gapText}`,
      deliverable: `evidence/${taskId}.md`,
      target_path: `evidence/${taskId}.md`,
      dependencies: [],
      acceptance_criteria: [
        gapText,
        `Advances the mission goal: ${input.goal.summary}`,
        `Success condition: ${input.goal.success_condition}`,
      ],
      risk: 'medium',
      expected_output_format: 'files',
      estimated_scope: 'M',
    });
    upserted.push({
      task_id: reviewTaskId,
      status: 'planned',
      assigned_to: { role: 'reviewer' },
      description: `Review whether ${taskId} actually closes the goal gap (not just addresses the wording): ${gapText}`,
      deliverable: `evidence/REVIEW-${taskId}.md`,
      dependencies: [taskId],
      review_target: taskId,
      acceptance_criteria: [`The gap is verifiably closed with evidence: ${gapText}`],
      risk: 'medium',
      expected_output_format: 'files',
      estimated_scope: 'S',
    });
    created.push(taskId, reviewTaskId);
  });
  let createdIds = new Set<string>();
  // Merged into the board read under its writer lease.
  writeMissionNextTasks(input.missionDir, (tasks) => {
    // m3: a goal-gap task superseded by supersede-task is never reset to planned.
    const supersededIds = new Set(
      tasks.filter((task) => isTaskSuperseded(task)).map((task) => String(task.task_id || ''))
    );
    // Nor is a review of a superseded gap task filed.
    const kept = upserted.filter(
      (task) =>
        !supersededIds.has(String(task.task_id || '')) &&
        !supersededIds.has(String(task.review_target || ''))
    );
    createdIds = new Set(kept.map((task) => String(task.task_id || '')));
    const filtered = tasks.filter((task) => !createdIds.has(String(task.task_id || '')));
    return [...filtered, ...kept];
  });
  return created.filter((taskId) => createdIds.has(taskId));
}

export function upsertMissionGateRepairTask(input: {
  missionDir: string;
  gateId: string;
  reason: string;
  pendingTasks: string[];
}): string[] {
  const repairTaskId = `repair-${input.gateId}`;
  const repairTask = {
    task_id: repairTaskId,
    status: 'planned',
    assigned_to: {
      role: 'operator',
      agent_id: 'mission_controller',
    },
    description: `Repair mission ${input.gateId} gate failure: ${input.reason}`,
    deliverable: `evidence/${repairTaskId}.md`,
    target_path: `evidence/${repairTaskId}.md`,
    dependencies: input.pendingTasks.filter((taskId) => taskId !== repairTaskId),
    acceptance_criteria: [
      `Resolve ${input.gateId} gate issue: ${input.reason}`,
      'Update mission evidence and task board to reflect the repaired gate state.',
    ],
    risk: 'medium',
    expected_output_format: 'files',
    estimated_scope: 'M',
  };
  // Upserted into the board read under its writer lease.
  const written = writeMissionNextTasks(input.missionDir, (tasks) => {
    // m3: a repair task superseded by supersede-task (human-approved) stays so;
    // its replacement carries the repair.
    if (
      tasks.some((task) => String(task.task_id || '') === repairTaskId && isTaskSuperseded(task))
    ) {
      return undefined;
    }
    const filtered = tasks.filter((task) => String(task.task_id || '') !== repairTaskId);
    filtered.unshift(repairTask as Record<string, unknown>);
    return filtered;
  });
  return written ? [repairTaskId] : [];
}
