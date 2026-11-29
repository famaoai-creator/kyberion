import { NextRequest, NextResponse } from 'next/server';
import { withExecutionContext } from '@agent/core/authority';
import { isValidTenantSlug } from '@agent/core/entity-scope';
import { evaluateAutonomousLoopReadiness } from '@agent/core/governance/autonomous-loop-readiness';
import * as secureIo from '@agent/core/secure-io';
import { conciergeErrorResponse, resolveConciergeViewer } from '../../../../lib/viewer-context';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

function tenantAllowed(viewer: { tenantSlugs: string[] | 'all' }, tenant: string): boolean {
  return viewer.tenantSlugs === 'all' || viewer.tenantSlugs.includes(tenant);
}

/**
 * Concierge read-only projection of `evaluateAutonomousLoopReadiness` for
 * 設定 › はじめに. Validates optional `?tenant=<slug>` against the viewer's
 * server-resolved tenant scope.
 */
export function GET(req: NextRequest) {
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;

  const rawTenant = req.nextUrl.searchParams.get('tenant')?.trim();
  if (rawTenant) {
    if (!isValidTenantSlug(rawTenant)) {
      return NextResponse.json(
        { ok: false, error: 'invalid tenant slug' },
        { status: 400, headers }
      );
    }
    if (!tenantAllowed(resolved.context, rawTenant)) {
      return NextResponse.json(
        { ok: false, error: 'tenant is outside the viewer scope' },
        { status: 403, headers }
      );
    }
  }

  const scopedTenant =
    rawTenant ||
    (resolved.context.tenantSlugs !== 'all' && resolved.context.tenantSlugs.length === 1
      ? resolved.context.tenantSlugs[0]
      : undefined);

  try {
    const report = withExecutionContext(
      'sovereign_concierge',
      () =>
        secureIo.withSensitivePathMediation(() =>
          evaluateAutonomousLoopReadiness(scopedTenant ? { tenant_slug: scopedTenant } : undefined)
        ),
      undefined,
      scopedTenant
    );
    return NextResponse.json(
      {
        ok: true,
        autonomous_loop: {
          status: report.status,
          ready_for_unattended_loop: report.ready_for_unattended_loop,
          evaluated_at: report.evaluated_at,
          heartbeats: report.heartbeats,
          dots: report.dots,
          memory_loop: report.memory_loop,
          ...(report.factory ? { factory: report.factory } : {}),
          diagnostics: report.diagnostics,
          ...(report.next_check ? { next_check: report.next_check } : {}),
        },
      },
      { headers }
    );
  } catch (error) {
    return conciergeErrorResponse(error, 500);
  }
}
