import { NextResponse } from 'next/server';
import { withExecutionContext } from '@agent/core/authority';
import * as secureIo from '@agent/core/secure-io';
import { readSurfacesReadinessView } from '../../../../lib/surfaces-readiness-server';

export const dynamic = 'force-dynamic';

/**
 * MSG-04 — Slack / iMessage surfaces doctor for Settings › Connections.
 * Read-only; never starts or repairs a surface.
 */
export async function GET() {
  try {
    const view = await withExecutionContext('sovereign_concierge', () =>
      secureIo.withSensitivePathMediation(() => readSurfacesReadinessView())
    );
    return NextResponse.json({ ok: true, ...view }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        status: 'warn',
        next_steps: ['pnpm surfaces doctor --json'],
        rows: [],
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
