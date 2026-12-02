import type { NextRequest, NextResponse } from 'next/server';
import { resolveOperatorDisplayName } from '@agent/core/surface/operator-identity';
import type { PersonalCharterOwner } from './charter-server';
import {
  requireConciergeInstallationAccess,
  resolveConciergeInstallationAccess,
} from './installation-access';
import type { ConciergeViewerContext } from './viewer-context';

/**
 * The personal-scope charter is installation authority: only the installation
 * owner may read its draft, sign it, stop it or set the draft aside. The owner
 * comes from the installation-owner gate (writes are audited there), never
 * from a client field. An anonymous loopback operator is not an accountable
 * human and is refused.
 */
export function personalCharterOwner(
  viewer: ConciergeViewerContext,
  req: NextRequest,
  mode: 'read' | 'write',
  operation: string
): { owner: PersonalCharterOwner; response?: never } | { owner?: never; response?: NextResponse } {
  if (mode === 'read') {
    const decision = resolveConciergeInstallationAccess(viewer, 'read', req);
    if (!decision.allowed || !decision.actorId.startsWith('user:')) return {};
    return {
      owner: { id: decision.actorId, display_name: resolveOperatorDisplayName(decision.actorId) },
    };
  }
  const gate = requireConciergeInstallationAccess(viewer, 'write', req, operation);
  if (gate.response) return { response: gate.response };
  if (!gate.grant.actorId.startsWith('user:')) return {};
  return {
    owner: { id: gate.grant.actorId, display_name: resolveOperatorDisplayName(gate.grant.actorId) },
  };
}
