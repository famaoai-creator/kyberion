import { respondToPhaseGateProposal } from './phase-gate-proposal';
import { intelligencePhaseMatchesProject } from './project-management-data';
import { serverDelegatedChildEnv } from '../../../../lib/server-child-env';
import { isolatedScopeEnvPath } from '@agent/core/scope-context';
import { MEMORY_ACTION_HANDLERS } from './memory-actions';
import { scopedLearningApprovalVisibleToViewer } from '../../../../lib/ops/scoped-learning-approval-visibility';
import { isScopedLearningApprovalRequest } from '@agent/core/knowledge/scoped-learning-approval-visibility';
import { NextResponse, type NextRequest } from 'next/server';
import { listManagedProjectAssetReferences } from '@agent/core/information-assets/catalog';
import { managementAuthorization } from '../../../../lib/management-server';
import { randomUUID } from 'node:crypto';
import { nowIso } from '@agent/core/foundation';
import { strictViewerScopeTenantSlugs, type ViewerContext } from '../../../../lib/ops/ops-viewer';
import {
  resolveApprovalTenant,
  approvalMatchesWorkspace,
} from '../../../../lib/ops/su-surface-data';
import { custodyOfScope, viewerPersonIds } from '@agent/core/surface/surface-authorization';
import type { ResolvedWorkspaceScope } from '@agent/core/surface/workspace-scope';
import { memoryCandidateVisibleToViewer } from '../../../../lib/ops/knowledge-scope';
import {
  DistillCandidateAmbiguityError,
  resolveDistillCandidateForViewer,
  resolveReuseProposalForViewer,
} from '../../../../lib/ops/distill-candidate-scope';
import { CONCIERGE_DECIDED_VIA } from '@agent/core/knowledge/facade-proposal-rows';
import { applyBrowserSessionControl } from '../../../../lib/ops/browser-session-control';
import {
  buildTrackGateReadinessSummaries,
  buildTrackNextWorkProposal,
  captureMissionSeedProposal,
  clearSurfaceOutboxMessage,
  decideApprovalRequest,
  loadApprovalRequest,
  normalizeRejectionReasonCategory,
  surfaceDecisionAuthMethod,
  surfaceDecisionBinding,
  enqueueSurfaceNotification,
  emitChannelSurfaceEvent,
  emitMissionOrchestrationObservation,
  enqueueMissionOrchestrationEvent,
  listArtifactRecords,
  listAgentRuntimeLeaseSummaries,
  listMemoryPromotionCandidates,
  listSurfaceOutboxMessages,
  loadMissionSeedRecord,
  loadProjectRecord,
  loadProjectTrackRecord,
  materializeTrackArtifactSkeleton,
  pathResolver,
  promoteMemoryCandidateToKnowledge,
  promotePersonalMemoryCandidates,
  restartAgentRuntime,
  safeExec,
  saveMissionSeedRecord,
  saveProjectRecord,
  savePromotedMemoryRecord,
  startMissionOrchestrationWorker,
  stopAgentRuntime,
  updateFacadeProposal,
} from '../../../../lib/ops/intelligence-primitives';
import { withStoreGrant } from '@agent/core/authority';
import {
  memberBindingDenied,
  resolveMemberByPrincipal,
} from '@agent/core/organization/member-registry';
import * as intelligenceData from './intelligence-observation-data';
import * as intelligenceControlData from './intelligence-control-data';
import { parseChronosIntelligenceInput } from './intelligence-input';

export type IntelligenceActionHandler = (
  body: ReturnType<typeof parseChronosIntelligenceInput>,
  /** Only ever called after the route returned on `resolvedViewer.response`. */
  resolvedViewer: { context: ViewerContext },
  action: string,
  request?: NextRequest
) => Promise<NextResponse>;

export async function projectRootForAction(
  project: NonNullable<ReturnType<typeof loadProjectRecord>>,
  request?: NextRequest
): Promise<string | null> {
  if (!project.asset_ids?.length) return intelligenceData.resolveProjectRootPath(project);
  if (!request || project.tier !== 'confidential' || !project.tenant_slug || !project.organization_id)
    return null;
  const auth = managementAuthorization(request, project.tenant_slug);
  const references = await listManagedProjectAssetReferences(auth, {
    tenant_slug: project.tenant_slug,
    organization_id: project.organization_id,
    project_id: project.project_id,
  });
  return intelligenceData.resolveProjectRootPath({ ...project, repositories: references.repositories });
}

const closeOrRestartBrowserSession: IntelligenceActionHandler = async (
  body,
  resolvedViewer,
  action
) => {
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId) {
    return NextResponse.json({ error: 'Missing sessionId' }, { status: 400 });
  }
  const requestedTenant = typeof body?.tenant === 'string' ? body.tenant : undefined;
  const allowedTenants = strictViewerScopeTenantSlugs(resolvedViewer.context, requestedTenant);
  if (allowedTenants !== 'all') {
    return NextResponse.json(
      { error: 'Browser session has no resolvable tenant scope' },
      { status: 403 }
    );
  }
  const ok = applyBrowserSessionControl(
    sessionId,
    action as 'close_browser_session' | 'restart_browser_session'
  );
  if (!ok) {
    return NextResponse.json({ error: 'Browser session not found' }, { status: 404 });
  }
  emitMissionOrchestrationObservation({
    decision: 'browser_session_control_applied',
    event_type: 'browser_session_control_applied',
    requested_by: 'chronos_localadmin',
    resource_id: sessionId,
    action,
    why: 'Chronos operator applied browser session control from the browser session panel.',
  });
  return NextResponse.json({
    status: 'ok',
    action,
    sessionId,
    ts: nowIso(),
  });
};

const runtimeLeaseRemediation: IntelligenceActionHandler = async (body, resolvedViewer, action) => {
  const agentId = typeof body?.agentId === 'string' ? body.agentId : '';
  if (!agentId) {
    return NextResponse.json({ error: 'Missing agentId' }, { status: 400 });
  }
  const lease = listAgentRuntimeLeaseSummaries().find((entry) => entry.agent_id === agentId);
  if (!lease) {
    return NextResponse.json({ error: 'Runtime lease not found' }, { status: 404 });
  }
  const leaseMissionId =
    lease.owner_type === 'mission'
      ? lease.owner_id
      : typeof lease.metadata?.mission_id === 'string'
        ? lease.metadata.mission_id
        : undefined;
  const leaseError = intelligenceData.missionScopeError(
    resolvedViewer.context,
    leaseMissionId || '',
    typeof body?.tenant === 'string' ? body.tenant : undefined
  );
  if (leaseError) return leaseError;

  if (action === 'cleanup_runtime_lease') {
    await stopAgentRuntime(agentId, 'chronos_localadmin');
  } else {
    await restartAgentRuntime(agentId, 'chronos_localadmin');
  }
  emitMissionOrchestrationObservation({
    decision: 'runtime_lease_remediation_applied',
    event_type: 'runtime_lease_remediation_applied',
    requested_by: 'chronos_localadmin',
    resource_id: agentId,
    action,
    why: 'Chronos operator applied runtime lease remediation from the doctor view.',
  });
  const remediationAction =
    action === 'cleanup_runtime_lease' ? 'cleanup_runtime_lease' : 'restart_runtime_lease';
  intelligenceControlData.recordRuntimeRemediationArtifacts({
    action: remediationAction,
    agentId,
    lease,
  });
  return NextResponse.json({
    status: 'ok',
    action,
    agentId,
    ts: nowIso(),
  });
};

export const INTELLIGENCE_ACTION_HANDLERS: Record<string, IntelligenceActionHandler> = {
  approval_decision: async (body, resolvedViewer, action) => {
    const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
    const storageChannel = typeof body?.storageChannel === 'string' ? body.storageChannel : '';
    const channel = typeof body?.channel === 'string' ? body.channel : '';
    const decision =
      body?.decision === 'approved' || body?.decision === 'rejected' ? body.decision : null;
    if (!requestId || !storageChannel || !channel || !decision) {
      return NextResponse.json({ error: 'Missing approval decision payload' }, { status: 400 });
    }
    // LC-10: carry the operator's rejection reason (ask-why on the panel)
    // into the decision so the event stream and learning loops see it.
    const decisionNote = typeof body?.note === 'string' ? body.note.trim() : '';
    const decisionReasonCategory = normalizeRejectionReasonCategory(body?.reasonCategory);
    const approvalRecord = loadApprovalRequest(storageChannel, requestId);
    if (!approvalRecord) {
      return NextResponse.json({ error: 'Approval request not found' }, { status: 404 });
    }
    const workspaceViewer = resolvedViewer.context as typeof resolvedViewer.context &
      Partial<ResolvedWorkspaceScope>;
    if (
      !approvalMatchesWorkspace(
        approvalRecord,
        {
          tenantSlugs: workspaceViewer.tenantSlugs,
          organizationIds: workspaceViewer.organizationIds ?? 'all',
          projectIds: workspaceViewer.projectIds ?? 'all',
          tierAccess: workspaceViewer.tierAccess ?? ['public', 'confidential'],
          selection: workspaceViewer.selection ?? { kind: 'tenant' },
        },
        resolvedViewer.context
      )
    )
      return NextResponse.json({ error: 'Approval request not found' }, { status: 404 });
    if (
      !scopedLearningApprovalVisibleToViewer(
        approvalRecord,
        resolvedViewer.context,
        typeof body.tenant === 'string' ? body.tenant : undefined
      )
    )
      return NextResponse.json({ error: 'Approval request not found' }, { status: 404 });
    const approvalTenant = resolveApprovalTenant(approvalRecord);
    const allowedTenants = strictViewerScopeTenantSlugs(
      resolvedViewer.context,
      typeof body?.tenant === 'string' ? body.tenant : undefined
    );
    const approvalCustody = custodyOfScope(approvalRecord.scope);
    if (approvalCustody.kind === 'invalid') {
      return NextResponse.json({ error: 'Invalid approval custody' }, { status: 403 });
    }
    if (approvalCustody.kind === 'person' && typeof body.tenant === 'string') {
      return NextResponse.json(
        { error: 'Approval is outside the selected tenant' },
        { status: 403 }
      );
    }
    if (
      approvalCustody.kind !== 'person' &&
      allowedTenants !== 'all' &&
      (!approvalTenant || !allowedTenants.includes(approvalTenant))
    ) {
      return NextResponse.json(
        { error: 'Approval is outside the viewer tenant scope' },
        { status: 403 }
      );
    }
    // FD-10: resolve the member behind this decision (B4). A resolved
    // member decides only through the membership role they hold on the
    // approval's tenant — owner or approver, positively allowed. An
    // unresolved principal keeps the legacy chronos identity.
    // Member profiles live under knowledge/personal/members/ (personal
    // tier). chronos_gateway has no personal tier_access, so resolve with
    // nhi_accountability_reader — the read-only member-lookup role.
    const decisionMember = withStoreGrant('nhi_accountability_reader', () =>
      resolveMemberByPrincipal({
        principalId: resolvedViewer.context.principalId,
        source: resolvedViewer.context.source,
        registrationLabel: resolvedViewer.context.registrationLabel,
        memberId: resolvedViewer.context.memberId,
      })
    );
    // An asserted member binding that fails to resolve (suspended or
    // removed memberId, or a registration label matching a suspended
    // member's access_registrations) must never fall back to the legacy
    // sovereign identity (F1).
    const bindingDenied =
      !decisionMember &&
      withStoreGrant('nhi_accountability_reader', () =>
        memberBindingDenied({
          principalId: resolvedViewer.context.principalId,
          source: resolvedViewer.context.source,
          registrationLabel: resolvedViewer.context.registrationLabel,
          memberId: resolvedViewer.context.memberId,
        })
      );
    if (bindingDenied) {
      return NextResponse.json({ error: 'member binding could not be verified' }, { status: 403 });
    }
    // A person-bound approval can only be decided by its owner — a
    // decision-capable membership on any tenant does not extend to
    // another person's records (P4 custody on the decision path).
    const decisionCustody = custodyOfScope(
      approvalRecord.scope as
        { tenant_slug?: string; owner_nhi?: string; nhi_id?: string } | undefined
    );
    if (decisionCustody.kind === 'person') {
      const deciderIds = new Set([
        ...viewerPersonIds(resolvedViewer.context),
        ...(decisionMember ? [decisionMember.member_id] : []),
      ]);
      if (!deciderIds.has(decisionCustody.ref)) {
        return NextResponse.json(
          { error: 'Only the owner may decide this request' },
          { status: 403 }
        );
      }
    }
    let decisionRole: 'owner' | 'approver' | 'sovereign' = 'sovereign';
    if (decisionMember) {
      const isDecisionCapable = (role?: string) => role === 'owner' || role === 'approver';
      if (approvalTenant) {
        // The decision lands on the approval's tenant — the membership
        // for THAT tenant decides, never an arbitrary scope entry (F2).
        const membership = decisionMember.memberships.find(
          (item) => item.tenant_slug === approvalTenant
        );
        if (!isDecisionCapable(membership?.role)) {
          return NextResponse.json(
            { error: 'This member role cannot record decisions' },
            { status: 403 }
          );
        }
        decisionRole = membership.role as 'owner' | 'approver';
      } else {
        // The approval's tenant could not be resolved — every membership
        // must be decision-capable so a viewer/operator membership cannot
        // be laundered through an ambiguous decision.
        if (
          decisionMember.memberships.length === 0 ||
          decisionMember.memberships.some((item) => !isDecisionCapable(item.role))
        ) {
          return NextResponse.json(
            { error: 'This member role cannot record decisions' },
            { status: 403 }
          );
        }
        const roles = new Set(decisionMember.memberships.map((item) => item.role));
        decisionRole =
          roles.size === 1
            ? (decisionMember.memberships[0].role as 'owner' | 'approver')
            : 'approver';
      }
    }
    // chronos_localadmin may write active/shared/coordination/channels/
    // (including terminal approvals). chronos_gateway cannot — using it
    // here surfaces as a wire "internal" error on approval_decision.
    const updated = decideApprovalRequest('chronos_localadmin', {
      channel,
      storageChannel,
      requestId,
      decision,
      decidedBy: decisionMember ? `user:${decisionMember.member_id}` : 'chronos-localadmin',
      decidedByRole: decisionRole,
      // HA-05: the sovereign fallback (no resolved member) is the
      // localadmin bearer, never a verified surface session.
      authMethod: surfaceDecisionAuthMethod(
        resolvedViewer.context.principal,
        Boolean(decisionMember)
      ),
      decidedByType: 'human',
      authenticated: true,
      deciderPrincipal: resolvedViewer.context.principal,
      ...surfaceDecisionBinding(approvalRecord, body?.presentedDigest),
      note: decisionNote || 'Decision captured from Chronos approval panel.',
      reasonCategory: decisionReasonCategory,
    });
    if (!isScopedLearningApprovalRequest(updated))
      enqueueSurfaceNotification({
        surface: 'presence',
        requestId: updated.correlationId || updated.id,
        title: `Approval ${decision}`,
        channel: 'chronos',
        threadTs: updated.correlationId || updated.id,
        sourceAgentId: 'chronos_gateway',
        text: intelligenceData.buildApprovalDecisionText({
          title: updated.title,
          decision,
          missionId: updated.requestedByContext?.missionId,
          serviceId: updated.target?.serviceId,
        }),
        status: decision === 'approved' ? 'success' : 'error',
      });
    return NextResponse.json({ ok: true, approval: updated });
  },
  ...MEMORY_ACTION_HANDLERS,
  distill_candidate_decision: async (body, resolvedViewer, action) => {
    const candidateId = typeof body?.candidateId === 'string' ? body.candidateId : '';
    const decision =
      body?.decision === 'promote' || body?.decision === 'archive' ? body.decision : null;
    if (!candidateId || !decision) {
      return NextResponse.json(
        { error: 'Missing distill candidate decision payload' },
        { status: 400 }
      );
    }
    const requestedTenant = typeof body?.tenant === 'string' ? body.tenant : undefined;
    // D8: proposals are MemoryCandidate queue rows resolved for this viewer
    // server-side. Legacy DistillCandidateRecords are read-only history.
    let candidate;
    try {
      candidate = resolveReuseProposalForViewer(
        candidateId,
        resolvedViewer.context,
        requestedTenant
      );
      if (
        !candidate &&
        resolveDistillCandidateForViewer(candidateId, resolvedViewer.context, requestedTenant)
      )
        return NextResponse.json(
          {
            error:
              'This is a past proposal kept as history. It can no longer be decided here; an operator can move pending ones onto the review queue with pnpm kyberion learning prepare --migrate.',
          },
          { status: 409 }
        );
    } catch (error) {
      if (error instanceof DistillCandidateAmbiguityError)
        return NextResponse.json({ error: error.message }, { status: 409 });
      throw error;
    }
    if (!candidate) {
      return NextResponse.json({ error: 'Distill candidate not found' }, { status: 404 });
    }
    if (candidate.decided_via !== CONCIERGE_DECIDED_VIA)
      return NextResponse.json(
        { error: `This proposal is decided with ${candidate.decided_via}, not on this page.` },
        { status: 409 }
      );
    if (candidate.status !== 'proposed')
      return NextResponse.json({ error: 'This proposal was already decided.' }, { status: 409 });
    const spec = { recordKind: candidate.record_kind! };
    let updated: typeof candidate | null = candidate;
    if (decision === 'archive') {
      updated = updateFacadeProposal(
        spec,
        candidateId,
        { status: 'archived' },
        { scope: candidate.scope }
      );
    } else {
      // Pre-D8 public proposals were unscoped; the publication guard still
      // reads "no scope" as public product knowledge.
      const { scope, record_kind: _kind, decided_via: _via, ...view } = candidate;
      const saved = savePromotedMemoryRecord(
        {
          ...view,
          ...(scope && scope.tier !== 'public' ? { scope } : {}),
        } as Parameters<typeof savePromotedMemoryRecord>[0],
        { executionRole: 'chronos_gateway' }
      );
      updated = updateFacadeProposal(
        spec,
        candidateId,
        { status: 'promoted', promoted_ref: saved.logicalPath },
        { scope: candidate.scope }
      );
    }
    if (!updated)
      return NextResponse.json(
        { error: 'Distill candidate changed during the decision' },
        { status: 409 }
      );
    // Presence still aggregates notifications without viewer authorization.
    // Keep scoped content in the authorized response, never that broad feed.
    if (!updated.scope || updated.scope.tier === 'public')
      enqueueSurfaceNotification({
        surface: 'presence',
        requestId: updated.candidate_id,
        title: decision === 'promote' ? 'Memory promoted' : 'Memory archived',
        channel: 'chronos',
        threadTs: updated.candidate_id,
        sourceAgentId: 'chronos_gateway',
        text:
          decision === 'promote'
            ? `${updated.title} was promoted for reuse.${intelligenceData.buildLearnedNotificationText({ projectId: updated.project_id, language: 'en', candidates: [updated] })}`
            : `${updated.title} was archived from the memory queue.`,
        status: 'success',
      });
    return NextResponse.json({ ok: true, candidate: updated });
  },
  memory_promote_pending: async (body, resolvedViewer, action) => {
    const requestedTenant = typeof body?.tenant === 'string' ? body.tenant : undefined;
    const allowedTenants = strictViewerScopeTenantSlugs(resolvedViewer.context, requestedTenant);
    const dryRun = body?.dryRun === true;
    const approved = listMemoryPromotionCandidates()
      .filter(
        (candidate) =>
          candidate.status === 'approved' &&
          // D8: facade-owned rows promote through their own facade.
          !candidate.origin &&
          !(candidate.scope && candidate.proposed_memory_kind === 'sop') &&
          memoryCandidateVisibleToViewer(candidate, resolvedViewer.context, requestedTenant)
      )
      .sort((a, b) => a.queued_at.localeCompare(b.queued_at));
    if (dryRun) {
      return NextResponse.json({
        status: 'ok',
        action,
        dryRun: true,
        pending: approved.map((candidate) => ({
          candidate_id: candidate.candidate_id,
          proposed_memory_kind: candidate.proposed_memory_kind,
          sensitivity_tier: candidate.sensitivity_tier,
          source_ref: candidate.source_ref,
        })),
        ts: nowIso(),
      });
    }

    const promoted: string[] = [];
    const failed: Array<{ candidate_id: string; reason: string }> = [];
    const supersedes = typeof body?.supersedes === 'string' ? body.supersedes : '';
    for (const candidate of approved) {
      try {
        await promoteMemoryCandidateToKnowledge({
          candidateId: candidate.candidate_id,
          scope: candidate.scope,
          executionRole: 'chronos_gateway',
          ratificationNote: 'Promoted from Chronos control action memory_promote_pending.',
          supersedes,
        });
        promoted.push(candidate.candidate_id);
      } catch (err: any) {
        failed.push({
          candidate_id: candidate.candidate_id,
          reason: err?.message || String(err),
        });
      }
    }

    const personalAutopromote =
      allowedTenants === 'all' && resolvedViewer.context.source === 'loopback'
        ? await promotePersonalMemoryCandidates({
            executionRole: 'chronos_gateway',
            ratificationNote: 'Autopromoted from Chronos control action memory_promote_pending.',
            dryRun: false,
          })
        : { enabled: false, considered: 0, promoted: [], skipped: [] };

    emitMissionOrchestrationObservation({
      event_id: `CA-MEM-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`,
      decision: 'memory_promote_pending_applied',
      event_type: 'memory_promote_pending_applied',
      requested_by: 'chronos_localadmin',
      resource_id: 'memory-promotion-queue',
      operation: 'memory_promote_pending',
      action,
      why: 'Chronos localadmin triggered governed memory promotion for approved queue candidates.',
    });

    return NextResponse.json({
      status: 'ok',
      action,
      promoted_count: promoted.length,
      failed_count: failed.length,
      autopromote: personalAutopromote,
      promoted,
      failed,
      ts: nowIso(),
    });
  },
  next_action_execute: async (body, resolvedViewer, action) => {
    const actionId = typeof body?.actionId === 'string' ? body.actionId : '';
    const operation = typeof body?.operation === 'string' ? body.operation : 'next_action_execute';
    const outcome = body?.outcome === 'failed' ? 'failed' : 'completed';
    const target = typeof body?.target === 'string' ? body.target : 'next-actions';
    const detail = typeof body?.detail === 'string' ? body.detail : '';
    if (!actionId) {
      return NextResponse.json({ error: 'Missing actionId' }, { status: 400 });
    }
    emitMissionOrchestrationObservation({
      event_id: `CA-NEXT-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`,
      decision: 'next_action_executed',
      event_type: 'next_action_executed',
      requested_by: 'chronos_localadmin',
      resource_id: target,
      operation,
      outcome,
      action_id: actionId,
      why: detail || 'Chronos operator executed a recommended next action.',
    });
    return NextResponse.json({
      status: 'ok',
      action,
      actionId,
      operation,
      outcome,
      target,
      ts: nowIso(),
    });
  },
  promote_mission_seed: async (body, resolvedViewer, action, request) => {
    const seedId = typeof body?.seedId === 'string' ? body.seedId : '';
    if (!seedId) {
      return NextResponse.json({ error: 'Missing seedId' }, { status: 400 });
    }
    const seed = loadMissionSeedRecord(seedId);
    if (!seed) {
      return NextResponse.json({ error: 'Mission seed not found' }, { status: 404 });
    }
    const project = loadProjectRecord(seed.project_id);
    if (!project) {
      return NextResponse.json({ error: 'Parent project not found' }, { status: 404 });
    }
    const projectError = intelligenceData.projectScopeError(
      resolvedViewer.context,
      project,
      typeof body?.tenant === 'string' ? body.tenant : undefined
    );
    if (projectError) return projectError;
    const track = seed.track_id ? loadProjectTrackRecord(seed.track_id) : null;
    if (seed.track_id && (!track || !intelligencePhaseMatchesProject(track, project)))
      return NextResponse.json({ error: 'Mission seed Phase is unavailable in this Project' }, { status: 409 });
    const projectPath = await projectRootForAction(project, request);
    if (!projectPath) {
      return NextResponse.json(
        { error: 'Parent project has no governed root_path' },
        { status: 400 }
      );
    }
    const missionId = `MSN-${seed.seed_id.replace(/^MSD-/, '')}`.toUpperCase();
    const persona =
      seed.specialist_id === 'service-operator' ? 'Reliability Engineer' : 'Ecosystem Architect';
    const missionType = seed.mission_type_hint || 'development';
    const executionContract =
      seed.metadata && typeof seed.metadata.execution_contract === 'object'
        ? (seed.metadata.execution_contract as Record<string, unknown>)
        : null;
    const contractTarget =
      typeof executionContract?.review_target === 'string' ? executionContract.review_target : '';
    const contractRepo =
      typeof executionContract?.repository_id === 'string' ? executionContract.repository_id : '';
    const env = {
      ...serverDelegatedChildEnv('mission_controller'),
      KYBERION_SCOPE_ENV_PATH: isolatedScopeEnvPath(),
      KYBERION_TIER: project.tier,
      KYBERION_TENANT: project.tenant_slug ?? '',
      KYBERION_ORGANIZATION_ID: project.organization_id ?? '',
      KYBERION_PROJECT_ID: project.project_id,
      KYBERION_STANCE: '',
      KYBERION_CUSTOMER: '',
    };
    const startArgs = [
      'dist/scripts/mission_controller.js',
      'start',
      missionId,
      '--tier',
      project.tier,
      '--org-role',
      persona,
      ...(project.tenant_slug ? ['--tenant-slug', project.tenant_slug] : []),
      '--mission-type',
      missionType,
      '--project-id',
      project.project_id,
      '--project-path',
      projectPath,
      '--project-relationship',
      'belongs_to',
      '--project-note',
      `Promoted from mission seed ${seed.seed_id}${contractTarget ? ` targeting ${contractTarget}` : ''}${contractRepo ? ` in ${contractRepo}` : ''}`,
    ];
    if (seed.track_id) startArgs.push('--track-id', seed.track_id);
    if (seed.track_name) startArgs.push('--track-name', seed.track_name);
    if (track?.track_type) startArgs.push('--track-type', track.track_type);
    if (track?.lifecycle_model) startArgs.push('--lifecycle-model', track.lifecycle_model);
    if (seed.track_id || seed.track_name) startArgs.push('--track-relationship', 'belongs_to');
    const startOutput = safeExec('node', startArgs, {
      env,
      cwd: pathResolver.rootDir(),
      timeoutMs: 120_000,
    });
    saveMissionSeedRecord({
      ...seed,
      status: 'promoted',
      promoted_mission_id: missionId,
      track_id: seed.track_id,
      track_name: seed.track_name,
      work_loop: seed.work_loop,
      updated_at: nowIso(),
      metadata: {
        ...(seed.metadata || {}),
        start_output: startOutput,
        promoted_execution_contract: executionContract,
      },
    });
    const activeMissions = new Set(project.active_missions || []);
    activeMissions.add(missionId);
    saveProjectRecord({
      ...project,
      active_missions: Array.from(activeMissions),
      metadata: {
        ...(project.metadata || {}),
        last_promoted_seed_id: seed.seed_id,
      },
    });
    // D8: the reuse proposal is a queue row with the started mission's own
    // tier and tenant (and the project when it belongs to that tenant). A
    // non-public mission without a tenant in its state has no scope to write,
    // so nothing is captured.
    captureMissionSeedProposal({
      missionId,
      project,
      seed,
      targetKind: intelligenceData.inferMissionSeedPromotionTargetKind(seed),
      metadata: intelligenceData.buildMissionSeedPromotionMetadata(seed, project),
    });
    emitMissionOrchestrationObservation({
      decision: 'mission_seed_promoted',
      event_type: 'mission_seed_promoted',
      requested_by: 'chronos_localadmin',
      mission_id: missionId,
      resource_id: seed.seed_id,
      why: 'Chronos promoted a project mission seed into a durable mission through mission_controller.',
    });
    enqueueSurfaceNotification({
      surface: 'presence',
      channel: 'voice',
      threadTs: seed.source_task_session_id || seed.seed_id,
      sourceAgentId: 'chronos_localadmin',
      title: `Mission promoted: ${seed.title}`,
      // i18n-exempt: voice notification is intentionally emitted in the seeded content language (ja)
      text: `${project.name} の mission seed 「${seed.title}」を durable mission ${missionId} として開始しました。${intelligenceData.buildLearnedNotificationText({ projectId: project.project_id, language: 'ja' })}`,
    });
    return NextResponse.json({
      status: 'ok',
      action,
      seedId,
      missionId,
      ts: nowIso(),
    });
  },
  create_track_seed: async (body, resolvedViewer, action, request) => {
    const trackId = typeof body?.trackId === 'string' ? body.trackId : '';
    const artifactId = typeof body?.artifactId === 'string' ? body.artifactId : undefined;
    if (!trackId) {
      return NextResponse.json({ error: 'Missing trackId' }, { status: 400 });
    }
    const track = loadProjectTrackRecord(trackId);
    if (!track) {
      return NextResponse.json({ error: 'Track not found' }, { status: 404 });
    }
    const project = loadProjectRecord(track.project_id);
    if (!project) {
      return NextResponse.json({ error: 'Parent project not found' }, { status: 404 });
    }
    const projectError = intelligenceData.projectScopeError(
      resolvedViewer.context,
      project,
      typeof body?.tenant === 'string' ? body.tenant : undefined
    );
    if (projectError) return projectError;
    if (!intelligencePhaseMatchesProject(track, project))
      return NextResponse.json({ error: 'Phase is unavailable in this Project' }, { status: 409 });
    const readiness = buildTrackGateReadinessSummaries({
      tracks: [track],
      artifacts: listArtifactRecords(),
    })[0];
    if (!readiness) {
      return NextResponse.json({ error: 'Track readiness not available' }, { status: 400 });
    }
    const proposal = buildTrackNextWorkProposal({ project, track, readiness, artifactId });
    if (!proposal) {
      return NextResponse.json(
        { error: 'No pending gate artifact to propose' },
        { status: body.expectedProposalDigest === undefined ? 400 : 409 }
      );
    }
    if (proposal.proposed_work_item || body.expectedProposalDigest !== undefined) {
      return respondToPhaseGateProposal({
        action,
        project,
        track,
        proposal,
        readiness,
        expectedDigest:
          typeof body.expectedProposalDigest === 'string' ? body.expectedProposalDigest : undefined,
        viewer: resolvedViewer.context,
      });
    }
    const projectPath = await projectRootForAction(project, request);
    if (!projectPath) {
      return NextResponse.json(
        { error: 'Parent project has no governed root_path' },
        { status: 400 }
      );
    }
    const skeletonPath = materializeTrackArtifactSkeleton({
      projectRootPath: projectPath,
      proposal,
    });
    const existing = loadMissionSeedRecord(proposal.seed_id);
    const now = nowIso();
    const seed = existing || {
      seed_id: proposal.seed_id,
      project_id: project.project_id,
      track_id: track.track_id,
      track_name: track.name,
      source_work_id: `track_gate:${track.track_id}:${proposal.artifact_id}`,
      title: proposal.title,
      summary: proposal.summary,
      status: 'ready' as const,
      specialist_id: proposal.specialist_id,
      outcome_id: proposal.artifact_id,
      mission_type_hint: proposal.mission_type_hint,
      locale: project.primary_locale,
      work_loop: proposal.work_loop,
      created_at: now,
      updated_at: now,
      metadata: {
        proposed_from_gate_id: readiness.current_gate_id,
        template_ref: proposal.template_ref,
        skeleton_path: skeletonPath,
      },
    };
    if (!existing) {
      saveMissionSeedRecord(seed);
    }
    enqueueSurfaceNotification({
      surface: 'presence',
      requestId: seed.seed_id,
      title: 'Track seed proposed',
      channel: 'chronos',
      threadTs: seed.seed_id,
      sourceAgentId: 'chronos_gateway',
      text: `${track.name} needs ${proposal.artifact_id}. Mission seed ${seed.seed_id} is ready for review.`,
      status: 'success',
    });
    return NextResponse.json({
      status: 'ok',
      action,
      seed,
      ts: nowIso(),
    });
  },
  mission_control: async (body, resolvedViewer, action) => {
    const missionId = typeof body?.missionId === 'string' ? body.missionId.toUpperCase() : '';
    const operation = typeof body?.operation === 'string' ? body.operation : '';
    if (!missionId || !operation) {
      return NextResponse.json({ error: 'Missing missionId or operation' }, { status: 400 });
    }
    if (
      ![
        'resume',
        'pause',
        'cancel',
        'refresh_team',
        'prewarm_team',
        'staff_team',
        'finish',
      ].includes(operation)
    ) {
      return NextResponse.json({ error: 'Unsupported mission operation' }, { status: 400 });
    }
    const missionError = intelligenceData.missionScopeError(
      resolvedViewer.context,
      missionId,
      typeof body?.tenant === 'string' ? body.tenant : undefined
    );
    if (missionError) return missionError;

    const event = enqueueMissionOrchestrationEvent({
      eventType: 'mission_control_requested',
      missionId,
      requestedBy: 'chronos_localadmin',
      payload: {
        operation,
        requested_by_surface: 'chronos',
      },
    });
    startMissionOrchestrationWorker(event);

    return NextResponse.json({
      status: 'queued',
      action,
      missionId,
      operation,
      eventId: event.event_id,
      ts: nowIso(),
    });
  },
  intervention_respond: async (body, resolvedViewer, action) => {
    const missionId = typeof body?.missionId === 'string' ? body.missionId.toUpperCase() : '';
    const response = typeof body?.response === 'string' ? body.response.trim() : '';
    const question = typeof body?.question === 'string' ? body.question.trim() : '';
    if (!missionId || !response) {
      return NextResponse.json({ error: 'Missing missionId or response' }, { status: 400 });
    }
    const missionError = intelligenceData.missionScopeError(
      resolvedViewer.context,
      missionId,
      typeof body?.tenant === 'string' ? body.tenant : undefined
    );
    if (missionError) return missionError;
    emitMissionOrchestrationObservation({
      decision: 'mission_intervention_response_recorded',
      event_type: 'mission_intervention_response_recorded',
      requested_by: 'chronos_localadmin',
      mission_id: missionId,
      why: question
        ? `Intervention response recorded for blocking question: ${question}`
        : 'Intervention response recorded from the control surface.',
      response,
    });
    return NextResponse.json({
      status: 'ok',
      action,
      missionId,
      response,
      ts: nowIso(),
    });
  },
  surface_control: async (body, resolvedViewer, action) => {
    const surfaceId = typeof body?.surfaceId === 'string' ? body.surfaceId : '';
    const operation = typeof body?.operation === 'string' ? body.operation : '';
    if (!operation) {
      return NextResponse.json({ error: 'Missing surface operation' }, { status: 400 });
    }

    if (!(
      operation === 'reconcile' ||
      operation === 'status' ||
      ((operation === 'start' || operation === 'stop') && surfaceId)
    )) {
      return NextResponse.json({ error: 'Unsupported surface operation' }, { status: 400 });
    }
    const event = enqueueMissionOrchestrationEvent({
      eventType: 'surface_control_requested',
      missionId: 'MSN-CHRONOS-SURFACE-CONTROL',
      requestedBy: 'chronos_localadmin',
      payload: {
        operation,
        surfaceId: surfaceId || undefined,
        requested_by_surface: 'chronos',
      },
    });
    startMissionOrchestrationWorker(event);

    return NextResponse.json({
      status: 'queued',
      action,
      surfaceId,
      operation,
      eventId: event.event_id,
      ts: nowIso(),
    });
  },
  clear_surface_outbox: async (body, resolvedViewer, action) => {
    const surface =
      body?.surface === 'chronos' ? 'chronos' : body?.surface === 'slack' ? 'slack' : '';
    const messageId = typeof body?.messageId === 'string' ? body.messageId : '';
    if (!surface || !messageId) {
      return NextResponse.json({ error: 'Missing surface or messageId' }, { status: 400 });
    }
    const message = listSurfaceOutboxMessages(surface, { includeTenantNamespaces: true }).find(
      (entry) => entry.message_id === messageId
    );
    const allowedTenants = strictViewerScopeTenantSlugs(
      resolvedViewer.context,
      typeof body?.tenant === 'string' ? body.tenant : undefined
    );
    const allowedTiers = resolvedViewer.context.tierAccess ?? ['public', 'confidential'];
    if (
      !message ||
      !intelligenceData.surfaceOutboxVisibleToTenant(message, allowedTenants, allowedTiers)
    ) {
      return NextResponse.json(
        { error: 'Surface outbox message is outside the viewer tenant scope' },
        { status: 403 }
      );
    }
    clearSurfaceOutboxMessage(surface, messageId, message.scope);
    emitMissionOrchestrationObservation({
      decision: 'surface_outbox_cleared',
      event_type: 'surface_outbox_cleared',
      requested_by: 'chronos_localadmin',
      resource_id: messageId,
      surface,
      why: 'Chronos operator cleared a surface outbox message.',
    });
    emitChannelSurfaceEvent('chronos_gateway', surface, 'outbox', {
      correlation_id: message?.correlation_id || messageId,
      decision: 'surface_outbox_cleared',
      why: 'Chronos operator cleared a surface outbox message from the shared outbox contract.',
      policy_used: 'mission_orchestration_control_plane_v1',
      mission_id:
        typeof message?.correlation_id === 'string' && message.correlation_id.startsWith('MSN-')
          ? message.correlation_id
          : undefined,
      resource_id: messageId,
      surface,
      thread: message?.thread_ts,
      channel: message?.channel,
    });
    return NextResponse.json({
      status: 'ok',
      action,
      surface,
      messageId,
      ts: nowIso(),
    });
  },
  close_browser_session: closeOrRestartBrowserSession,
  restart_browser_session: closeOrRestartBrowserSession,
  cleanup_runtime_lease: runtimeLeaseRemediation,
  restart_runtime_lease: runtimeLeaseRemediation,
};
