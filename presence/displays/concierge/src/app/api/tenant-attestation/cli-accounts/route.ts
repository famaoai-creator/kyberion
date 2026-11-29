import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { withExecutionContextAsync } from '@agent/core/authority';
import { isValidTenantSlug } from '@agent/core/entity-scope';
import {
  attestTenantProvider,
  type AttestationInvoker,
} from '@agent/core/organization/tenant-governance';
import { readTenantProfile } from '@agent/core/organization/tenant-registry';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExecResultAsync } from '@agent/core/secure-io';
import { requireConciergeMutationAccess } from '../../../../lib/api-guard';
import { readRequestObject } from '../../../../lib/request-input';
import { serverChildEnv } from '../../../../lib/server-child-env';
import { resolveConciergeViewer } from '../../../../lib/viewer-context';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const response = (value: unknown, status = 200) => NextResponse.json(value, { status, headers });

type AccountReading = {
  provider: string;
  status: 'available' | 'unavailable';
  account_type: string | null;
  plan: string | null;
  training_use: 'unknown';
  usage?: Record<string, number | Record<string, number>>;
  cli_failure?: string;
  account_failure?: string;
  next_action?: string;
};

type CliAccountView = AccountReading & {
  registration_status:
    'already_registered' | 'would_register' | 'plan_unavailable' | 'cli_unavailable';
  registered_training_use?: string;
  registered_plan?: string;
};

function tenantAllowed(viewer: { tenantSlugs: string[] | 'all' }, tenant: string): boolean {
  return viewer.tenantSlugs === 'all' || viewer.tenantSlugs.includes(tenant);
}

function attestationInvoker(viewer: { memberId?: string }): AttestationInvoker | null {
  if (!viewer.memberId) return null;
  const actor = `user:${viewer.memberId}`;
  return {
    actor,
    approvalRequester: {
      requestedBy: actor,
      actorId: actor,
    },
  };
}

function parseAccountReadings(stdout: string, singleProvider?: string): AccountReading[] | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const items = singleProvider
      ? parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? [parsed]
        : null
      : Array.isArray(parsed)
        ? parsed
        : null;
    if (!items) return null;
    const valid = items.filter(
      (item): item is AccountReading =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as AccountReading).provider === 'string' &&
        ((item as AccountReading).status === 'available' ||
          (item as AccountReading).status === 'unavailable')
    );
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

async function runCliAccountProbe(provider = 'all'): Promise<AccountReading[]> {
  const execResult = await safeExecResultAsync(
    process.execPath,
    [
      pathResolver.resolve('dist/scripts/onboarding.js'),
      'llm',
      'account',
      '--provider',
      provider,
      '--json',
    ],
    {
      env: serverChildEnv(process.env as Record<string, string | undefined>),
      timeoutMs: 25_000,
    }
  );
  const readings = parseAccountReadings(
    execResult.stdout,
    provider === 'all' ? undefined : provider
  );
  if (!readings) {
    throw new Error(execResult.stderr?.trim() || 'CLI account probe returned no valid readings.');
  }
  return readings;
}

function buildReviewToken(tenant: string, readings: readonly AccountReading[]): string {
  const sorted = [...readings].sort((a, b) => a.provider.localeCompare(b.provider));
  const ids = sorted.map((item) => item.provider);
  const observations = sorted.map((item) => [item.provider, item.status, item.plan ?? null]);
  const digest = createHash('sha256')
    .update(JSON.stringify(['attest-installed-v2', tenant, observations]))
    .digest('hex');
  return `${digest}.${ids.join(',')}`;
}

export async function GET(req: NextRequest) {
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;
  const tenant = req.nextUrl.searchParams.get('tenant')?.trim() || '';
  if (!tenant) return response({ ok: false, error: 'tenant is required' }, 400);
  if (!isValidTenantSlug(tenant)) {
    return response({ ok: false, error: 'invalid tenant slug' }, 400);
  }
  if (!tenantAllowed(resolved.context, tenant)) {
    return response({ ok: false, error: 'tenant is outside the viewer scope' }, 403);
  }

  try {
    const readings = await runCliAccountProbe('all');
    const attestations = await withExecutionContextAsync(
      'sovereign_concierge',
      async () => readTenantProfile(tenant)?.provider_attestations ?? {},
      undefined,
      tenant
    );
    const accounts: CliAccountView[] = readings.map((reading) => {
      const existing = attestations[reading.provider];
      if (existing) {
        return {
          ...reading,
          registration_status: 'already_registered',
          registered_training_use: existing.training_use,
          ...(existing.plan ? { registered_plan: existing.plan } : {}),
        };
      }
      if (reading.cli_failure) {
        return { ...reading, registration_status: 'cli_unavailable' };
      }
      if (reading.status !== 'available' || !reading.plan) {
        return { ...reading, registration_status: 'plan_unavailable' };
      }
      return { ...reading, registration_status: 'would_register' };
    });

    const candidates = readings.filter((reading) =>
      accounts.some(
        (view) =>
          view.provider === reading.provider && view.registration_status === 'would_register'
      )
    );
    const reviewToken = candidates.length > 0 ? buildReviewToken(tenant, candidates) : undefined;

    return response({
      ok: true,
      tenant,
      training_use: 'unknown',
      ...(reviewToken ? { review_token: reviewToken } : {}),
      accounts,
    });
  } catch (error) {
    return response(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      500
    );
  }
}

export async function POST(req: NextRequest) {
  const denied = requireConciergeMutationAccess(req);
  if (denied) return denied;
  const resolved = resolveConciergeViewer(req);
  if (resolved.response) return resolved.response;

  const parsed = await readRequestObject(req, 'request body', ['tenant', 'review_token', 'accept']);
  if (!parsed.ok) return response({ ok: false, error: parsed.error }, 400);
  const body = parsed.body;
  const tenant = typeof body.tenant === 'string' ? body.tenant.trim() : '';
  const reviewToken = typeof body.review_token === 'string' ? body.review_token.trim() : '';
  if (!tenant || !isValidTenantSlug(tenant)) {
    return response({ ok: false, error: 'valid tenant is required' }, 400);
  }
  if (!tenantAllowed(resolved.context, tenant)) {
    return response({ ok: false, error: 'tenant is outside the viewer scope' }, 403);
  }
  if (body.accept !== true) {
    return response(
      { ok: false, error: 'accept: true is required to register reviewed CLI plans' },
      400
    );
  }
  const tokenMatch = /^[a-f0-9]{64}\.([a-z0-9_-]+(?:,[a-z0-9_-]+)*)$/.exec(reviewToken);
  if (!tokenMatch) {
    return response({ ok: false, error: 'valid review_token is required' }, 400);
  }
  const invoker = attestationInvoker(resolved.context);
  if (!invoker) {
    return response(
      {
        ok: false,
        error:
          'attestation requires a member-bound viewer session (link an identity to your member)',
      },
      403
    );
  }

  const reviewedIds = tokenMatch[1].split(',');
  try {
    const probed =
      reviewedIds.length === 1
        ? await runCliAccountProbe(reviewedIds[0])
        : (await runCliAccountProbe('all')).filter((item) => reviewedIds.includes(item.provider));
    if (probed.length !== reviewedIds.length || buildReviewToken(tenant, probed) !== reviewToken) {
      return response(
        {
          ok: false,
          status: 'review_changed',
          error: 'Reviewed CLI plans changed since preview. Refresh the probe before applying.',
        },
        409
      );
    }

    const results = await withExecutionContextAsync(
      'sovereign_concierge',
      async () =>
        probed.map((reading) => {
          if (reading.status !== 'available' || !reading.plan) {
            return {
              provider: reading.provider,
              status: 'plan_unavailable',
              reason: 'Plan is unavailable during confirmation.',
            };
          }
          try {
            attestTenantProvider({
              slug: tenant,
              provider: reading.provider,
              plan: reading.plan,
              training_use: 'unknown',
              basis: 'local-cli-account-probe',
              ifAbsent: true,
              invoker,
            });
            return { provider: reading.provider, plan: reading.plan, status: 'registered' };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (msg.startsWith('[PROVIDER_ATTESTATION_EXISTS]')) {
              return {
                provider: reading.provider,
                observed_plan: reading.plan,
                status: 'already_registered',
              };
            }
            return {
              provider: reading.provider,
              plan: reading.plan,
              status: 'blocked',
              reason: msg,
            };
          }
        }),
      undefined,
      tenant
    );
    return response({ ok: true, tenant, results });
  } catch (error) {
    return response(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      500
    );
  }
}
