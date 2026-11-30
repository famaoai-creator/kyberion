import { conciergeApprovalReviewScope } from './approval-review-scope';
import { conciergeDecisionDenied, resolveConciergeDecidedBy } from './front-desk-member';
import {
  availableHeadlessOperationIds,
  createHeadlessEnvelope,
  filterHeadlessManifestForViewer,
  type HeadlessApiManifest,
  type HeadlessOperationDescriptor,
  type HeadlessResourceDescriptor,
} from '@agent/core/headless-surface-contract';
import { buildCeoSurfaceSummary, type CeoSurfaceSummary } from '@agent/core/ceo-surface-summary';
import { withExecutionContext } from '@agent/core/authority';
import { readApprovalPublicationPreview } from '@agent/core/surface/approval-publication-preview';
import {
  conciergeApprovalSnapshot,
  conciergeViewerPersonIds,
  withConciergePersonalInbox,
} from './personal-approval-server';
import type { OperatorHomeScopeFilter } from '@agent/core/surface/operator-home-summary';
import type { A2UIMessage } from '@agent/core/a2ui';
import {
  conciergeHeadlessScope,
  narrowConciergeScope,
  toSurfaceAuthorizationContext,
  withConciergeViewerContext,
  type ConciergeViewerContext,
} from './viewer-context';
import { ConciergeViewerError } from './viewer-context';
import { authorizeSurfaceContextOperation } from '@agent/core/surface/surface-authn';
import { viewerPersonIds } from '@agent/core/surface/surface-authorization';

const CONCIERGE_OPERATIONS: readonly HeadlessOperationDescriptor[] = [
  {
    operation_id: 'concierge.settings.read',
    resource: 'settings',
    method: 'GET',
    path: '/api/headless/settings',
    description: 'Read the scoped Concierge settings projection (setup state).',
    effect: 'read',
    required_role: 'readonly',
    required_permissions: ['surface.headless.read'],
    input_schema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        organization_id: { type: 'string' },
        project_id: { type: 'string' },
      },
      additionalProperties: false,
    },
    output_schema: { type: 'object', description: 'Setup/settings projection.' },
    a2ui_projection: true,
  },
  {
    operation_id: 'concierge.settings.a2ui',
    resource: 'settings',
    method: 'GET',
    path: '/api/headless/a2ui/settings',
    description: 'Read the scoped Concierge settings as kyberion-base A2UI messages.',
    effect: 'read',
    required_role: 'readonly',
    required_permissions: ['surface.headless.read'],
    input_schema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        organization_id: { type: 'string' },
        project_id: { type: 'string' },
      },
      additionalProperties: false,
    },
    output_schema: { type: 'object', description: 'A2UI message list.' },
    a2ui_projection: true,
  },
  {
    operation_id: 'concierge.home.read',
    resource: 'home',
    method: 'GET',
    path: '/api/headless/home',
    description: 'Read the scoped Concierge secretary home projection.',
    effect: 'read',
    required_role: 'readonly',
    required_permissions: ['surface.headless.read'],
    input_schema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        organization_id: { type: 'string' },
        project_id: { type: 'string' },
        limit: { type: 'integer' },
      },
      additionalProperties: false,
    },
    output_schema: { type: 'object', description: 'CeoSurfaceSummary projection.' },
    a2ui_projection: true,
  },
  {
    operation_id: 'concierge.home.a2ui',
    resource: 'home',
    method: 'GET',
    path: '/api/headless/a2ui/home',
    description: 'Read the scoped Concierge home as A2UI messages.',
    effect: 'read',
    required_role: 'readonly',
    required_permissions: ['surface.headless.read'],
    input_schema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        organization_id: { type: 'string' },
        project_id: { type: 'string' },
        limit: { type: 'integer' },
      },
      additionalProperties: false,
    },
    output_schema: { type: 'object', description: 'A2UI message list.' },
    a2ui_projection: true,
  },
];

const CONCIERGE_RESOURCES: readonly HeadlessResourceDescriptor[] = [
  {
    resource: 'home',
    description: 'Briefing, intent inbox, approval queue, outcomes, and exceptions.',
    query_path: '/api/headless/home',
    a2ui_path: '/api/headless/a2ui/home',
  },
  {
    resource: 'settings',
    description: 'Setup diagnostics, service connections, tenants, and profile state.',
    query_path: '/api/headless/settings',
    a2ui_path: '/api/headless/a2ui/settings',
  },
];

export function buildConciergeHeadlessManifest(): HeadlessApiManifest {
  return {
    api_version: '1',
    surface: 'concierge',
    resources: CONCIERGE_RESOURCES.map((resource) => ({ ...resource })),
    operations: CONCIERGE_OPERATIONS.map((operation) => ({
      ...operation,
      input_schema: { ...operation.input_schema },
      output_schema: { ...operation.output_schema },
    })),
  };
}

export function conciergeManifestForViewer(viewer: ConciergeViewerContext): HeadlessApiManifest {
  return filterHeadlessManifestForViewer(
    toSurfaceAuthorizationContext(viewer),
    buildConciergeHeadlessManifest(),
    authorizeSurfaceContextOperation
  );
}

export function authorizeConciergeOperation(
  viewer: ConciergeViewerContext,
  operationId: string,
  resource?: { tenantSlug?: string; organizationId?: string; projectId?: string; tier?: string }
): void {
  const operation = buildConciergeHeadlessManifest().operations.find(
    (candidate) => candidate.operation_id === operationId
  );
  if (!operation) throw new ConciergeViewerError(403, `unknown headless operation: ${operationId}`);
  const decision = authorizeSurfaceContextOperation({
    context: toSurfaceAuthorizationContext(viewer),
    operation: {
      operationId: operation.operation_id,
      effect: operation.effect,
      requiredRole: operation.required_role,
      requiredPermissions: operation.required_permissions,
    },
    resource,
    surface: 'concierge',
  });
  if (!decision.allowed) throw new ConciergeViewerError(403, decision.reason);
}

/**
 * Display-only PR preview for a `vcs:pr_create` brief. The record already
 * passed the viewer's scope filter; the review artifact is read only for a
 * tenant inside the viewer's scope, under that tenant's context (the reader
 * itself checks the file is in the record's own tenant floor and matches its
 * content hash).
 */
function conciergePublicationPreview(viewer: ConciergeViewerContext) {
  return (record: Parameters<typeof readApprovalPublicationPreview>[0]) => {
    const tenant = record.scope?.tenant_slug;
    if (!tenant || (viewer.tenantSlugs !== 'all' && !viewer.tenantSlugs.includes(tenant)))
      return undefined;
    return withExecutionContext(
      'sovereign_concierge',
      () => readApprovalPublicationPreview(record),
      undefined,
      tenant
    );
  };
}

export function readConciergeHome(
  viewer: ConciergeViewerContext,
  query: {
    tenant?: string | null;
    organizationId?: string | null;
    projectId?: string | null;
    limit?: number;
  }
): CeoSurfaceSummary {
  const narrowed = narrowConciergeScope(viewer, query);
  const includePersonal =
    Array.isArray(narrowed.tenantSlugs) &&
    narrowed.tenantSlugs.length === 0 &&
    !viewer.includeUntenanted;
  const scope: OperatorHomeScopeFilter = {
    tiers: viewer.tierAccess,
    includePersonalApprovals: includePersonal,
    tenantSlugs: narrowed.tenantSlugs,
    organizationIds: narrowed.organizationIds,
    projectIds: narrowed.projectIds,
    // The viewer's person ids admit person-custody records to their owner.
    // Records bound to the installation owner's agent NHI belong to the
    // personal selection only — a company or system view keeps them out.
    personIds: includePersonal ? conciergeViewerPersonIds(viewer) : viewerPersonIds(viewer),
    ...(viewer.includeUntenanted ? { includeUntenanted: true } : {}),
  };
  return withConciergeViewerContext(viewer, () => {
    const snapshot = conciergeApprovalSnapshot(viewer);
    const decisionActors = new Map<string | undefined, string | undefined>();
    const build = (includePersonalInbox = false) =>
      buildCeoSurfaceSummary({
        scope: { ...scope, includePersonalInbox },
        limit: query.limit || 20,
        approvalSnapshot: snapshot,
        approvalBriefSources: { publicationPreview: conciergePublicationPreview(viewer) },
        projectDeliverableDecisionActor: (tenant) => {
          if (viewer.source === 'token' && viewer.role !== 'localadmin') return undefined;
          if (!decisionActors.has(tenant)) {
            decisionActors.set(
              tenant,
              conciergeDecisionDenied(viewer, tenant)
                ? undefined
                : resolveConciergeDecidedBy(viewer, tenant)?.id
            );
          }
          return decisionActors.get(tenant);
        },
      });
    const personal = includePersonal ? withConciergePersonalInbox(viewer, () => build(true)) : null;
    const summary = personal ?? build();
    for (const item of summary.approval_queue) {
      const record = snapshot.find(
        (record) =>
          record.id === item.id &&
          (record.storageChannel ?? record.channel) === item.storage_channel
      );
      if (record) item.review_scope = conciergeApprovalReviewScope(viewer, record);
    }
    return summary;
  });
}

export function conciergeEnvelope<T>(resource: string, data: T, viewer: ConciergeViewerContext) {
  const manifest = conciergeManifestForViewer(viewer);
  return createHeadlessEnvelope({
    surface: 'concierge',
    resource,
    data,
    scope: conciergeHeadlessScope(viewer),
    manifest,
    authorizationContext: toSurfaceAuthorizationContext(viewer),
    authorize: authorizeSurfaceContextOperation,
  });
}

export function conciergeAvailableOperations(viewer: ConciergeViewerContext): string[] {
  return availableHeadlessOperationIds(
    toSurfaceAuthorizationContext(viewer),
    buildConciergeHeadlessManifest(),
    authorizeSurfaceContextOperation
  );
}

export function buildConciergeHomeA2UI(summary: CeoSurfaceSummary): A2UIMessage[] {
  const surfaceId = 'concierge-home';
  return [
    {
      createSurface: {
        surfaceId,
        catalogId: 'expressive-surface',
        title: 'Concierge',
      },
    },
    {
      updateComponents: {
        surfaceId,
        components: [
          {
            id: 'concierge-briefing',
            type: 'display:hero',
            props: { title: 'Today', text: summary.briefing.sentence_ja },
          },
          {
            id: 'concierge-intent-inbox',
            type: 'display:list',
            props: { title: 'Intent Inbox', items: summary.intent_inbox },
          },
          {
            id: 'concierge-approval-queue',
            type: 'display:list',
            props: { title: 'Approval Queue', items: summary.approval_queue },
          },
          {
            id: 'concierge-outcome-feed',
            type: 'display:list',
            props: { title: 'Outcome Feed', items: summary.outcome_feed },
          },
          {
            id: 'concierge-exception-feed',
            type: 'display:list',
            props: { title: 'Exception Feed', items: summary.exception_feed },
          },
        ],
      },
    },
    {
      updateDataModel: {
        surfaceId,
        data: summary as unknown as Record<string, unknown>,
      },
    },
  ];
}

export function parseConciergeLimit(raw: string | null): number {
  if (!raw?.trim()) return 20;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    throw new Error('invalid limit: expected an integer from 1 to 50');
  }
  return value;
}
