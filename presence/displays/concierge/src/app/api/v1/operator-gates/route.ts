import { NextResponse } from 'next/server';
import { listOpenOperatorGates } from '@agent/core/surface/operator-gate-store';

/**
 * Cross-surface human-actuation gates for the Concierge shell banner (P1-5).
 * Read-only; never navigates the operator.
 */
export async function GET() {
  try {
    const items = listOpenOperatorGates(40);
    return NextResponse.json({ ok: true, items });
  } catch {
    return NextResponse.json({ ok: false, items: [] }, { status: 200 });
  }
}
