import { withCompanyFanoutInvalidation } from '../../../../lib/company-fanout-cache';
import { NextRequest, NextResponse } from 'next/server';
import {
  acceptInboxEntryWithHumanReceipt,
  ProjectDeliverableDecisionError,
  listInboxEntries,
  markInboxEntry,
  type DeliverableInboxStatus,
} from '@agent/core/deliverable-inbox';
import { withExecutionContext } from '@agent/core/authority';
import { requireConciergeMutationAccess } from '../../../../lib/api-guard';
import { conciergeText, resolveConciergeLocale } from '../../../../lib/i18n';
import { readRequestObject } from '../../../../lib/request-input';
import { conciergeErrorResponse, resolveConciergeViewer } from '../../../../lib/viewer-context';
import { resolveConciergeSelectedViewer } from '../../../../lib/selected-tenant';
import { withConciergePersonalInbox } from '../../../../lib/personal-approval-server';
import {
  conciergeDecisionDenied,
  resolveConciergeDecidedBy,
} from '../../../../lib/front-desk-member';

export const dynamic = 'force-dynamic';

const ALLOWED_STATUSES: DeliverableInboxStatus[] = [
  'read',
  'accepted',
  'rejected',
  'changes_requested',
];

/**
 * Customer-decision hand-offs (CD-10/11) land in the same inbox; あなた待ち
 * closes one with "対応済みにする" — an accepted verdict with a human receipt
 * that names what the operator took responsibility for.
 */
const HANDOFF_INBOX_KINDS = new Set([
  'customer_decision_handoff',
  'customer_decision_manual_reminder',
]);

function requestLocale(req: NextRequest) {
  return resolveConciergeLocale(req.headers.get('accept-language') ?? undefined);
}

function isAllowedStatus(value: unknown): value is DeliverableInboxStatus {
  return typeof value === 'string' && ALLOWED_STATUSES.includes(value as DeliverableInboxStatus);
}

async function handlePost(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const denied = requireConciergeMutationAccess(req);
  if (denied) return denied;
  // FD-07: a failed viewer resolution is a hard stop — the request never
  // proceeds on the legacy 'human:concierge' / 'concierge' identity.
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;

  try {
    const { id } = await context.params;
    const parsedBody = await readRequestObject(req, 'request body', ['status', 'note']);
    if (!parsedBody.ok)
      return NextResponse.json({ ok: false, error: parsedBody.error }, { status: 400 });
    const { body } = parsedBody;
    const status = isAllowedStatus(body?.status) ? body.status : null;
    if (!id || !status) {
      return NextResponse.json(
        {
          ok: false,
          error: conciergeText('api.id_status_required', requestLocale(req), {
            statuses: ALLOWED_STATUSES.join('|'),
          }),
        },
        { status: 400 }
      );
    }
    // Personal notifications stay in the installed owner's exact lane. The
    // existing signed owner proof replaces tenant membership only for this
    // personal selection; a company or system selection never enters it.
    const selected = resolveConciergeSelectedViewer(req);
    if (selected.response) return selected.response;
    const personal =
      selected.selection.mode === 'personal'
        ? withConciergePersonalInbox(selected.context, ({ ownerNhi, actorId }) => {
            const entry = listInboxEntries({ entryId: id, ownerNhi }).find(
              (item) => item.tier === 'personal' && item.owner_nhi === ownerNhi
            );
            if (!entry?.scope || entry.scope.owner_nhi !== ownerNhi) return null;
            const updated =
              status === 'accepted'
                ? acceptInboxEntryWithHumanReceipt({
                    entryId: id,
                    scope: entry.scope,
                    actorId,
                    authenticated: true,
                    authMethod: 'surface_session',
                    responsibilityStatement: 'I accept my personal notification.',
                  })
                : markInboxEntry(id, status, {
                    scope: entry.scope,
                    verdictNote: typeof body.note === 'string' ? body.note : undefined,
                    reviewedBy: actorId,
                  });
            return updated ? NextResponse.json({ ok: true, entry: updated }) : null;
          })
        : null;
    if (personal) return personal;
    // The verdict lands on the entry's tenant — the member gate checks the
    // membership for THAT tenant, not the first scope entry (B4/F2).
    const entry = withExecutionContext('sovereign_concierge', () =>
      listInboxEntries({}).find((item) => item.entry_id === id)
    );
    if (!entry) {
      return NextResponse.json(
        { ok: false, error: conciergeText('api.outcome_not_found', requestLocale(req)) },
        { status: 404 }
      );
    }
    if (entry.deliverable_id) {
      // The personal queue aggregates company entries within the full viewer scope.
      const viewer = selected.selection.mode === 'personal' ? selected.viewer : selected.context;
      const scope = entry.scope;
      if (
        !scope?.project_id ||
        !viewer.tierAccess.includes(scope.tier) ||
        (scope.tenant_slug
          ? viewer.tenantSlugs !== 'all' && !viewer.tenantSlugs.includes(scope.tenant_slug)
          : !viewer.includeUntenanted) ||
        (viewer.organizationIds !== 'all' &&
          (!scope.organization_id || !viewer.organizationIds.includes(scope.organization_id))) ||
        (viewer.projectIds !== 'all' && !viewer.projectIds.includes(scope.project_id))
      ) {
        return NextResponse.json(
          { ok: false, error: conciergeText('api.outcome_not_found', requestLocale(req)) },
          { status: 404 }
        );
      }
    }
    const decisionDenied = conciergeDecisionDenied(resolved.context, entry.tenant_slug);
    if (decisionDenied) return decisionDenied;
    const decidedBy = resolveConciergeDecidedBy(resolved.context, entry.tenant_slug);
    if (entry.deliverable_id && !decidedBy) {
      return NextResponse.json(
        { ok: false, error: 'Project deliverable decisions require a verified member.' },
        { status: 403 }
      );
    }
    const writeVerdict = () =>
      status === 'accepted'
        ? acceptInboxEntryWithHumanReceipt({
            entryId: id,
            scope: entry.scope,
            actorId: decidedBy?.id ?? 'human:concierge',
            authenticated: true,
            authMethod: 'surface_session',
            responsibilityStatement: HANDOFF_INBOX_KINDS.has(String(entry.kind ?? ''))
              ? 'I handled this customer decision hand-off on behalf of the operator.'
              : 'I accept this deliverable on behalf of the operator.',
          })
        : markInboxEntry(id, status, {
            scope: entry.scope,
            verdictNote: typeof body?.note === 'string' ? body.note : undefined,
            reviewedBy: decidedBy?.id ?? 'concierge',
          });
    const updated = entry.deliverable_id
      ? withExecutionContext(
          'sovereign_concierge',
          writeVerdict,
          undefined,
          entry.scope?.tenant_slug,
          entry.scope?.organization_id,
          { projectId: entry.scope?.project_id, missionId: entry.scope?.mission_id, taskId: entry.scope?.task_id }
        )
      : writeVerdict();
    if (!updated) {
      return NextResponse.json(
        { ok: false, error: conciergeText('api.outcome_not_found', requestLocale(req)) },
        { status: 404 }
      );
    }
    return NextResponse.json({ ok: true, entry: updated });
  } catch (error) {
    if (error instanceof ProjectDeliverableDecisionError) {
      const outcomes = {
        scope: { status: 404, key: 'api.outcome_not_found' },
        accepting_party: { status: 403, key: 'api.outcome_accepting_party' },
        requirements: { status: 409, key: 'api.outcome_requirements' },
        closed: { status: 409, key: 'api.outcome_already_accepted' },
      } as const;
      const { status, key } = outcomes[error.code];
      return NextResponse.json(
        { ok: false, code: key, error: conciergeText(key, requestLocale(req)) },
        { status }
      );
    }
    return conciergeErrorResponse(error, 500);
  }
}

/** A needs-you mutation: the personal fan-out cache never serves the decided item again. */
export const POST = withCompanyFanoutInvalidation(handlePost);
