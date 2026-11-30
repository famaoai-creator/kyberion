import { SurfaceManagementError } from '@agent/core/surface/surface-management-mutations';
import { withCompanyFanoutInvalidation } from '../../../../lib/company-fanout-cache';
import { NextRequest, NextResponse } from 'next/server';
import { nowIso } from '@agent/core/foundation';
import {
  getOpsAccessRole,
  guardOpsRequest,
  requireOpsAccess,
} from '../../../../lib/ops/ops-request-guard';
import {
  resolveOpsViewerForRequest,
  strictViewerScopeTenantSlugs,
  ViewerContextError,
  viewerErrorResponse,
} from '../../../../lib/ops/ops-viewer';
import {
  readChronosJsonObject,
  readChronosOptionalStringParam,
} from '../../../../lib/ops/request-input';
import { memoryCandidateVisibleToViewer } from '../../../../lib/ops/knowledge-scope';
import {
  listDistillCandidatesForViewer,
  listReuseProposalsForViewer,
} from '../../../../lib/ops/distill-candidate-scope';
import { CONCIERGE_DECIDED_VIA } from '@agent/core/knowledge/facade-proposal-rows';
import { collectAgentActivity } from '../../../../lib/ops/agent-message-feed';
import { createIntelligenceObservationReadCache } from './intelligence-control-data';
import {
  collectBrowserConversationSessions,
  collectBrowserSessions,
} from '../../../../lib/ops/intelligence-observations';
import { buildRuntimeTopology } from '../../../../lib/ops/runtime-topology';
import { collectComputerSessions } from '../../../../lib/ops/computer-sessions';
import {
  buildTrackGateReadinessSummaries,
  listArtifactRecords,
  listAgentRuntimeLeaseSummaries,
  listAgentRuntimeSnapshots,
  listMemoryPromotionCandidates,
  listMissionSeedRecords,
  listProjectRecords,
  listProjectTrackRecords,
  listServiceBindingRecords,
  listSurfaceOutboxMessages,
  summarizeMissionSeedAssessment,
} from '../../../../lib/ops/intelligence-primitives';
import {
  filterIntelligenceProjectChildren, filterIntelligenceProjects, readProjectManagementForViewer,
  readIntelligenceProjectAssets,
} from './project-management-data';
import { resolveCompany } from '@agent/core/company';
import type { OsKnowledgeTier } from '@agent/core/cloudflare-os-control-plane';
import { inferDeliverableTier } from '../../../../lib/ops/deliverable-inbox';
import * as intelligenceData from './intelligence-observation-data';
import * as intelligenceControlData from './intelligence-control-data';
import {
  parseChronosIntelligenceInput,
  resolveDistillDecisionTenantSelection,
} from './intelligence-input';
import { INTELLIGENCE_ACTION_HANDLERS } from './actions';
import {
  resolveChronosWorkspace,
  workspaceSelectionFromSearchParams,
} from '../../../../lib/ops/workspace-scope';
import { WorkspaceScopeError, type WorkspaceSelection } from '@agent/core/surface/workspace-scope';

let intelligenceSnapshotRevision = 0;

function nextIntelligenceSnapshotRevision(): number {
  intelligenceSnapshotRevision = Math.max(intelligenceSnapshotRevision + 1, Date.now());
  return intelligenceSnapshotRevision;
}

export async function GET(req: NextRequest) {
  try {
    const denied = guardOpsRequest(req);
    if (denied) return denied;
    const accessDenied = requireOpsAccess(req, 'readonly');
    if (accessDenied) return accessDenied;
    const resolvedViewer = resolveOpsViewerForRequest(req);
    if (resolvedViewer.response) return resolvedViewer.response;
    const tenantSlugs = strictViewerScopeTenantSlugs(
      resolvedViewer.context,
      readChronosOptionalStringParam(req.nextUrl.searchParams.get('tenant'))
    );
    const tierAccess = resolvedViewer.context.tierAccess ?? ['public', 'confidential'];
    const allowedTiers = new Set<string>(tierAccess);
    const accessRole = getOpsAccessRole(req);
    const runtimeSupervisorClient =
      await import('@agent/core/agent/agent-runtime-supervisor-client');
    const runtime = listAgentRuntimeSnapshots();
    const rawActiveMissions = intelligenceData
      .collectActiveMissions()
      .filter(
        (mission) =>
          allowedTiers.has(mission.tier) &&
          (tenantSlugs === 'all' ||
            Boolean(mission.tenantSlug && tenantSlugs.includes(mission.tenantSlug)))
      );
    const runtimeLeases = listAgentRuntimeLeaseSummaries()
      .filter((lease) =>
        intelligenceData.missionVisibleToScope(
          lease.owner_type === 'mission'
            ? lease.owner_id
            : typeof lease.metadata?.mission_id === 'string'
              ? lease.metadata.mission_id
              : undefined,
          tenantSlugs,
          tierAccess
        )
      )
      .slice(0, 12);
    const rawSurfaces = await intelligenceControlData.collectSurfaceSummaries();
    const observationReadCache = createIntelligenceObservationReadCache();
    const controlActions = intelligenceControlData.collectControlActions(
      tenantSlugs,
      tierAccess,
      observationReadCache
    );
    const { activeMissions, surfaces } = intelligenceControlData.applyPendingActionSummaries(
      rawActiveMissions,
      rawSurfaces,
      controlActions
    );
    const missionProgress = intelligenceData.collectMissionProgress(activeMissions, tenantSlugs);
    const agentActivity = collectAgentActivity({
      readObservationRecords: (file) => observationReadCache.read(file),
    });
    const agentMessages = agentActivity.messages.filter((message) =>
      intelligenceData.missionVisibleToScope(message.missionId, tenantSlugs, tierAccess)
    );
    const a2aHandoffs = agentActivity.handoffs.filter((handoff) =>
      intelligenceData.missionVisibleToScope(handoff.missionId, tenantSlugs, tierAccess)
    );
    let managedRuntimes: Array<{
      agentId: string;
      provider: string;
      modelId?: string;
      status: string;
      ownerId: string;
      ownerType: string;
      requestedBy?: string;
      leaseKind?: string;
      pid?: number;
      metadata?: Record<string, unknown>;
    }> = [];
    try {
      const daemonRuntimes = await runtimeSupervisorClient.listAgentRuntimesViaDaemon();
      managedRuntimes = daemonRuntimes.map((entry) => ({
        agentId: entry.agent_id,
        provider: entry.provider || 'unknown',
        modelId: entry.model_id || undefined,
        status: entry.status || 'unknown',
        ownerId: entry.owner_id || 'unowned',
        ownerType: entry.owner_type || 'unknown',
        requestedBy:
          typeof entry.metadata?.requestedBy === 'string' ? entry.metadata.requestedBy : undefined,
        leaseKind:
          typeof entry.metadata?.lease_kind === 'string' ? entry.metadata.lease_kind : undefined,
        pid: entry.pid,
        metadata: entry.metadata || undefined,
      }));
    } catch {
      managedRuntimes = runtimeLeases.map((lease) => {
        const snapshot = runtime.find((entry) => entry.agent.agentId === lease.agent_id);
        return {
          agentId: lease.agent_id,
          provider: snapshot?.agent.provider || 'unknown',
          modelId: snapshot?.agent.modelId,
          status: snapshot?.agent.status || 'unknown',
          ownerId: lease.owner_id,
          ownerType: lease.owner_type,
          requestedBy:
            typeof lease.metadata?.requestedBy === 'string'
              ? lease.metadata.requestedBy
              : undefined,
          leaseKind:
            typeof lease.metadata?.execution_mode === 'string'
              ? lease.metadata.execution_mode
              : undefined,
          pid: snapshot?.runtime?.pid,
          metadata: {
            ...(snapshot?.agent.metadata || {}),
            ...(lease.metadata || {}),
          },
        };
      });
    }
    const scopedAgentIds = new Set(runtimeLeases.map((lease) => lease.agent_id));
    const scopedRuntime = runtime.filter((entry) => scopedAgentIds.has(entry.agent.agentId));
    managedRuntimes = managedRuntimes.filter((runtimeEntry) =>
      scopedAgentIds.has(runtimeEntry.agentId)
    );
    const controlActionCatalog = intelligenceControlData.collectControlActionCatalog(accessRole);
    const controlActionAvailability = intelligenceControlData.collectControlActionAvailability(
      accessRole,
      activeMissions,
      surfaces
    );
    const secretApprovals = intelligenceControlData.collectPendingSecretApprovals(
      tenantSlugs,
      tierAccess
    );
    const pendingApprovals = intelligenceControlData.collectPendingApprovals(
      tenantSlugs,
      tierAccess,
      resolvedViewer.context
    );
    const workCoordination = intelligenceData.safeCollect(
      'intelligenceData.collectWorkCoordinationSummary',
      {
        total: 0,
        backlog: 0,
        ready: 0,
        inProgress: 0,
        blocked: 0,
        review: 0,
        done: 0,
        archived: 0,
        runningAttempts: 0,
        recentItems: [],
      },
      () => intelligenceData.collectWorkCoordinationSummary(tenantSlugs, tierAccess)
    );
    const tierProjects = listProjectRecords().filter(
      (project) =>
        allowedTiers.has(project.tier) &&
        Boolean(project.tenant_slug) &&
        (tenantSlugs === 'all' || tenantSlugs.includes(project.tenant_slug as string))
    );
    const projects = filterIntelligenceProjects(tierProjects, resolvedViewer.context).map((project) =>
      intelligenceData.safeCollect('readIntelligenceProjectAssets', project, () =>
        readIntelligenceProjectAssets(project)
      )
    );
    const projectManagement = intelligenceData.safeCollect('collectProjectManagement', [], () =>
      readProjectManagementForViewer(projects, undefined, resolvedViewer.context)
    );
    const { projectTracks, missionSeeds } = filterIntelligenceProjectChildren(
      projects, listProjectTrackRecords(), listMissionSeedRecords()
    );
    const missionSeedAssessment = summarizeMissionSeedAssessment(missionSeeds);
    const requestedTenant = readChronosOptionalStringParam(req.nextUrl.searchParams.get('tenant'));
    const queueRows = listMemoryPromotionCandidates();
    // D8: reuse proposals are queue rows (viewer-scoped by their own scope);
    // legacy DistillCandidateRecords are shown after them as read-only history.
    const reuseProposals = listReuseProposalsForViewer(
      resolvedViewer.context,
      requestedTenant,
      queueRows
    ).map(({ metadata: _metadata, ...proposal }) => ({
      ...proposal,
      review: proposal.decided_via === CONCIERGE_DECIDED_VIA ? 'here' : 'elsewhere',
    }));
    const onQueue = new Set(reuseProposals.map((proposal) => proposal.candidate_id));
    const distillCandidates = [
      ...reuseProposals,
      ...listDistillCandidatesForViewer(resolvedViewer.context, requestedTenant)
        .filter((record) => !onQueue.has(record.candidate_id))
        .map((record) => ({ ...record, review: 'history' as const })),
    ];
    const memoryCandidates = queueRows.filter((candidate) =>
      memoryCandidateVisibleToViewer(candidate, resolvedViewer.context, requestedTenant)
    );
    const nextActions = intelligenceData.buildChronosNextActions({
      pendingApprovals: pendingApprovals.length,
      missionSeeds,
      memoryCandidates,
    });
    const serviceBindings = intelligenceData.filterServiceBindingsToTenant(
      listServiceBindingRecords(),
      projects,
      tenantSlugs
    );
    const scopedSurfaceOutbox = {
      slack: listSurfaceOutboxMessages('slack', { includeTenantNamespaces: true }).filter(
        (message) => intelligenceData.surfaceOutboxVisibleToTenant(message, tenantSlugs, tierAccess)
      ),
      chronos: listSurfaceOutboxMessages('chronos', { includeTenantNamespaces: true }).filter(
        (message) => intelligenceData.surfaceOutboxVisibleToTenant(message, tenantSlugs, tierAccess)
      ),
    };
    const broadOperationalAccess = tenantSlugs === 'all' && tierAccess.includes('confidential');
    const scopedBrowserSessions = broadOperationalAccess ? collectBrowserSessions() : [];
    const scopedBrowserConversationSessions = broadOperationalAccess
      ? collectBrowserConversationSessions()
      : [];
    const scopedComputerSessions = broadOperationalAccess ? collectComputerSessions() : [];
    const allArtifacts = listArtifactRecords().filter((artifact) => {
      if (
        tenantSlugs !== 'all' &&
        (!artifact.tenant_slug || !tenantSlugs.includes(artifact.tenant_slug))
      ) {
        return false;
      }
      const projectTier = artifact.project_id
        ? projects.find((project) => project.project_id === artifact.project_id)?.tier
        : undefined;
      const missionTier = artifact.mission_id
        ? rawActiveMissions.find((mission) => mission.missionId === artifact.mission_id)?.tier
        : undefined;
      const tier = inferDeliverableTier(
        artifact,
        artifact.path?.replace(/\\/g, '/'),
        (projectTier || missionTier) as OsKnowledgeTier | undefined
      );
      return Boolean(tier && allowedTiers.has(tier));
    });
    const recentArtifacts = allArtifacts.slice(-8).reverse();
    const gateReadiness = buildTrackGateReadinessSummaries({
      tracks: projectTracks,
      artifacts: allArtifacts,
    });
    const company = intelligenceControlData.summarizeCompany(
      resolveCompany(
        tenantSlugs !== 'all' && tenantSlugs.length === 1
          ? tenantSlugs[0]
          : intelligenceControlData.resolveChronosTenantSlug()
      )
    );
    return NextResponse.json({
      revision: nextIntelligenceSnapshotRevision(),
      company,
      tenantSlugs,
      activeMissions,
      missionProgress,
      projects,
      projectManagement,
      projectTracks,
      gateReadiness,
      missionSeeds,
      missionSeedAssessment,
      distillCandidates,
      memoryCandidates,
      workCoordination,
      nextActions,
      serviceBindings,
      recentArtifacts,
      pendingApprovals,
      secretApprovals,
      surfaces,
      accessRole,
      recentEvents: intelligenceData.safeCollect(
        'intelligenceControlData.collectRecentEvents',
        [],
        () =>
          intelligenceControlData.collectRecentEvents(tenantSlugs, tierAccess, observationReadCache)
      ),
      agentMessages,
      a2aHandoffs,
      controlActionCatalog,
      controlActionAvailability,
      controlActions,
      controlActionDetails: intelligenceData.safeCollect(
        'intelligenceControlData.collectControlActionDetails',
        {},
        () => intelligenceControlData.collectControlActionDetails(tenantSlugs, tierAccess)
      ),
      ownerSummaries: intelligenceData.safeCollect(
        'intelligenceControlData.collectOwnerSummaries',
        [],
        () => intelligenceControlData.collectOwnerSummaries(tenantSlugs, tierAccess)
      ),
      browserSessions: scopedBrowserSessions,
      browserConversationSessions: scopedBrowserConversationSessions,
      computerSessions: scopedComputerSessions,
      surfaceOutbox: {
        slack: scopedSurfaceOutbox.slack.length,
        chronos: scopedSurfaceOutbox.chronos.length,
      },
      recentSurfaceOutbox: intelligenceData.safeCollect(
        'intelligenceControlData.collectRecentSurfaceOutbox',
        [],
        () =>
          intelligenceControlData
            .collectRecentSurfaceOutbox()
            .filter((message) =>
              intelligenceData.surfaceOutboxVisibleToTenant(message, tenantSlugs, tierAccess)
            )
      ),
      runtime: {
        total: scopedRuntime.length,
        ready: scopedRuntime.filter((entry) => entry.agent.status === 'ready').length,
        busy: scopedRuntime.filter((entry) => entry.agent.status === 'busy').length,
        error: scopedRuntime.filter((entry) => entry.agent.status === 'error').length,
      },
      runtimeLeases,
      runtimeDoctor: intelligenceControlData.buildRuntimeDoctor(
        runtimeLeases,
        activeMissions,
        scopedRuntime
      ),
      runtimeTopology: buildRuntimeTopology({
        surfaces: intelligenceControlData.collectRuntimeTopologySurfaces(surfaces),
        runtimes: managedRuntimes,
        handoffs: a2aHandoffs,
        messages: agentMessages,
      }),
      timestamp: nowIso(),
    });
  } catch (err: any) {
    return viewerErrorResponse(
      err,
      err instanceof ViewerContextError || err instanceof WorkspaceScopeError || err instanceof SurfaceManagementError ? err.status : 500
    );
  }
}

async function handlePost(req: NextRequest) {
  try {
    const denied = guardOpsRequest(req);
    if (denied) return denied;
    const requiresAdmin = requireOpsAccess(req, 'localadmin');
    if (requiresAdmin) return requiresAdmin;
    const resolvedViewer = resolveOpsViewerForRequest(req);
    if (resolvedViewer.response) return resolvedViewer.response;
    const parsedBody = await readChronosJsonObject(req, 'Chronos intelligence');
    if (parsedBody.ok !== true)
      return NextResponse.json(
        { ok: false, outcome: 'not_applied', error: parsedBody.error },
        { status: 400 }
      );
    let body;
    try {
      body = parseChronosIntelligenceInput(parsedBody.body);
    } catch (error) {
      return NextResponse.json(
        {
          ok: false,
          outcome: 'not_applied',
          error: 'Invalid intelligence action',
        },
        { status: 400 }
      );
    }
    const action = body.action;
    if (action.startsWith('memory_') || action === 'approval_decision') {
      const querySelection = workspaceSelectionFromSearchParams(req.nextUrl.searchParams);
      const selected = { ...querySelection };
      for (const [field, key] of [
        ['tenant', 'tenant_slug'],
        ['organization_id', 'organization_id'],
        ['project_id', 'project_id'],
        ['operation_id', 'operation_id'],
        ['tier', 'tier'],
      ] as const) {
        if (body[field] === undefined) continue;
        if (selected[key] !== undefined && selected[key] !== body[field])
          return NextResponse.json(
            { ok: false, outcome: 'not_applied', error: 'Workspace selections disagree' },
            { status: 400 }
          );
        Object.assign(selected, { [key]: body[field] });
      }
      const workspace = resolveChronosWorkspace(
        resolvedViewer.context,
        selected as WorkspaceSelection
      );
      Object.assign(resolvedViewer.context, workspace);
    }
    if (action === 'distill_candidate_decision' || action.startsWith('memory_')) {
      const selection = resolveDistillDecisionTenantSelection(
        typeof body.tenant === 'string' ? body.tenant : undefined,
        readChronosOptionalStringParam(req.nextUrl.searchParams.get('tenant'))
      );
      if (selection.ok === false)
        return NextResponse.json(
          { ok: false, outcome: 'not_applied', error: selection.error },
          { status: 400 }
        );
      strictViewerScopeTenantSlugs(resolvedViewer.context, selection.tenant);
      if (selection.tenant) body.tenant = selection.tenant;
    }

    const handler = INTELLIGENCE_ACTION_HANDLERS[action];
    if (!handler) {
      return NextResponse.json(
        { error: `Unknown intelligence action: ${action}` },
        { status: 400 }
      );
    }
    return await handler(body, resolvedViewer, action, req);
  } catch (err: any) {
    return viewerErrorResponse(
      err,
      err instanceof ViewerContextError || err instanceof WorkspaceScopeError || err instanceof SurfaceManagementError ? err.status : 500
    );
  }
}

/** A needs-you mutation: the personal fan-out cache never serves the decided item again. */
export const POST = withCompanyFanoutInvalidation(handlePost);
