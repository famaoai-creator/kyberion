import { NextRequest, NextResponse } from 'next/server';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExecResultAsync } from '@agent/core/secure-io';
import { requireConciergeMutationAccess } from '../../../../lib/api-guard';
import { readRequestObject } from '../../../../lib/request-input';
import { serverChildEnv } from '../../../../lib/server-child-env';
import { resolveConciergeViewer } from '../../../../lib/viewer-context';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const response = (value: unknown, status = 200) => NextResponse.json(value, { status, headers });

function parseProbePayload(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  const denied = requireConciergeMutationAccess(req);
  if (denied) return denied;
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;

  const parsed = await readRequestObject(req, 'request body', ['url', 'model', 'timeout_ms']);
  if (!parsed.ok) return response({ ok: false, error: parsed.error }, 400);

  const body = parsed.body;
  const args = [pathResolver.resolve('dist/scripts/onboarding.js'), 'llm', 'probe-local', '--json'];
  if (typeof body.url === 'string' && body.url.trim()) {
    args.push('--url', body.url.trim());
  }
  if (typeof body.model === 'string' && body.model.trim()) {
    args.push('--model', body.model.trim());
  }
  if (
    typeof body.timeout_ms === 'number' &&
    Number.isInteger(body.timeout_ms) &&
    body.timeout_ms >= 1000 &&
    body.timeout_ms <= 180_000
  ) {
    args.push('--timeout-ms', String(body.timeout_ms));
  }

  try {
    const execResult = await safeExecResultAsync(process.execPath, args, {
      env: serverChildEnv(process.env as Record<string, string | undefined>),
      timeoutMs: 50_000,
    });
    const probe = parseProbePayload(execResult.stdout);
    if (!probe) {
      return response(
        {
          ok: false,
          error:
            execResult.stderr?.trim() ||
            'Failed to parse local Ollama probe output from onboarding runner.',
        },
        500
      );
    }
    return response({ ok: true, probe });
  } catch (error) {
    return response(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      500
    );
  }
}
