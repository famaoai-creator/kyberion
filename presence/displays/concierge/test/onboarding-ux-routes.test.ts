import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveViewer: vi.fn(),
  requireMutation: vi.fn(),
  evaluateReadiness: vi.fn(),
  safeExecResultAsync: vi.fn(),
  readTenantProfile: vi.fn(),
  attestTenantProvider: vi.fn(),
  previewAttestation: vi.fn(),
  getAutonomyTierPolicy: vi.fn(),
  activeAutonomyProfile: vi.fn(),
  notifyVetoWindowMinutes: vi.fn(),
  isHardGateIntent: vi.fn(),
  resolveIntentTier: vi.fn(),
  loadApprovalPolicy: vi.fn(),
  listApprovalRequests: vi.fn(),
  listMemberIds: vi.fn(),
}));

vi.mock('../src/lib/viewer-context', () => ({
  resolveConciergeViewer: mocks.resolveViewer,
  conciergeErrorResponse: (err: unknown, status = 500) =>
    new Response(JSON.stringify({ ok: false, error: String(err) }), { status }),
}));
vi.mock('../src/lib/api-guard', () => ({
  requireConciergeMutationAccess: mocks.requireMutation,
}));
vi.mock('@agent/core/authority', async (original) => ({
  ...(await original<typeof import('@agent/core/authority')>()),
  withExecutionContext: (_role: string, fn: () => unknown) => fn(),
  withExecutionContextAsync: async (_role: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@agent/core/secure-io', () => ({
  withSensitivePathMediation: (fn: () => unknown) => fn(),
  safeExecResultAsync: mocks.safeExecResultAsync,
}));
vi.mock('@agent/core/governance/autonomous-loop-readiness', () => ({
  evaluateAutonomousLoopReadiness: mocks.evaluateReadiness,
}));
vi.mock('@agent/core/organization/tenant-registry', () => ({
  readTenantProfile: mocks.readTenantProfile,
}));
vi.mock('@agent/core/organization/tenant-governance', () => ({
  PROVIDER_ATTESTATION_APPROVAL_CHANNEL: 'concierge',
  attestTenantProvider: mocks.attestTenantProvider,
  previewTenantProviderAttestation: mocks.previewAttestation,
  requestTenantProviderAttestationApproval: vi.fn(),
}));
vi.mock('@agent/core/provider/provider-egress-gate', () => ({
  describeProviderTierAvailability: () => ({
    tenant_source: 'argument',
    policy_status: 'ok',
    tiers: [],
  }),
  loadProviderEgressPolicy: () => ({ status: 'ok', policy: { providers: { claude: {} } } }),
}));
vi.mock('@agent/core/governance/approval-policy', () => ({
  loadApprovalPolicy: mocks.loadApprovalPolicy,
  getAutonomyTierPolicy: mocks.getAutonomyTierPolicy,
  activeAutonomyProfile: mocks.activeAutonomyProfile,
  notifyVetoWindowMinutes: mocks.notifyVetoWindowMinutes,
  isHardGateIntent: mocks.isHardGateIntent,
  resolveIntentTier: mocks.resolveIntentTier,
}));
vi.mock('@agent/core/governance/approval-store', () => ({
  listApprovalRequests: mocks.listApprovalRequests,
}));
vi.mock('@agent/core/governance/approval-presentation', () => ({
  computeApprovalPresentedDigest: () => 'digest-1',
}));
vi.mock('@agent/core/organization/member-registry', () => ({
  listMemberIds: mocks.listMemberIds,
  readMemberProfile: vi.fn(),
}));
vi.mock('@agent/core/organization/member-identity-link', () => ({
  linkMemberExternalIdentity: vi.fn(),
}));
vi.mock('@agent/core/llm-selection-preferences', () => ({
  getLlmSelectionSnapshot: () => ({ preferences: null, candidates: [] }),
  saveLlmSelectionPreferences: vi.fn(),
  saveReasoningEndpoint: vi.fn(),
}));
vi.mock('@agent/core/reasoning/reasoning-level-policy', () => ({
  loadReasoningLevelPolicy: () => ({
    task_model_routing: {
      default: { tier: 'standard', effort: 'medium', model_id: 'openai:gpt-5.6-terra' },
      feedback: { minimum_gain: 0.1, low_risk_trial_interval: 8 },
      phases: {
        plan: { default: { tier: 'large', effort: 'high', model_id: 'openai:gpt-5.6-sol' } },
      },
    },
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe('Concierge onboarding API routes', () => {
  it('/api/setup/readiness enforces tenant scope and returns autonomous_loop', async () => {
    mocks.resolveViewer.mockReturnValue({
      context: {
        tenantSlugs: ['acme'],
        role: 'owner',
        source: 'token',
        tierAccess: ['confidential', 'public'],
      },
    });
    const { GET } = await import('../src/app/api/setup/readiness/route');

    const deniedRes = GET(
      new NextRequest('http://localhost:3050/api/setup/readiness?tenant=other')
    );
    expect(deniedRes.status).toBe(403);

    mocks.evaluateReadiness.mockReturnValue({
      status: 'ready',
      ready_for_unattended_loop: true,
      evaluated_at: '2026-11-29T06:00:00Z',
      heartbeats: { total: 1, healthy: 1, unhealthy_ids: [] },
      dots: {
        active_charters: 1,
        charter_load_errors: 0,
        recent_delivered: 1,
        recent_failed: 0,
        recent_rejected: 0,
      },
      memory_loop: { loop_status: 'healthy', window_days: 7 },
      findings: [],
      diagnostics: [],
    });
    const okRes = GET(new NextRequest('http://localhost:3050/api/setup/readiness?tenant=acme'));
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.ok).toBe(true);
    expect(json.autonomous_loop.status).toBe('ready');
    expect(mocks.evaluateReadiness).toHaveBeenCalledWith({ tenant_slug: 'acme' });
  });

  it('/api/governance-overview exposes autonomy_profile and per-rule effective_tier', async () => {
    mocks.resolveViewer.mockReturnValue({
      context: {
        tenantSlugs: 'all',
        role: 'localadmin',
        source: 'loopback',
        tierAccess: ['confidential', 'public'],
      },
    });
    mocks.listApprovalRequests.mockReturnValue([]);
    mocks.listMemberIds.mockReturnValue([]);
    mocks.loadApprovalPolicy.mockReturnValue({
      rules: [
        {
          id: 'secret-grant-access',
          intent_ids: ['secret.grant'],
          requires_approval: true,
          min_assurance: 'A3',
        },
        {
          id: 'vcs-publish',
          intent_ids: ['vcs.publish'],
          requires_approval: true,
          min_assurance: 'A1',
        },
      ],
    });
    mocks.getAutonomyTierPolicy.mockReturnValue({
      version: '1',
      default_profile: 'hotl_default',
      hard_gate: {
        intent_rules: ['secret-grant-access'],
        fallback_rules: [],
        action_classes: ['secret_mutation'],
      },
      profiles: {
        hotl_default: {
          description: 'HOTL',
          notify_veto_window_minutes: 120,
          approval_policy: { rule_tiers: { 'vcs-publish': 'notify' } },
        },
      },
    });
    mocks.activeAutonomyProfile.mockReturnValue({
      id: 'hotl_default',
      profile: {
        description: 'HOTL',
        notify_veto_window_minutes: 120,
        approval_policy: { rule_tiers: { 'vcs-publish': 'notify' } },
      },
    });
    mocks.notifyVetoWindowMinutes.mockReturnValue(120);
    mocks.isHardGateIntent.mockImplementation((id: string) => id === 'secret-grant-access');
    mocks.resolveIntentTier.mockImplementation((id: string) =>
      id === 'vcs-publish' ? { tier: 'notify', profileId: 'hotl_default' } : undefined
    );

    const { GET } = await import('../src/app/api/governance-overview/route');
    const res = await GET(new NextRequest('http://localhost:3050/api/governance-overview'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.autonomy_profile.active_id).toBe('hotl_default');
    expect(body.autonomy_profile.notify_veto_window_minutes).toBe(120);
    expect(body.approval_rules).toEqual([
      expect.objectContaining({
        id: 'secret-grant-access',
        effective_tier: 'approve',
        hard_gate: true,
      }),
      expect.objectContaining({ id: 'vcs-publish', effective_tier: 'notify', hard_gate: false }),
    ]);
  });

  it('/api/tenant-attestation supports preview action', async () => {
    mocks.requireMutation.mockReturnValue(null);
    mocks.resolveViewer.mockReturnValue({
      context: {
        tenantSlugs: ['acme'],
        memberId: 'owner-1',
        role: 'owner',
        source: 'token',
        tierAccess: ['confidential', 'public'],
      },
    });
    mocks.previewAttestation.mockReturnValue({
      status: 'delegated',
      delegation: { charter_id: 'CHT-1', scope_kind: 'organization' },
    });
    const { POST } = await import('../src/app/api/tenant-attestation/route');
    const res = await POST(
      new NextRequest('http://localhost:3050/api/tenant-attestation', {
        method: 'POST',
        body: JSON.stringify({
          action: 'preview',
          tenant: 'acme',
          provider: 'claude',
          training_use: 'none',
          plan: 'Max',
          basis: 'https://example.com',
          attested_by: 'owner-1',
        }),
        headers: { 'content-type': 'application/json' },
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.decision.status).toBe('delegated');
  });

  it('/api/tenant-attestation/cli-accounts computes review_token and validates changes on POST', async () => {
    mocks.requireMutation.mockReturnValue(null);
    mocks.resolveViewer.mockReturnValue({
      context: {
        tenantSlugs: ['acme'],
        memberId: 'owner-1',
        role: 'owner',
        source: 'token',
        tierAccess: ['confidential', 'public'],
      },
    });
    mocks.readTenantProfile.mockReturnValue({ tenant_slug: 'acme', provider_attestations: {} });
    const readings = [
      {
        provider: 'claude',
        status: 'available',
        account_type: 'oauth',
        plan: 'max',
        training_use: 'unknown',
      },
      {
        provider: 'codex',
        status: 'unavailable',
        account_type: null,
        plan: null,
        training_use: 'unknown',
      },
    ];
    mocks.safeExecResultAsync.mockResolvedValue({
      status: 0,
      stdout: JSON.stringify(readings),
      stderr: '',
    });

    const { GET, POST } = await import('../src/app/api/tenant-attestation/cli-accounts/route');
    const getRes = await GET(
      new NextRequest('http://localhost:3050/api/tenant-attestation/cli-accounts?tenant=acme')
    );
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    const expectedDigest = createHash('sha256')
      .update(JSON.stringify(['attest-installed-v2', 'acme', [['claude', 'available', 'max']]]))
      .digest('hex');
    expect(getBody.review_token).toBe(`${expectedDigest}.claude`);

    mocks.safeExecResultAsync.mockResolvedValue({
      status: 0,
      stdout: JSON.stringify({
        provider: 'claude',
        status: 'available',
        account_type: 'oauth',
        plan: 'max',
        training_use: 'unknown',
      }),
      stderr: '',
    });
    const postRes = await POST(
      new NextRequest('http://localhost:3050/api/tenant-attestation/cli-accounts', {
        method: 'POST',
        body: JSON.stringify({
          tenant: 'acme',
          review_token: getBody.review_token,
          accept: true,
        }),
        headers: { 'content-type': 'application/json' },
      })
    );
    expect(postRes.status).toBe(200);
    const postBody = await postRes.json();
    expect(postBody.results).toEqual([{ provider: 'claude', plan: 'max', status: 'registered' }]);
    expect(mocks.attestTenantProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'acme',
        provider: 'claude',
        plan: 'max',
        training_use: 'unknown',
        basis: 'local-cli-account-probe',
        ifAbsent: true,
      })
    );
  });

  it('/api/llm-selection/probe-local runs onboarding llm probe-local with serverChildEnv', async () => {
    mocks.requireMutation.mockReturnValue(null);
    mocks.resolveViewer.mockReturnValue({
      context: {
        tenantSlugs: 'all',
        role: 'localadmin',
        source: 'loopback',
        tierAccess: ['confidential', 'public'],
      },
    });
    mocks.safeExecResultAsync.mockResolvedValue({
      status: 0,
      stdout: JSON.stringify({
        status: 'passed',
        provider: 'ollama',
        training_use: 'local_only',
        model: 'qwen3:8b',
        next_step: 'The loopback endpoint returned 42.',
      }),
      stderr: '',
    });
    const { POST } = await import('../src/app/api/llm-selection/probe-local/route');
    const res = await POST(
      new NextRequest('http://localhost:3050/api/llm-selection/probe-local', {
        method: 'POST',
        body: JSON.stringify({ model: 'qwen3:8b' }),
        headers: { 'content-type': 'application/json' },
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.probe.status).toBe('passed');
    expect(mocks.safeExecResultAsync).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['llm', 'probe-local', '--json', '--model', 'qwen3:8b']),
      expect.objectContaining({
        env: expect.objectContaining({ SYSTEM_ROLE: 'concierge' }),
      })
    );
  });

  it('/api/llm-selection exposes task_model_routing from reasoning-level-policy', async () => {
    mocks.resolveViewer.mockReturnValue({
      context: {
        tenantSlugs: 'all',
        role: 'localadmin',
        source: 'loopback',
        tierAccess: ['confidential', 'public'],
      },
    });
    const { GET } = await import('../src/app/api/llm-selection/route');
    const res = await GET(new NextRequest('http://localhost:3050/api/llm-selection'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.task_model_routing.phases.plan.model_id).toBe('openai:gpt-5.6-sol');
    expect(body.task_model_routing.feedback).toEqual({
      minimum_gain: 0.1,
      low_risk_trial_interval: 8,
    });
  });
});
