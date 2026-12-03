import { NextRequest, NextResponse } from 'next/server';
import { withExecutionContext } from '@agent/core/authority';
import * as secureIo from '@agent/core/secure-io';
import { requireConciergeMutationAccess } from '../../../lib/api-guard';
import { resolveConciergeLocale } from '../../../lib/i18n';
import {
  PERSONAL_CHARTER_KEY,
  acceptCharterForViewer,
  acceptPendingProposal,
  dismissCharterProposal,
  dismissPersonalProposal,
  proposeCharter,
  previewCharter,
  previewPendingProposal,
  readCharterOverview,
  readPersonalCharterEntry,
} from '../../../lib/charter-server';
import { personalCharterOwner } from '../../../lib/charter-personal-owner';
import { readRequestObject } from '../../../lib/request-input';
import { conciergeErrorResponse, resolveConciergeViewer } from '../../../lib/viewer-context';
import { resolveConciergeSelectedViewer } from '../../../lib/selected-tenant';

export const dynamic = 'force-dynamic';

const asContext = <T>(fn: () => T): T =>
  withExecutionContext('sovereign_concierge', () => secureIo.withSensitivePathMediation(fn));

/**
 * Accountability charters of the viewer's tenants. GET is a read of the
 * viewer's own scope (`?tenant=` may only narrow). POST is either `preview`
 * (returns the exact statement + its digest), `propose` / `dismiss_proposal`
 * (an approver drafts limits; the owner sets it aside), or `accept` (recomputes the
 * statement and refuses if its digest differs from what the human saw). The
 * accountable human is always the authenticated member, never a client field.
 */
export function GET(req: NextRequest) {
  const resolved = resolveConciergeSelectedViewer(req);
  if (resolved.response) return resolved.response;
  try {
    const locale = resolveConciergeLocale(req.nextUrl.searchParams.get('locale') ?? undefined);
    // The personal view adds the installation owner's personal-scope charter.
    const owner =
      resolved.selection.mode === 'personal'
        ? personalCharterOwner(resolved.viewer, req, 'read', 'charter.personal.read').owner
        : undefined;
    const overview = asContext(() => {
      const base = readCharterOverview(
        resolved.context,
        req.nextUrl.searchParams.get('tenant'),
        {},
        new Date(),
        locale
      );
      return owner
        ? {
            ...base,
            tenants: [...base.tenants, readPersonalCharterEntry(owner, {}, new Date(), locale)],
          }
        : base;
    });
    return NextResponse.json(
      { ok: true, ...overview },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return conciergeErrorResponse(error, 500);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireConciergeMutationAccess(req);
  if (denied) return denied;
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;
  try {
    const parsedBody = await readRequestObject(req, 'request body', [
      'action',
      'form',
      'statement_sha256',
      'note',
      'tenant_slug',
    ]);
    if (!parsedBody.ok) {
      return NextResponse.json({ ok: false, error: parsedBody.error }, { status: 400 });
    }
    const { body } = parsedBody;
    const action = body?.action;
    if (
      action !== 'preview' &&
      action !== 'accept' &&
      action !== 'propose' &&
      action !== 'dismiss_proposal' &&
      action !== 'preview_proposal' &&
      action !== 'accept_proposal'
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'action must be preview, accept, propose, dismiss_proposal, preview_proposal or accept_proposal',
        },
        { status: 400 }
      );
    }
    // Personal-scope actions go through the installation-owner gate (writes audited).
    let owner: ReturnType<typeof personalCharterOwner>['owner'];
    if (body?.tenant_slug === PERSONAL_CHARTER_KEY) {
      const mode = action === 'preview_proposal' ? 'read' : 'write';
      const gate = personalCharterOwner(resolved.context, req, mode, `charter.personal.${action}`);
      if (gate.response) return gate.response;
      owner = gate.owner;
    }
    const result = asContext(() => {
      if (action === 'preview_proposal') {
        return previewPendingProposal(resolved.context, body?.tenant_slug, owner);
      }
      if (action === 'accept_proposal') {
        return acceptPendingProposal(
          resolved.context,
          body?.tenant_slug,
          body?.statement_sha256,
          owner
        );
      }
      if (action === 'dismiss_proposal' && body?.tenant_slug === PERSONAL_CHARTER_KEY) {
        return dismissPersonalProposal(owner);
      }
      if (action === 'preview') return previewCharter(resolved.context, body?.form);
      if (action === 'propose') return proposeCharter(resolved.context, body?.form, body?.note);
      if (action === 'dismiss_proposal') {
        return dismissCharterProposal(resolved.context, body?.tenant_slug);
      }
      return acceptCharterForViewer(resolved.context, body?.form, body?.statement_sha256);
    });
    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return conciergeErrorResponse(error, 500);
  }
}
