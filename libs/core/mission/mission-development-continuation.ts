import { registerProjectDeliveryDispatchVerifier } from './mission-project-delivery-dispatch.js';
import {
  invalidateProjectDevelopmentConvergence,
  recordProjectDevelopmentConvergence,
} from './mission-development-convergence.js';
import { assertVerifiedWorkDependenciesReady } from '../workforce/work-dependency-evidence.js';
import { reserveProjectDeliveryBudget } from '../project/project-delivery-budget.js';
import { assertProjectDeliveryRecordedSpend } from '../finance/project-delivery-spend.js';
import { loadProjectRecord } from '../project/project-registry.js';
import { loadProjectTrackRecord } from '../project/project-track-registry.js';
import {
  assertProjectDeliveryResourcesCurrent,
  issueProjectDeliveryEnvelope,
} from '../project/project-delivery-envelope.js';
/** A bounded VCS stage of the existing continuous mission owner, not another owner. */
import * as path from 'node:path';
import { withLock } from '../foundation/lock-utils.js';
import { parseSafeJsonObjectValue } from '../foundation/safe-json.js';
import { pathResolver, findMissionPath } from '../path-resolver.js';
import { missionPathOrNull } from './mission-lookup.js';
import { currentScopeEnvelope } from '../scope-envelope.js';
import { resolveScopeContext } from '../scope-context.js';
import { ExternalOperationApprovalRequired } from '../governance/external-operation.js';
import {
  assertFactoryProjectGrantCurrent,
  evaluateDiffAgainstFactoryEnvelope,
  type FactoryDeliveryEnvelope,
} from '../governance/factory-delivery-envelope.js';
import {
  classifyCiProofFailure,
  planFactoryCiAutofix,
  type FactoryCiFailureRecord,
} from '../governance/factory-ci-autofix.js';
import type { FactoryAutonomyPolicy } from '../governance/factory-policy.js';
import type { ApprovalVetoWindow } from '../governance/approval-veto-window.js';
import type { AutonomyStateDeps } from '../governance/autonomy-action-state.js';
import {
  evaluateFactoryMergeGate,
  type FactoryMergeGateResult,
} from '../governance/factory-merge-gate.js';
import {
  buildFactoryConvergencePlan,
  planFactoryPostMergeRevert,
  type FactoryConvergencePlan,
  type FactoryPostMergeRevertPlan,
} from '../governance/factory-post-merge.js';
import type { PrFile } from '../governance/pr-shadow.js';
import {
  assessFactoryBranchMainSync,
  type FactoryMainSyncPlan,
} from '../vcs/factory-branch-sync.js';
import {
  getWorkItem,
  listWorkItems,
  updateWorkItem,
  type WorkItem,
} from '../workforce/work-coordination.js';
import { loadState } from './mission-state.js';
import { loadMissionNextTaskObjectsAtPath } from './mission-next-task-reader.js';
import { writeMissionNextTasks } from './mission-lifecycle-completion.js';
import { writeDispatchArtifact } from './mission-dispatch-lifecycle.js';
import { dispatchMissionWorkItems } from './mission-workitem-dispatch.js';
import type { MissionWorkItemDispatchOptions } from './mission-workitem-dispatch.js';
import { resolveMissionDevelopmentBranch } from '../vcs/development-branch.js';
import {
  runPreparedVcsDevelopment,
  verifyPreparedWorkItemReview,
} from '../vcs/development-loop.js';
import {
  readVcsDevelopmentPr,
  readVcsDevelopmentCiProof,
  readVcsDevelopmentRepository,
} from '../vcs/development-proof.js';
import { gitRun, gitFetch } from '../vcs/git.js';
import type { PrListEntry } from '../vcs/github.js';
import { vcsHostPrList } from '../vcs/vcs-host-verbs.js';
import { runVcsMutationWithWorktreeGovernance } from '../vcs/governance-host.js';
import { vcsHostInvocationId, type VcsHostMutation } from '../vcs/publication-host.js';
import { assertSafeRepositoryPath, safeExistsSync } from '../secure-io.js';
import type { MissionState } from './mission-types.js';
import {
  prepareMissionDevelopmentWorkspace,
  ensureMissionDevelopmentSourceWorkspace,
} from './mission-development-workspace.js';
import { validateTaskSourcePaths } from '../foundation/task-tool-grant-validation.js';
import { DEVELOPMENT_REVIEW_DIFF_MAX_BYTES } from '../vcs/development-review-content.js';
import { provisionMissionEntry, writeProvisionedText } from './mission-orchestration-journal.js';
import { runHardenedGitProbe } from '../shell/git-probe-hardening.js';
import { readTextFile } from '../foundation/text.js';
import {
  recordRequiredCiTaskEvidence,
  type RecordRequiredCiEvidence,
} from './mission-development-ci-evidence.js';
import { sha256Hex } from '../foundation/hash.js';

export interface MissionDevelopmentSpec {
  cwd: string;
  repository_url: string;
  source_edit_paths: string[];
  implementation_task_id: string;
  review_task_id: string;
  title: string;
  body_file: string;
  max_repairs?: number;
  branch?: string;
  factory_envelope?: FactoryDeliveryEnvelope;
  project_delivery?: {
    grant_id: string;
    budget_reservation_minor: number;
    deliverable_ids: string[];
    merge_mode: FactoryDeliveryEnvelope['merge_mode'];
  };
}
export interface MissionDevelopmentInput {
  missionId: string;
  development: MissionDevelopmentSpec;
  assertCurrent: () => void;
  signal?: AbortSignal;
}
export interface MissionDevelopmentResult {
  status: 'running' | 'pending_approval' | 'blocked' | 'completed';
  reason: string;
  evidence_refs: string[];
  allow_task_dispatch?: boolean;
  approval_request_id?: string;
  ci_verified?: boolean;
  factory_merge_decision?: FactoryMergeGateResult;
  factory_revert_plan?: FactoryPostMergeRevertPlan;
  factory_convergence_plan?: FactoryConvergencePlan;
}
interface ContinuationState {
  version: 1;
  specification: string;
  project_envelope_scope?: string;
  repairs: number;
  pushed_head?: string;
  pr_number?: number;
  review_key?: string;
  pending_effect?: 'push' | 'pr_create';
  workspace_owned?: boolean;
  original_target_path?: string;
  fetched_revision?: string;
  ci_failure_signatures?: string[];
  factory_veto_head_sha?: string;
  factory_veto_window?: ApprovalVetoWindow;
}
const digest = (value: unknown) => sha256Hex(JSON.stringify(value));
const closed = new Set(['completed', 'done', 'accepted', 'reviewed']);

function isValidVetoWindow(value: unknown): value is ApprovalVetoWindow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.windowMinutes !== 'number' ||
    !Number.isFinite(candidate.windowMinutes) ||
    candidate.windowMinutes <= 0
  )
    return false;
  if (
    typeof candidate.deliveryDeadlineAt !== 'string' ||
    Number.isNaN(Date.parse(candidate.deliveryDeadlineAt))
  )
    return false;
  if (
    candidate.deliveredAt !== undefined &&
    (typeof candidate.deliveredAt !== 'string' || Number.isNaN(Date.parse(candidate.deliveredAt)))
  )
    return false;
  if (
    candidate.proceedsAt !== undefined &&
    (typeof candidate.proceedsAt !== 'string' || Number.isNaN(Date.parse(candidate.proceedsAt)))
  )
    return false;
  if (
    candidate.shadowElapsedAt !== undefined &&
    (typeof candidate.shadowElapsedAt !== 'string' ||
      Number.isNaN(Date.parse(candidate.shadowElapsedAt)))
  )
    return false;
  if (candidate.shadow !== undefined && typeof candidate.shadow !== 'boolean') return false;
  if (candidate.fallback !== undefined && candidate.fallback !== 'undelivered') return false;
  if (candidate.activeHours !== undefined) {
    if (
      !candidate.activeHours ||
      typeof candidate.activeHours !== 'object' ||
      Array.isArray(candidate.activeHours)
    )
      return false;
    const hours = candidate.activeHours as Record<string, unknown>;
    if (
      typeof hours.start !== 'string' ||
      typeof hours.end !== 'string' ||
      typeof hours.timezone !== 'string'
    )
      return false;
  }
  return true;
}

/** Injectable domain dependencies retain the same production adapters and authority gates. */
export interface MissionDevelopmentDeps {
  load?: typeof loadState;
  items?: typeof listWorkItems;
  get?: typeof getWorkItem;
  update?: typeof updateWorkItem;
  tasks?: typeof loadMissionNextTaskObjectsAtPath;
  board?: typeof writeMissionNextTasks;
  artifact?: typeof writeDispatchArtifact;
  dispatch?: (state: MissionState, options: MissionWorkItemDispatchOptions) => Promise<unknown>;
  prs?: (params: {
    cwd: string;
    state: 'open';
    head: string;
    limit: number;
  }) => PrListEntry[] | Promise<PrListEntry[]>;
  pr?: (
    ...args: Parameters<typeof readVcsDevelopmentPr>
  ) => Awaited<ReturnType<typeof readVcsDevelopmentPr>> | ReturnType<typeof readVcsDevelopmentPr>;
  ci?: (
    ...args: Parameters<typeof readVcsDevelopmentCiProof>
  ) =>
    | Awaited<ReturnType<typeof readVcsDevelopmentCiProof>>
    | ReturnType<typeof readVcsDevelopmentCiProof>;
  repository?: (
    ...args: Parameters<typeof readVcsDevelopmentRepository>
  ) =>
    | Awaited<ReturnType<typeof readVcsDevelopmentRepository>>
    | ReturnType<typeof readVcsDevelopmentRepository>;
  review?: typeof verifyPreparedWorkItemReview;
  reconcile?: (
    ...args: Parameters<typeof runPreparedVcsDevelopment>
  ) =>
    | Awaited<ReturnType<typeof runPreparedVcsDevelopment>>
    | ReturnType<typeof runPreparedVcsDevelopment>;
  publish?: (
    mutation: VcsHostMutation
  ) =>
    | Awaited<ReturnType<typeof runVcsMutationWithWorktreeGovernance>>
    | ReturnType<typeof runVcsMutationWithWorktreeGovernance>;
  git?: typeof gitRun;
  missionPath?: typeof findMissionPath;
  workspace?: typeof prepareMissionDevelopmentWorkspace;
  sourceWorkspace?: typeof ensureMissionDevelopmentSourceWorkspace;
  recordCiEvidence?: RecordRequiredCiEvidence;
  ciTriage?: (
    pr: Awaited<ReturnType<typeof readVcsDevelopmentPr>>,
    ci: Awaited<ReturnType<typeof readVcsDevelopmentCiProof>>
  ) => FactoryCiFailureRecord[] | Promise<FactoryCiFailureRecord[]>;
  factoryPolicy?: FactoryAutonomyPolicy;
  syncBaseSha?: (
    pr: Awaited<ReturnType<typeof readVcsDevelopmentPr>>,
    context: { cwd: string }
  ) => string | undefined | Promise<string | undefined>;
  prFiles?: (
    pr: Awaited<ReturnType<typeof readVcsDevelopmentPr>>,
    context: { cwd: string }
  ) => PrFile[] | Promise<PrFile[]>;
  vetoState?: (
    pr: Awaited<ReturnType<typeof readVcsDevelopmentPr>>,
    currentWindow?: ApprovalVetoWindow
  ) =>
    | { window?: ApprovalVetoWindow; objected?: boolean }
    | Promise<{ window?: ApprovalVetoWindow; objected?: boolean }>;
  postMergeRevertContext?: (
    pr: Awaited<ReturnType<typeof readVcsDevelopmentPr>>,
    verified: Awaited<ReturnType<typeof runPreparedVcsDevelopment>>
  ) =>
    | {
        failureReproducedOnRerun: boolean;
        revertConflict?: boolean;
        revertAttemptsUsed?: number;
        applyDemotion?: boolean;
        autonomyStateDeps?: AutonomyStateDeps;
      }
    | Promise<{
        failureReproducedOnRerun: boolean;
        revertConflict?: boolean;
        revertAttemptsUsed?: number;
        applyDemotion?: boolean;
        autonomyStateDeps?: AutonomyStateDeps;
      }>;
  now?: () => Date;
  operationsHalted?: boolean;
}

export function installFactoryProjectDeliveryDispatchVerifier(): void {
  registerProjectDeliveryDispatchVerifier((envelope, reservedMinor) => {
    const grant = envelope.project_grant;
    if (!grant || !envelope.tenant_slug)
      throw new Error('Factory Project delivery envelope has no scoped Grant.');
    assertFactoryProjectGrantCurrent(envelope);
    assertProjectDeliveryResourcesCurrent(envelope);
    reserveProjectDeliveryBudget({
      tenant_slug: envelope.tenant_slug,
      use: { ...grant, paths: envelope.allowed_paths },
      execution_id: envelope.mission_id,
      amount_minor: reservedMinor,
      envelope,
    });
  });
}

export async function advanceMissionDevelopment(
  input: MissionDevelopmentInput,
  deps: MissionDevelopmentDeps = {}
): Promise<MissionDevelopmentResult> {
  let ciVerified = false;
  const result = (
    status: MissionDevelopmentResult['status'],
    reason: string
  ): MissionDevelopmentResult => ({
    status,
    reason,
    evidence_refs: [`mission:${input.missionId}`],
    ...(ciVerified ? { ci_verified: true } : {}),
  });
  if (input.development.cwd !== '.')
    return result('blocked', 'Development cwd must be the dedicated owner runtime root');
  let branch: string;
  try {
    branch = resolveMissionDevelopmentBranch(input.development.branch);
  } catch (error) {
    return result('blocked', error instanceof Error ? error.message : String(error));
  }
  return withLock(
    `mission-development:${digest([pathResolver.rootDir(), input.development.cwd, branch])}`,
    async () => {
      let spec = input.development;
      let checkProjectBudget: (() => void) | undefined;
      let checkRecordedSpend: ((completedTurn?: boolean) => void) | undefined;
      let checkProjectDependencies: (() => void) | undefined;
      const check = () => {
        if (input.signal?.aborted) throw new Error('Development turn aborted');
        input.assertCurrent();
        checkProjectDependencies?.();
        checkProjectBudget?.();
        if (spec.factory_envelope) {
          assertFactoryProjectGrantCurrent(spec.factory_envelope);
          assertProjectDeliveryResourcesCurrent(spec.factory_envelope);
        }
      };
      try {
        if (spec.factory_envelope?.authority_kind === 'project_grant' && !spec.project_delivery)
          throw new Error(
            'A Project Grant requires the approved Project delivery budget descriptor.'
          );
        check();
        const sourcePaths = validateTaskSourcePaths(spec.source_edit_paths);
        const validateEnvelope = () => {
          if (spec.factory_envelope) {
            if (spec.factory_envelope.development_branch !== branch) {
              throw new Error(
                `Factory delivery envelope branch mismatch: expected ${spec.factory_envelope.development_branch}, got ${branch}`
              );
            }
            const envelopeCheck = evaluateDiffAgainstFactoryEnvelope({
              envelope: spec.factory_envelope,
              changed_paths: sourcePaths,
            });
            if (!envelopeCheck.ok) {
              throw new Error(
                `Factory delivery envelope violation: ${envelopeCheck.violations.map((v) => v.detail).join('; ')}`
              );
            }
          }
        };
        validateEnvelope();
        const maxRepairs = spec.max_repairs ?? 2;
        if (!Number.isSafeInteger(maxRepairs) || maxRepairs < 0 || maxRepairs > 3)
          throw new Error('Development repair budget must be between zero and three');
        if (
          ![spec.implementation_task_id, spec.review_task_id].every((id) =>
            /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id)
          ) ||
          spec.implementation_task_id === spec.review_task_id
        )
          throw new Error('Development requires distinct canonical task identities');
        const state = (deps.load ?? loadState)(input.missionId);
        if (!state) throw new Error('Development mission missing');
        const scope = currentScopeEnvelope()?.identity ?? resolveScopeContext();
        if (
          scope.tier !== state.tier ||
          (scope.tenant_slug ?? '') !== (state.tenant_slug ?? '') ||
          (scope.organization_id ?? '') !== (state.organization_id ?? '')
        )
          throw new Error('Development runtime differs from mission scope');
        if (['paused', 'failed', 'planned'].includes(state.status))
          return result('blocked', 'Activate the governed mission before development advancement');
        const dir = missionPathOrNull(deps.missionPath ?? findMissionPath, input.missionId);
        if (!dir) throw new Error('Development mission directory missing');
        let cwd = path.dirname(assertSafeRepositoryPath(pathResolver.rootResolve('package.json')));
        if (
          (await (deps.repository ?? readVcsDevelopmentRepository)({ cwd })).url !==
          spec.repository_url
        )
          throw new Error('Development repository differs from the reviewed plan');
        if (
          !/^evidence\/[A-Za-z0-9][A-Za-z0-9._/-]*\.md$/u.test(spec.body_file) ||
          spec.body_file.split('/').some((part) => !part || part === '.' || part === '..')
        )
          throw new Error('Development body must be a scoped evidence Markdown artifact');
        const bodyFile = assertSafeRepositoryPath(path.resolve(dir, spec.body_file), {
          allowMissingLeaf: true,
        });
        if (!pathResolver.isPathInside(dir, bodyFile))
          throw new Error('PR body must stay inside the mission');
        const tasks =
          (deps.tasks ?? loadMissionNextTaskObjectsAtPath)(
            path.join(dir, 'NEXT_TASKS.json'),
            state.mission_id
          ) ?? [];
        const implTask = tasks.find((task) => task.task_id === spec.implementation_task_id);
        const reviewTask = tasks.find((task) => task.task_id === spec.review_task_id);
        if (!implTask || !reviewTask || reviewTask.review_target !== spec.implementation_task_id)
          throw new Error('Development task and independent review contract mismatch');
        const scopedItems = () =>
          (deps.items ?? listWorkItems)({
            ...(state.tenant_slug ? { tenantSlugs: [state.tenant_slug] } : {}),
            ...(state.organization_id ? { organizationIds: [state.organization_id] } : {}),
          }).filter(
            (item) =>
              item.context?.mission_id === state.mission_id &&
              (item.context.tenant_slug ?? '') === (state.tenant_slug ?? '') &&
              (item.context.organization_id ?? '') === (state.organization_id ?? '')
          );
        const scoped = scopedItems();
        const matches = scoped.filter(
          (item) => item.context?.task_id === spec.implementation_task_id
        );
        if (matches.length > 1) throw new Error('Ambiguous implementation WorkItem');
        const item = matches[0];
        if (!item)
          return {
            ...result('running', 'Register the canonical mission task WorkItems'),
            allow_task_dispatch: true,
          };
        if (spec.project_delivery || item.depends_on?.length) {
          checkProjectDependencies = () => {
            const current = getWorkItem(item.item_id);
            if (
              !current ||
              current.context?.mission_id !== state.mission_id ||
              current.context.tenant_slug !== state.tenant_slug ||
              current.context.organization_id !== state.organization_id ||
              (state.relationships?.project?.project_id !== undefined &&
                current.context.project_id !== state.relationships.project.project_id)
            )
              throw new Error('Development implementation WorkItem is outside its mission scope.');
            assertVerifiedWorkDependenciesReady(current, getWorkItem);
          };
        }
        if (!spec.project_delivery) checkProjectDependencies?.();
        if (spec.project_delivery) {
          if (spec.factory_envelope)
            throw new Error('Project delivery cannot use a caller-provided Factory envelope.');
          const projectId = state.relationships?.project?.project_id;
          const phaseId = state.relationships?.track?.track_id;
          const project = projectId ? loadProjectRecord(projectId) : null;
          const phase = phaseId ? loadProjectTrackRecord(phaseId) : null;
          if (!project || !scope.nhi_id)
            throw new Error(
              'Project delivery requires a registered Project and execution principal.'
            );
          if (
            project.plan?.budget.currency === 'USD' &&
            state.tenant_slug &&
            state.organization_id
          ) {
            const spendScope = {
              tenantSlug: state.tenant_slug,
              organizationId: state.organization_id,
              missionId: state.mission_id,
              reservedMinor: spec.project_delivery.budget_reservation_minor,
            };
            checkRecordedSpend = (completedTurn) =>
              assertProjectDeliveryRecordedSpend({ ...spendScope, completedTurn });
          }
          checkProjectDependencies?.();
          spec = {
            ...spec,
            factory_envelope: issueProjectDeliveryEnvelope({
              project,
              mission: state,
              phase: phase ?? undefined,
              deliverableIds: spec.project_delivery.deliverable_ids,
              grantId: spec.project_delivery.grant_id,
              principalId: scope.nhi_id,
              developmentBranch: branch,
              mergeMode: spec.project_delivery.merge_mode,
            }),
          };
          validateEnvelope();
          check();
        }
        const grant = spec.factory_envelope?.project_grant;
        if (
          grant &&
          (spec.factory_envelope?.mission_id !== state.mission_id ||
            spec.factory_envelope.tenant_slug !== state.tenant_slug ||
            grant.principal_id !== scope.nhi_id ||
            grant.organization_id !== state.organization_id ||
            grant.project_id !== state.relationships?.project?.project_id ||
            grant.phase_id !== state.relationships?.track?.track_id)
        )
          throw new Error('Factory Project Grant envelope differs from the current mission scope.');
        const issued = spec.project_delivery ? spec.factory_envelope : undefined;
        // A freshly materialized envelope has a new issuance timestamp on each wake.
        // Pin the approved descriptor and its effective authority instead of the clock.
        const envelopeScopePin = issued
          ? digest({ ...issued, issued_at: undefined, envelope_sha256: undefined })
          : undefined;
        const pin = digest({
          mission: state.mission_id,
          spec: input.development,
          scope: {
            tier: state.tier,
            tenant: state.tenant_slug,
            organization: state.organization_id,
          },
        });
        const previous = item.metadata?.mission_development;
        const progress: ContinuationState =
          previous === undefined
            ? {
                version: 1,
                specification: pin,
                ...(envelopeScopePin ? { project_envelope_scope: envelopeScopePin } : {}),
                repairs: 0,
                ...(typeof implTask.target_path === 'string'
                  ? { original_target_path: implTask.target_path }
                  : {}),
              }
            : (parseSafeJsonObjectValue(
                previous,
                'development continuation'
              ) as unknown as ContinuationState);
        if (
          progress.version !== 1 ||
          progress.specification !== pin ||
          progress.project_envelope_scope !== envelopeScopePin ||
          !Number.isSafeInteger(progress.repairs) ||
          progress.repairs < 0 ||
          progress.repairs > maxRepairs ||
          (progress.fetched_revision !== undefined &&
            (typeof progress.fetched_revision !== 'string' ||
              !/^[a-f0-9]{64}$/u.test(progress.fetched_revision))) ||
          (progress.pending_effect !== undefined &&
            !['push', 'pr_create'].includes(progress.pending_effect)) ||
          (progress.review_key !== undefined &&
            (typeof progress.review_key !== 'string' ||
              !/^[a-f0-9]{64}$/u.test(progress.review_key))) ||
          (progress.pr_number !== undefined &&
            (!Number.isSafeInteger(progress.pr_number) || progress.pr_number < 1)) ||
          (progress.ci_failure_signatures !== undefined &&
            (!Array.isArray(progress.ci_failure_signatures) ||
              progress.ci_failure_signatures.length > 16 ||
              progress.ci_failure_signatures.some(
                (entry) => typeof entry !== 'string' || !/^[a-f0-9]{12}$/u.test(entry)
              ))) ||
          (progress.factory_veto_head_sha !== undefined &&
            (typeof progress.factory_veto_head_sha !== 'string' ||
              !/^[a-f0-9]{40,64}$/iu.test(progress.factory_veto_head_sha))) ||
          (progress.factory_veto_window !== undefined &&
            !isValidVetoWindow(progress.factory_veto_window))
        )
          throw new Error('Development continuation or specification changed');
        if (spec.project_delivery && grant && spec.factory_envelope?.tenant_slug) {
          const reservation = {
            tenant_slug: spec.factory_envelope.tenant_slug,
            use: { ...grant, paths: spec.factory_envelope.allowed_paths },
            execution_id: state.mission_id,
            amount_minor: spec.project_delivery.budget_reservation_minor,
            envelope: spec.factory_envelope,
          };
          reserveProjectDeliveryBudget(reservation);
          checkProjectBudget = () => {
            reserveProjectDeliveryBudget(reservation);
          };
        }
        const assertChild = () => {
          check();
          const fresh = (deps.get ?? getWorkItem)(item.item_id);
          if (
            !fresh ||
            fresh.context?.mission_id !== state.mission_id ||
            fresh.context.task_id !== spec.implementation_task_id ||
            (fresh.context.tenant_slug ?? '') !== (state.tenant_slug ?? '') ||
            (fresh.context.organization_id ?? '') !== (state.organization_id ?? '') ||
            fresh.context.project_id !== item.context?.project_id ||
            fresh.assignee_peer_id !== item.assignee_peer_id
          )
            throw new Error('Development WorkItem changed');
          return fresh;
        };
        const save = () => {
          const fresh = assertChild();
          (deps.update ?? updateWorkItem)({
            itemId: fresh.item_id,
            expectedVersion: fresh.version,
            metadata: { ...fresh.metadata, mission_development: progress },
          });
        };
        const dispatch = async (ids: string[]) => {
          assertChild();
          checkRecordedSpend?.();
          if (!deps.dispatch) {
            const bootstrap = await import('../reasoning/reasoning-bootstrap.js');
            bootstrap.prepareReasoningExecutionHost();
            await import('../mesh/a2a-bridge.js');
            await import('../agent/agent-prompt-approval.js');
          }
          assertChild();
          const controller = new AbortController();
          const signal = input.signal
            ? AbortSignal.any([input.signal, controller.signal])
            : controller.signal;
          const timer = setInterval(() => {
            try {
              check();
            } catch (error) {
              controller.abort(error);
              clearInterval(timer);
            }
          }, 1_000);
          timer.unref();
          try {
            installFactoryProjectDeliveryDispatchVerifier();
            await (deps.dispatch ?? dispatchMissionWorkItems)(state, {
              itemIds: ids,
              limit: 1,
              rounds: 1,
              statuses: ['ready', 'backlog'],
              finalStatus: 'done',
              signal,
            });
            signal.throwIfAborted();
            check();
            checkRecordedSpend?.(true);
          } finally {
            clearInterval(timer);
          }
        };
        const terminal = ['completed', 'archived'].includes(state.status);
        // A reviewed task-board row is not successful implementation acceptance.
        // The canonical dispatcher also leaves failed or pending outputs in review.
        if (item.status === 'review') {
          if (item.lease_id || item.current_attempt_id)
            return result('running', 'Existing implementation review attempt is still active');
          if (item.metadata?.last_independent_reviewer_status === 'refuted') {
            if (terminal)
              return result('blocked', 'Terminal mission has rejected implementation output');
            return queueRepair(
              input,
              state,
              item,
              progress,
              maxRepairs,
              assertChild,
              deps,
              result,
              {
                kind: 'implementation_acceptance_failure',
                reviewer_status: 'refuted',
                reviewer_excerpt: String(
                  item.metadata.last_independent_reviewer_excerpt ?? ''
                ).slice(0, 4000),
              }
            );
          }
          return result('running', 'Waiting for canonical implementation acceptance');
        }
        const privateWorkspace = (deps.sourceWorkspace ?? ensureMissionDevelopmentSourceWorkspace)(
          state,
          spec.implementation_task_id,
          sourcePaths,
          () => {
            assertChild();
          },
          { create: !terminal, repositoryUrl: spec.repository_url }
        );
        const taskSourcePaths = privateWorkspace?.sourcePaths ?? sourcePaths;
        if (privateWorkspace) {
          cwd = privateWorkspace.cwd;
          if (!progress.workspace_owned) {
            progress.workspace_owned = true;
            save();
          }
          if (privateWorkspace.created)
            return result(
              'running',
              'Owner allocated the isolated task-owned development repository'
            );
        }
        const workspace = () =>
          (deps.workspace ?? prepareMissionDevelopmentWorkspace)(
            {
              cwd,
              sourcePaths,
              owned: progress.workspace_owned === true,
              commit:
                closed.has(String(implTask.status)) && ['done', 'review'].includes(item.status),
              taskId: spec.implementation_task_id,
              ...(spec.branch !== undefined ? { branch } : {}),
              assertCurrent: () => {
                assertChild();
              },
              reserve: () => {
                progress.workspace_owned = true;
                save();
              },
            },
            undefined,
            cwd
          );
        if (!terminal && workspace() === 'advanced')
          return result(
            'running',
            'Owner advanced the candidate branch or exact-file commit stage'
          );
        if (!closed.has(String(implTask.status)) || !['done', 'review'].includes(item.status)) {
          if (terminal)
            return result('blocked', 'Terminal mission lacks completed implementation evidence');
          if (item.status === 'blocked') return pendingWorkItem(item, result);
          if (item.status === 'in_progress')
            return result('running', 'Existing implementation attempt is still active');
          const ancestors = implementationAncestors(tasks, spec.implementation_task_id);
          const isPrerequisite = (candidate: WorkItem) =>
            candidate.context?.project_id === item.context?.project_id &&
            ancestors.has(String(candidate.context?.task_id));
          if (
            digest(implTask.source_edit_paths) !== digest(taskSourcePaths) ||
            implTask.source_edit_requires_approval !== false
          ) {
            check();
            (deps.board ?? writeMissionNextTasks)(dir, (rows) =>
              rows.map((row) =>
                row.task_id === spec.implementation_task_id
                  ? {
                      ...row,
                      source_edit_paths: taskSourcePaths,
                      source_edit_requires_approval: false,
                    }
                  : row
              )
            );
            const current = assertChild();
            (deps.update ?? updateWorkItem)({
              itemId: current.item_id,
              expectedVersion: current.version,
              metadata: { ...current.metadata, development_source_paths: taskSourcePaths },
            });
          }
          await dispatch(scoped.filter(isPrerequisite).map((candidate) => candidate.item_id));
          // Dispatch reconciles exact approval decisions before execution. Read
          // back its scoped outcome: returning early on the old blocked snapshot
          // would prevent approved prerequisites from ever resuming here.
          const waiting = scopedItems()
            .filter(isPrerequisite)
            .find(
              (candidate) =>
                candidate.status === 'blocked' || candidate.metadata?.awaiting_approval === true
            );
          if (waiting) {
            const pending = pendingWorkItem(waiting, result);
            return {
              ...pending,
              evidence_refs: [...pending.evidence_refs, `workitem:${waiting.item_id}`],
            };
          }
          return result(
            'running',
            'One canonical prerequisite or implementation WorkItem advanced'
          );
        }
        const read = (args: string[]) => {
          const value = (deps.git ?? gitRun)(args, cwd);
          if (value.status !== 0 || value.error)
            throw new Error('Development repository read failed');
          return value.stdout.trim();
        };
        if (read(['branch', '--show-current']) !== branch || read(['status', '--porcelain']))
          return result(
            'blocked',
            'Prepare a clean committed development branch before publication'
          );
        const head = read(['rev-parse', 'HEAD']);
        if (!/^[a-f0-9]{40,64}$/iu.test(head)) throw new Error('Invalid development commit');
        const repository = await (deps.repository ?? readVcsDevelopmentRepository)({ cwd });
        if (repository.url !== spec.repository_url)
          throw new Error('Development repository differs from the reviewed plan');
        const refs = progress.pr_number
          ? []
          : await (deps.prs ?? vcsHostPrList)({ cwd, state: 'open', head: branch, limit: 100 });
        if (refs.length > 1) throw new Error('Ambiguous development PR');
        if (!progress.pr_number && refs[0]) {
          if (refs[0].headRefOid !== head)
            throw new Error('Existing PR belongs to another development revision');
          progress.pr_number = refs[0].number;
          progress.pending_effect = undefined;
          save();
        }
        const publish =
          deps.publish ??
          ((mutation: VcsHostMutation) =>
            runVcsMutationWithWorktreeGovernance(
              mutation,
              vcsHostInvocationId(mutation),
              () => {}
            ));
        const effect = async (mutation: VcsHostMutation) => {
          assertChild();
          let published;
          try {
            published = await publish(mutation);
          } catch (error) {
            if (error instanceof ExternalOperationApprovalRequired) {
              progress.pending_effect = undefined;
              save();
            }
            throw error;
          }
          check();
          if (published.status !== 0 || published.error)
            throw new Error('Publication effect uncertain');
        };
        if (!progress.pr_number) {
          if (terminal) return result('blocked', 'Terminal mission has no recorded development PR');
          if (progress.pending_effect)
            return result(
              'blocked',
              'Prior publication effect is uncertain; reconcile its receipt before retrying'
            );
          if (progress.pushed_head !== head) {
            progress.pending_effect = 'push';
            save();
            await effect({
              operation: 'push',
              params: { cwd, remote: 'origin', ref: branch, setUpstream: true },
            });
            progress.pushed_head = head;
            progress.pending_effect = undefined;
            save();
            return result('running', 'Development commit pushed through the governed VCS host');
          }
          if (!safeExistsSync(bodyFile)) {
            assertChild();
            writeProvisionedText({
              missionId: state.mission_id,
              filePath: bodyFile,
              targetPath: spec.body_file,
              missionPathHint: dir,
              provisioned: provisionMissionEntry(
                [
                  `# ${spec.title}`,
                  '',
                  `Mission: ${state.mission_id}`,
                  '',
                  'Implements the approved development task. Independent revision review and required CI are enforced before merge.',
                  '',
                  'Approved source scope:',
                  ...sourcePaths.map((name) => `- ${name}`),
                  '',
                  `Implementation evidence: ${spec.implementation_task_id}`,
                  '',
                ].join('\n')
              ),
            });
          }
          progress.pending_effect = 'pr_create';
          save();
          await effect({
            operation: 'pr_create',
            params: { cwd, title: spec.title, bodyFile, head: branch, base: 'main' },
          });
          progress.pending_effect = undefined;
          save();
          return result(
            'running',
            'PR creation accepted; next turn resolves actual remote PR identity'
          );
        }
        const ref = String(progress.pr_number);
        const pr = await (deps.pr ?? readVcsDevelopmentPr)(ref, { cwd });
        if (
          pr.repository !== spec.repository_url ||
          pr.headBranch !== branch ||
          pr.baseBranch !== 'main'
        )
          return result('blocked', 'Remote PR and committed implementation differ');
        if (pr.headSha !== head) {
          if (terminal || pr.state !== 'open' || progress.pending_effect)
            return result('blocked', 'Remote revision differs or prior push is uncertain');
          progress.pending_effect = 'push';
          save();
          await effect({
            operation: 'push',
            params: { cwd, remote: 'origin', ref: branch, setUpstream: true },
          });
          progress.pushed_head = head;
          progress.pending_effect = undefined;
          save();
          return result(
            'running',
            'Repaired revision pushed; current CI and independent review must run again'
          );
        }
        const ci = await (deps.ci ?? readVcsDevelopmentCiProof)(pr, { cwd });
        if (ci.state === 'pending')
          return result('running', 'Waiting for required CI; no repair attempt consumed');
        if (ci.state === 'failure') {
          if (terminal || pr.state !== 'open')
            return result(
              'blocked',
              'Post-publication CI failed; preserve merge evidence for operator recovery'
            );
          if (!spec.factory_envelope) {
            return queueRepair(
              input,
              state,
              item,
              progress,
              maxRepairs,
              assertChild,
              deps,
              result,
              {
                kind: 'ci_failure',
                head_sha: pr.headSha,
                required_checks: ci.requiredChecks,
                reasons: ci.reasons,
              }
            );
          }
          let syncPlan: FactoryMainSyncPlan | undefined;
          if (deps.syncBaseSha) {
            const latestBaseSha = await deps.syncBaseSha(pr, { cwd });
            if (latestBaseSha && latestBaseSha !== pr.baseSha) {
              const syncAssessment = assessFactoryBranchMainSync({
                cwd,
                baseSha: latestBaseSha,
                headSha: pr.headSha,
                tenantSlug: state.tenant_slug,
                factoryPolicy: deps.factoryPolicy,
                envelope: spec.factory_envelope,
                run: deps.git ? (_command, args) => deps.git!(args, cwd) : undefined,
              });
              syncPlan = syncAssessment;
              if (syncAssessment.classification === 'semantic') {
                return result('blocked', syncAssessment.reason);
              }
            }
          }
          const failures = deps.ciTriage
            ? await deps.ciTriage(pr, ci)
            : [classifyCiProofFailure(ci)];
          const decision = planFactoryCiAutofix({
            failures,
            priorSignatures: progress.ci_failure_signatures ?? [],
            attemptsUsed: progress.repairs,
            maxAttempts: Math.min(maxRepairs, spec.factory_envelope.max_ci_repair_attempts),
            tenantSlug: state.tenant_slug,
            changedPaths: sourcePaths,
            factoryPolicy: deps.factoryPolicy,
          });
          const nextSignatures = [
            ...new Set([
              ...(progress.ci_failure_signatures ?? []),
              ...decision.observed_signatures,
            ]),
          ].slice(0, 16);
          if (nextSignatures.length > 0) progress.ci_failure_signatures = nextSignatures;
          if (decision.action === 'escalate_human') {
            save();
            return result('blocked', decision.reason);
          }
          if (decision.action === 'retry_ci_or_wait') {
            save();
            return result('running', decision.reason);
          }
          return queueRepair(input, state, item, progress, maxRepairs, assertChild, deps, result, {
            kind: 'ci_failure',
            head_sha: pr.headSha,
            required_checks: ci.requiredChecks,
            reasons: ci.reasons,
            factory_ci_autofix: {
              action: decision.action,
              primary_signature: decision.primary_signature,
              primary_class: decision.primary_class,
              next_commands: decision.next_commands.slice(0, 8),
              ...(syncPlan
                ? {
                    sync_plan: {
                      classification: syncPlan.classification,
                      strategy: syncPlan.strategy,
                      allowed: syncPlan.allowed,
                      conflict_paths: syncPlan.conflict_paths.slice(0, 16),
                      commands: syncPlan.commands.slice(0, 8),
                    },
                  }
                : {}),
            },
          });
        }
        if (ci.state !== 'success') return result('blocked', 'CI provenance is unverified');
        const qa = await recordRequiredCiTaskEvidence(
          {
            state,
            missionPath: dir,
            tasks,
            items: scoped,
            pr,
            ci,
            assertCurrent: () => {
              assertChild();
            },
          },
          deps.recordCiEvidence
        );
        ciVerified = qa.verified;
        if (qa.advanced)
          return result(
            'running',
            'Actual required CI recorded as the standard QA contract evidence; local commands were not run'
          );
        const prepared = {
          cwd,
          ref,
          workItemId: item.item_id,
          reviewTaskId: spec.review_task_id,
          dryRun: false,
          requireSourceDiff: true,
          ...(spec.branch !== undefined ? { branch } : {}),
        };
        const review = (deps.review ?? verifyPreparedWorkItemReview)(prepared, pr, ci, {
          missionGate: false,
        });
        if (!review.ok) {
          if (terminal || pr.state !== 'open')
            return result('blocked', 'Published revision lacks its independent review proof');
          const reviewerItems = scoped.filter(
            (candidate) => candidate.context?.task_id === spec.review_task_id
          );
          if (reviewerItems.length !== 1)
            return result('blocked', 'Register exactly one independent review WorkItem');
          const reviewer = reviewerItems[0];
          const key = digest([pr.repository, pr.headSha, pr.baseSha, ci.policyDigest]);
          if (progress.review_key !== key) {
            check();
            const codeDiff = runHardenedGitProbe(
              ['diff', '--binary', '--no-ext-diff', '--no-textconv', pr.baseSha, pr.headSha, '--'],
              { cwd, maxOutputMB: 1, timeoutMs: 30_000 },
              deps.git ? (_command, args) => deps.git!(args, cwd) : undefined
            );
            if (codeDiff.status !== 0 || codeDiff.error) {
              if (progress.fetched_revision === key)
                throw new Error(
                  'Immutable source diff remains unavailable after its bounded fetch'
                );
              progress.fetched_revision = key;
              save();
              assertChild();
              const fetched = gitFetch(
                cwd,
                { remote: spec.repository_url, ref: pr.baseSha },
                deps.git ? (_command, args) => deps.git!(args, cwd) : undefined
              );
              if (fetched.status !== 0 || fetched.error)
                throw new Error('Pinned repository baseline fetch failed');
              return result(
                'running',
                'Fetched the pinned repository baseline; immutable diff is rechecked next turn'
              );
            }
            if (
              !codeDiff.stdout ||
              Buffer.byteLength(codeDiff.stdout) > DEVELOPMENT_REVIEW_DIFF_MAX_BYTES
            )
              throw new Error(
                'Current immutable source diff is unavailable or exceeds the bounded review size'
              );
            const relative = `evidence/development/${spec.implementation_task_id}/revision.json`;
            (deps.artifact ?? writeDispatchArtifact)(
              path.join(dir, relative),
              {
                kind: 'vcs-development-revision',
                version: 1,
                repository: pr.repository,
                head_sha: pr.headSha,
                base_sha: pr.baseSha,
                head_branch: pr.headBranch,
                base_branch: pr.baseBranch,
                work_item_id: item.item_id,
                ci_policy_sha256: ci.policyDigest,
                code_diff: codeDiff.stdout,
                code_diff_sha256: sha256Hex(codeDiff.stdout),
              },
              { missionId: state.mission_id, missionPath: dir }
            );
            (deps.board ?? writeMissionNextTasks)(dir, (rows) =>
              rows.map((row) =>
                row.task_id === spec.implementation_task_id
                  ? { ...row, target_path: relative }
                  : row.task_id === spec.review_task_id
                    ? {
                        ...row,
                        status: 'planned',
                        artifact_review_receipt: undefined,
                        artifact_review_profile: undefined,
                        description: `${String(row.description ?? '')}\nReview the actual repository diff at the head/base SHA and the CI policy bound in ${relative}.`,
                      }
                    : row
              )
            );
            (deps.update ?? updateWorkItem)({
              itemId: reviewer.item_id,
              expectedVersion: reviewer.version,
              status: 'ready',
            });
            progress.review_key = key;
            save();
            return result(
              'running',
              'Current revision manifest prepared for the independent review executor'
            );
          }
          if (reviewer.status === 'blocked') return pendingWorkItem(reviewer, result);
          if (reviewer.status === 'done' || reviewer.status === 'review')
            return queueRepair(
              input,
              state,
              item,
              progress,
              maxRepairs,
              assertChild,
              deps,
              result,
              {
                kind: 'independent_review',
                head_sha: pr.headSha,
                review_task_id: spec.review_task_id,
                receipt_ref: reviewTask.artifact_review_receipt,
                findings: reviewTask.review_findings ?? [],
                admission_reason: review.reason,
              }
            );
          const reviewAncestors = implementationAncestors(tasks, spec.review_task_id);
          await dispatch(
            scoped
              .filter(
                (candidate) =>
                  reviewAncestors.has(String(candidate.context?.task_id)) &&
                  ['ready', 'backlog'].includes(candidate.status)
              )
              .map((candidate) => candidate.item_id)
          );
          return result(
            'running',
            'Independent revision review advanced through the existing executor'
          );
        }
        // Artifact receipts only validate completed/profiled review rows. The
        // owner must also finish every pre-publication contract before allowing
        // reconciliation to perform an external merge.
        const qualityTasks = tasks.filter(
          (task) =>
            task.task_id !== spec.implementation_task_id &&
            task.task_id !== spec.review_task_id &&
            !['delivery', 'retrospective'].includes(String(task.phase))
        );
        const qualityItems: WorkItem[] = [];
        for (const task of qualityTasks) {
          const candidates = scoped.filter(
            (candidate) => candidate.context?.task_id === task.task_id
          );
          if (candidates.length !== 1)
            return result(
              'blocked',
              'Register exactly one WorkItem for every pre-publication quality contract'
            );
          const candidate = candidates[0];
          if (candidate.metadata?.last_independent_reviewer_status === 'refuted')
            return result(
              'blocked',
              `Pre-publication quality contract ${String(task.task_id)} was refuted; its scoped review evidence requires resolution`
            );
          if (candidate.metadata?.awaiting_approval === true)
            return pendingWorkItem(candidate, result);
          if (
            candidate.lease_id ||
            candidate.attempts?.some((attempt) => attempt.status === 'running')
          )
            return result('running', 'Existing pre-publication quality attempt is still active');
          if (closed.has(String(task.status)) && candidate.status === 'done') continue;
          if (terminal)
            return result(
              'blocked',
              'Terminal mission has unfinished pre-publication quality contracts'
            );
          if (candidate.status === 'blocked') return pendingWorkItem(candidate, result);
          if (
            candidate.status === 'in_progress' ||
            candidate.lease_id ||
            candidate.current_attempt_id
          )
            return result('running', 'Existing pre-publication quality attempt is still active');
          if (!['ready', 'backlog'].includes(candidate.status))
            return result('running', 'Waiting for canonical pre-publication quality acceptance');
          qualityItems.push(candidate);
        }
        if (qualityItems.length) {
          await dispatch(qualityItems.map((candidate) => candidate.item_id));
          return result(
            'running',
            'Remaining mission quality contracts advanced before publication'
          );
        }
        let mergeGate: FactoryMergeGateResult | undefined;
        if (spec.factory_envelope && pr.state === 'open') {
          const prFiles = deps.prFiles
            ? await deps.prFiles(pr, { cwd })
            : sourcePaths.map((entry) => ({ path: entry, additions: 0, deletions: 0 }));
          const changedPaths = prFiles.map((entry) => entry.path);
          const storedWindow =
            progress.factory_veto_head_sha === pr.headSha
              ? progress.factory_veto_window
              : undefined;
          const vetoUpdate = deps.vetoState ? await deps.vetoState(pr, storedWindow) : undefined;
          const effectiveWindow = vetoUpdate?.window ?? storedWindow;
          mergeGate = evaluateFactoryMergeGate({
            envelope: spec.factory_envelope,
            changed_paths: changedPaths,
            files: prFiles,
            ci_green: ci.state === 'success',
            cross_provider_review_verified: review.ok,
            repairs_used: progress.repairs,
            max_repairs: maxRepairs,
            veto_window: effectiveWindow,
            veto_objected: vetoUpdate?.objected,
            now: deps.now?.(),
            tenant_slug: state.tenant_slug,
            factory_policy: deps.factoryPolicy,
            operations_halted: deps.operationsHalted,
            merge_ref: `${pr.repository}@${pr.headSha}`,
          });
          if (mergeGate.action === 'open_veto_window') {
            progress.factory_veto_head_sha = pr.headSha;
            progress.factory_veto_window = mergeGate.veto_window;
            save();
            return {
              ...result('running', mergeGate.reason),
              factory_merge_decision: mergeGate,
            };
          }
          if (mergeGate.action === 'wait_veto_window') {
            if (
              effectiveWindow &&
              (progress.factory_veto_head_sha !== pr.headSha ||
                JSON.stringify(effectiveWindow) !== JSON.stringify(progress.factory_veto_window))
            ) {
              progress.factory_veto_head_sha = pr.headSha;
              progress.factory_veto_window = effectiveWindow;
              save();
            }
            return {
              ...result('running', mergeGate.reason),
              factory_merge_decision: mergeGate,
            };
          }
          if (mergeGate.action === 'escalate_human') {
            return {
              ...result('blocked', mergeGate.reason),
              factory_merge_decision: mergeGate,
            };
          }
        }
        assertChild();
        const verified = await (deps.reconcile ?? runPreparedVcsDevelopment)(
          prepared,
          (mutation) => {
            assertChild();
            return publish(mutation);
          }
        );
        assertChild();
        if (
          verified.status === 'merged' &&
          /^[a-f0-9]{40,64}$/iu.test(verified.knownMergeCommitSha ?? '')
        ) {
          const convergenceRef = spec.project_delivery
            ? recordProjectDevelopmentConvergence({
                mission: state,
                item,
                repositoryUrl: spec.repository_url,
                prNumber: pr.number,
                baseBranch: pr.baseBranch,
                mergeCommit: verified.knownMergeCommitSha!,
                policyDigest: verified.policyDigest ?? '',
              })
            : undefined;
          const convergencePlan = spec.factory_envelope
            ? buildFactoryConvergencePlan({
                mission_id: state.mission_id,
                mission_status: state.status,
                development_branch: branch,
                merge_commit_sha: verified.knownMergeCommitSha,
                pr_number: pr.number,
                pr_url: pr.url,
                main_ci_verified: true,
              })
            : undefined;
          return {
            ...result('completed', 'Immutable merge commit and required CI verified'),
            evidence_refs: [
              `mission:${state.mission_id}`,
              pr.url,
              `commit:${verified.knownMergeCommitSha}`,
              ...(convergenceRef ? [convergenceRef] : []),
            ],
            ...(mergeGate ? { factory_merge_decision: mergeGate } : {}),
            ...(convergencePlan ? { factory_convergence_plan: convergencePlan } : {}),
          };
        }
        if (verified.status === 'merged')
          return result('blocked', 'Merge verification lacks its immutable commit receipt');
        if (verified.status === 'post_merge_failed' && spec.factory_envelope) {
          const revertCtx = deps.postMergeRevertContext
            ? await deps.postMergeRevertContext(pr, verified)
            : { failureReproducedOnRerun: false, revertAttemptsUsed: 0 };
          if (
            spec.project_delivery &&
            revertCtx.failureReproducedOnRerun &&
            verified.knownMergeCommitSha
          )
            invalidateProjectDevelopmentConvergence(state, item, verified.knownMergeCommitSha);
          const revertPlan = planFactoryPostMergeRevert({
            mission_id: state.mission_id,
            merge_commit_sha: verified.knownMergeCommitSha ?? '',
            pr_number: pr.number,
            incident_id: `${state.mission_id}:${verified.knownMergeCommitSha ?? pr.headSha}`,
            main_ci_failed: true,
            failure_reproduced_on_rerun: revertCtx.failureReproducedOnRerun,
            revert_attempts_used: revertCtx.revertAttemptsUsed ?? 0,
            revert_conflict: revertCtx.revertConflict,
            changed_paths: sourcePaths,
            tenant_slug: state.tenant_slug,
            factory_policy: deps.factoryPolicy,
            apply_demotion: revertCtx.applyDemotion ?? false,
            autonomy_state_deps: revertCtx.autonomyStateDeps,
          });
          return {
            ...result('blocked', revertPlan.reason),
            ...(mergeGate ? { factory_merge_decision: mergeGate } : {}),
            factory_revert_plan: revertPlan,
          };
        }
        return result(
          ['blocked', 'post_merge_failed', 'post_merge_unverified'].includes(verified.status)
            ? 'blocked'
            : 'running',
          verified.nextAction
        );
      } catch (error) {
        if (error instanceof ExternalOperationApprovalRequired && error.approval.requestId)
          return {
            ...result('pending_approval', 'Exact external-operation approval required'),
            approval_request_id: error.approval.requestId,
          };
        return result(
          'blocked',
          error instanceof Error ? error.message : 'Development continuation refused'
        );
      }
    }
  );
}

function implementationAncestors(
  tasks: Array<Record<string, unknown>>,
  implementation: string
): Set<string> {
  const ids = new Set<string>();
  const visit = (id: string) => {
    if (ids.has(id)) return;
    ids.add(id);
    const row = tasks.find((task) => task.task_id === id);
    if (Array.isArray(row?.dependencies))
      for (const dependency of row.dependencies)
        if (typeof dependency === 'string') visit(dependency);
  };
  visit(implementation);
  return ids;
}
function pendingWorkItem(
  item: WorkItem,
  result: (status: MissionDevelopmentResult['status'], reason: string) => MissionDevelopmentResult
): MissionDevelopmentResult {
  return item.metadata?.awaiting_approval === true &&
    typeof item.metadata.approval_request_id === 'string'
    ? {
        ...result('pending_approval', 'Canonical WorkItem is waiting for its exact tool approval'),
        approval_request_id: item.metadata.approval_request_id,
      }
    : result('blocked', 'Canonical WorkItem is blocked; inspect its scoped attempt evidence');
}
function queueRepair(
  input: MissionDevelopmentInput,
  state: MissionState,
  item: WorkItem,
  progress: ContinuationState,
  limit: number,
  assertChild: () => WorkItem,
  deps: MissionDevelopmentDeps,
  result: (status: MissionDevelopmentResult['status'], reason: string) => MissionDevelopmentResult,
  observations: Record<string, unknown>
): MissionDevelopmentResult {
  if (progress.repairs >= limit) return result('blocked', 'Development repair budget exhausted');
  assertChild();
  const nextProgress: ContinuationState = {
    ...progress,
    repairs: progress.repairs + 1,
    pushed_head: undefined,
    review_key: undefined,
    factory_veto_head_sha: undefined,
    factory_veto_window: undefined,
  };
  const dir = missionPathOrNull(deps.missionPath ?? findMissionPath, state.mission_id);
  if (!dir) throw new Error('Repair mission disappeared');
  if (Buffer.byteLength(JSON.stringify(observations)) > 8192)
    throw new Error('Repair observations exceed the bounded model context');
  const evidence = path.join(
    dir,
    `evidence/development/${input.development.implementation_task_id}/repair-${nextProgress.repairs}.json`
  );
  assertChild();
  (deps.artifact ?? writeDispatchArtifact)(
    evidence,
    { mission_id: state.mission_id, work_item_id: item.item_id, observations },
    { missionId: state.mission_id, missionPath: dir }
  );
  const evidenceHash = sha256Hex(readTextFile(evidence));
  const current = assertChild();
  (deps.update ?? updateWorkItem)({
    itemId: current.item_id,
    expectedVersion: current.version,
    status: 'ready',
    metadata: {
      ...current.metadata,
      mission_development: nextProgress,
      development_repair_evidence: pathResolver.toRepoRelative(evidence),
      development_repair_sha256: evidenceHash,
    },
  });
  (deps.board ?? writeMissionNextTasks)(dir, (rows) =>
    rows.map((row) =>
      row.task_id === input.development.implementation_task_id
        ? { ...row, status: 'planned', target_path: progress.original_target_path }
        : row
    )
  );
  return result('running', 'Repair queued on the original claimed WorkItem executor');
}
