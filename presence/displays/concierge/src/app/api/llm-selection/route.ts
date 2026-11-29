import { NextRequest, NextResponse } from 'next/server';
import { withExecutionContextAsync } from '@agent/core/authority';
import {
  getLlmSelectionSnapshot,
  saveLlmSelectionPreferences,
  saveReasoningEndpoint,
} from '@agent/core/llm-selection-preferences';
import { loadReasoningLevelPolicy } from '@agent/core/reasoning/reasoning-level-policy';
import { requireConciergeMutationAccess } from '../../../lib/api-guard';
import { readRequestObject } from '../../../lib/request-input';
import { resolveConciergeViewer } from '../../../lib/viewer-context';

const headers = { 'cache-control': 'no-store' };
const response = (value: unknown, status = 200) => NextResponse.json(value, { status, headers });
const failure = (error: unknown) =>
  response({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400);

function readTaskModelRouting() {
  try {
    const routing = loadReasoningLevelPolicy()?.task_model_routing;
    if (!routing) return null;
    return {
      default: routing.default,
      ...(routing.feedback ? { feedback: routing.feedback } : {}),
      phases: Object.fromEntries(
        Object.entries(routing.phases ?? {}).map(([phase, cfg]) => [phase, cfg.default])
      ),
    };
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;
  try {
    const snapshot = await withExecutionContextAsync('sovereign_concierge', () =>
      getLlmSelectionSnapshot()
    );
    return response({ ok: true, ...snapshot, task_model_routing: readTaskModelRouting() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500, headers }
    );
  }
}

export async function POST(req: NextRequest) {
  const denied = requireConciergeMutationAccess(req);
  if (denied) return denied;
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;
  try {
    const parsed = await readRequestObject(req, 'request body', [
      'provider',
      'model_id',
      'action',
      'url',
    ]);
    if (!parsed.ok) return response({ ok: false, error: parsed.error }, 400);
    const snapshot = await withExecutionContextAsync('sovereign_concierge', () =>
      parsed.body.action === 'save_endpoint'
        ? saveReasoningEndpoint(parsed.body)
        : saveLlmSelectionPreferences(parsed.body)
    );
    return response({ ok: true, ...snapshot });
  } catch (error) {
    return failure(error);
  }
}
