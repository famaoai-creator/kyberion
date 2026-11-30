import { getRegisteredEnvText } from '@agent/core/foundation/env';
import { withLock } from '@agent/core/foundation/lock-utils';
import { resolveIdentityContext, withExecutionContextAsync } from '@agent/core/authority';
import {
  currentScopeEnvelope,
  runtimeScopeIdentity,
  mintScopeEnvelope,
  narrowScopeEnvelope,
  withScopeEnvelope,
} from '@agent/core/scope-envelope';
import {
  capturePipelineResumePolicyEnvironment,
  loadPipelineRunJournal,
  openPipelineRunJournal,
  type PipelineJournalScope,
} from '@agent/core/pipeline/pipeline-run-journal';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';
import {
  assertSuspendedApprovalBinding,
  assertSuspendedApprovalSettled,
} from './pipeline-approval-resume-binding.js';
import type { executePipelineFile as PipelineFileRunner } from './pipeline-execution-part-results.js';

/** Resume the protected original library run, never a reconstructed command. */
export async function resumeProtectedLibraryPipelineRun(
  executePipelineFile: typeof PipelineFileRunner,
  runId: string,
  scope: PipelineJournalScope,
  assertCallerCurrent?: () => void,
  validateSource?: (source: string) => void,
  executionSignal?: AbortSignal
) {
  return withLock(`pipeline-resume:${runId}`, () =>
    resumeLibraryPipelineRunLocked(
      executePipelineFile,
      runId,
      scope,
      assertCallerCurrent,
      validateSource,
      executionSignal
    )
  );
}

async function resumeLibraryPipelineRunLocked(
  executePipelineFile: typeof PipelineFileRunner,
  runId: string,
  scope: PipelineJournalScope,
  assertCallerCurrent?: () => void,
  validateSource?: (source: string) => void,
  executionSignal?: AbortSignal
) {
  assertCallerCurrent?.();
  const state = loadPipelineRunJournal(runId, undefined, scope);
  if (state.started?.collector_execution)
    throw new Error(
      '[PIPELINE_RESUME_DENIED] Collector runs require Continuous Operations reconciliation'
    );
  const snapshot = state.started?.library_execution;
  const partition =
    snapshot?.journal_scope ??
    (snapshot && {
      tier: snapshot.payload_scope.tier,
      tenantSlug: snapshot.payload_scope.tenant_slug,
    });
  if (
    !snapshot ||
    state.finished ||
    !state.suspended ||
    partition?.tier !== scope.tier ||
    partition.tenantSlug !== scope.tenantSlug ||
    snapshot.payload_scope.tenant_slug !== scope.tenantSlug ||
    snapshot.identity.tenant_slug !== scope.tenantSlug
  ) {
    throw new Error('[PIPELINE_RESUME_DENIED] Original scoped library execution is not resumable');
  }
  if (!snapshot.scope_identity)
    throw new Error('[PIPELINE_RESUME_DENIED] Original scope identity is missing');
  if (snapshot.resume_owner === 'task' && (!assertCallerCurrent || !validateSource))
    throw new Error(
      '[PIPELINE_RESUME_DENIED] Task-owned continuation requires its live task tool binding'
    );
  validateSource?.(
    String(safeReadFile(pathResolver.rootResolve(state.started!.input_path), { encoding: 'utf8' }))
  );
  assertCallerCurrent?.();
  const originalPolicy = state.started?.execution_authority?.scope_policy;
  const ordinary = snapshot.execution_mode === 'ordinary';
  const authority = state.started?.execution_authority;
  const caller = currentScopeEnvelope()?.identity ?? runtimeScopeIdentity();
  const currentAuthority = ordinary ? capturePipelineResumePolicyEnvironment() : undefined;
  const currentIdentity = ordinary ? resolveIdentityContext() : undefined;
  if (
    ordinary &&
    (!authority ||
      currentIdentity?.role !== snapshot.identity.role ||
      (currentIdentity.baseRole === 'unknown' ? '' : (currentIdentity.baseRole ?? '')) !==
        authority.base_role ||
      (getRegisteredEnvText('SYSTEM_ROLE') ?? '') !== authority.system_role ||
      (getRegisteredEnvText('KYBERION_TASK_GRANTS_PATH') ?? '') !== authority.task_grants_path ||
      currentAuthority?.unsupported_policy_env.length ||
      authority.unsupported_policy_env.length ||
      Object.entries(authority.policy_env).some(
        ([key, value]) => currentAuthority?.policy_env[key] !== value
      ) ||
      caller.tier !== authority.scope.tier ||
      caller.tenant_slug !== authority.scope.tenant_slug ||
      caller.organization_id !== authority.scope.organization_id ||
      caller.project_id !== authority.scope.project_id ||
      caller.mission_id !== authority.scope.mission_id ||
      caller.task_id !== authority.scope.task_id ||
      (getRegisteredEnvText('KYBERION_NHI_ID') ?? '') !== authority.nhi_id ||
      (getRegisteredEnvText('KYBERION_AGENT_ID') ?? '') !== authority.agent_id)
  ) {
    throw new Error('[PIPELINE_RESUME_DENIED] Original ordinary runtime is required');
  }
  const continuationPolicy =
    ordinary && originalPolicy
      ? originalPolicy
      : {
          read_tiers: [snapshot.scope_identity.tier],
          write_tier: snapshot.scope_identity.tier,
          purpose: snapshot.payload_scope.purpose ?? 'original pipeline continuation',
        };
  const originalEnvelope = originalPolicy
    ? mintScopeEnvelope({
        identity: snapshot.scope_identity,
        env: {},
        policy: originalPolicy,
      })
    : undefined;
  const originalContinuation = originalEnvelope
    ? narrowScopeEnvelope(originalEnvelope, {
        identity: snapshot.scope_identity,
        policy: continuationPolicy,
      })
    : undefined;
  const parentEnvelope = currentScopeEnvelope();
  const envelope = parentEnvelope
    ? narrowScopeEnvelope(parentEnvelope, {
        identity: snapshot.scope_identity,
        policy: originalContinuation?.policy ?? continuationPolicy,
      })
    : (originalContinuation ??
      (ordinary
        ? undefined
        : mintScopeEnvelope({
            identity: snapshot.scope_identity,
            env: {},
            policy: continuationPolicy,
          })));
  const resume = () =>
    withExecutionContextAsync(
      snapshot.identity.role,
      async () => {
        const coordination = await import('@agent/core/workforce/work-coordination');
        const owner = snapshot.work_item;
        const { loadApprovalRequest } = await import('@agent/core/governance/approval-store');
        const approval = loadApprovalRequest(
          state.suspended!.storage_channel,
          state.suspended!.approval_request_id
        );
        assertSuspendedApprovalBinding(approval, runId, state.suspended!, {
          tier: snapshot.payload_scope.tier,
          tenantSlug: snapshot.payload_scope.tenant_slug,
        });
        if (
          approval.status === 'rejected' ||
          approval.status === 'cancelled' ||
          approval.status === 'expired'
        ) {
          // This path never invokes the runner, acquires an execution lease, or grants an effect.
          const journal = openPipelineRunJournal(state);
          journal.append('run_finished', {
            status: 'aborted',
            error: `Human authorization ${approval.status}: ${approval.id}`,
          });
          if (owner)
            await coordination.finalizeDeniedSuspendedPipelineWorkItem({
              itemId: owner.id,
              runId,
              approvalRequestId: approval.id,
              storageChannel: approval.storageChannel,
              actorPeerId: owner.agentId,
              expectedAttemptId: owner.attemptId ?? '',
              tenantSlug: owner.tenantSlug,
              sourceHash: snapshot.source_sha256,
            });
          return {
            status: 'aborted' as const,
            results: [],
            context: snapshot.initial_context,
            runId,
          };
        }
        assertSuspendedApprovalSettled(approval);
        const dotCharters = owner?.agentId.startsWith('dot:')
          ? await import('@agent/core/dot/dot-charter')
          : undefined;
        const dotExecutor = dotCharters ? await import('@agent/core/dot/dot-executor') : undefined;
        const validateDot = () => {
          if (!dotCharters || !owner) return undefined;
          const dot = dotCharters.findDotCharter(owner.agentId.slice(4))?.charter;
          if (
            !dot ||
            dot.status !== 'active' ||
            dot.authority.authority_role !== snapshot.identity.role ||
            dot.scope.tenant_slug !== owner.tenantSlug ||
            dot.scope.organization_id !== snapshot.identity.organization_id ||
            !(dot.authority.allowed_pipelines ?? []).includes(state.started!.input_path)
          ) {
            throw new Error(
              '[PIPELINE_RESUME_DENIED] Current Dot authority no longer permits this original pipeline'
            );
          }
          dotExecutor!.assertDotAccountabilityCharter(dot);
          return dot;
        };
        validateDot();
        const continuation = owner
          ? await coordination.resumeSuspendedPipelineWorkItem({
              itemId: owner.id,
              runId,
              approvalRequestId: state.suspended!.approval_request_id,
              storageChannel: state.suspended!.storage_channel,
              actorPeerId: owner.agentId,
              expectedAttemptId: owner.attemptId ?? '',
              tenantSlug: owner.tenantSlug,
              sourceHash: snapshot.source_sha256,
            })
          : undefined;
        const assertCurrent = (): void => {
          assertCallerCurrent?.();
          validateDot();
          if (!owner || !continuation) return;
          const latest = coordination.getWorkItem(owner.id);
          if (
            !latest ||
            latest.status !== 'in_progress' ||
            latest.lease_id !== continuation.lease.lease_id ||
            latest.current_attempt_id !== owner.attemptId ||
            latest.claimed_by_peer_id !== owner.agentId
          ) {
            throw new Error('[PIPELINE_RESUME_DENIED] Continuation lease or attempt changed');
          }
        };
        const release = (
          status: 'done' | 'blocked',
          awaiting?: { runId: string; approvalRequestId: string; storageChannel: string }
        ): void => {
          if (!owner || !continuation) return;
          assertCurrent();
          const latest = coordination.getWorkItem(owner.id)!;
          const previous = latest.metadata?.dot_executor;
          coordination.releaseWorkItem({
            itemId: owner.id,
            leaseId: continuation.lease.lease_id,
            actorPeerId: owner.agentId,
            nextStatus: status,
            ...(status === 'done' ? { effectDisposition: 'completed' as const } : {}),
            summary:
              status === 'done'
                ? `Pipeline ${runId} completed after approval`
                : `Pipeline ${runId} remains held`,
            metadata: {
              ...latest.metadata,
              dot_executor: {
                ...(previous && typeof previous === 'object' ? previous : {}),
                mode: 'pipeline',
                status,
                awaiting_approval: Boolean(awaiting),
                pipeline_run_id: runId,
                ...(awaiting
                  ? {
                      approval_request_id: awaiting.approvalRequestId,
                      storage_channel: awaiting.storageChannel,
                    }
                  : {}),
              },
            },
          });
        };
        try {
          const result = await executePipelineFile(
            pathResolver.rootResolve(state.started!.input_path),
            {
              ...(!ordinary ? { delegatedExecution: 'require' as const } : {}),
              delegatedWorkItem: owner,
              resumeState: state,
              assertExecutionCurrent: assertCurrent,
              executionSignal,
              validateLoadedPipeline: (_pipeline, source) => validateSource?.(source),
              payloadScope: snapshot.payload_scope,
              trustResolved: snapshot.trust_resolved,
              projectTrustApprovalId: snapshot.project_trust_approval_id,
              hasHuman: false,
              quiet: true,
            }
          );
          const currentDot = validateDot();
          if (owner && continuation && currentDot && result.status !== 'suspended') {
            dotExecutor!.recordDotPipelineContinuation(currentDot, continuation.item, {
              runId,
              succeeded: !result.results.some((row) => row.status === 'failed'),
            });
          }
          if (result.status === 'suspended')
            release('blocked', {
              runId: result.runId,
              approvalRequestId: result.approvalRequestId,
              storageChannel: result.storageChannel,
            });
          else release(result.results.some((row) => row.status === 'failed') ? 'blocked' : 'done');
          return result;
        } catch (error) {
          try {
            release('blocked');
          } catch {
            /* the durable lease/hold remains for recovery */
          }
          throw error;
        }
      },
      snapshot.identity.base_role as Parameters<typeof withExecutionContextAsync>[2],
      snapshot.identity.tenant_slug,
      snapshot.identity.organization_id
    );
  return envelope ? withScopeEnvelope(envelope, resume) : resume();
}
