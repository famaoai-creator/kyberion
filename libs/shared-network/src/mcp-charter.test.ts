import { describe, expect, it, vi } from 'vitest';

const admissions = vi.hoisted(() => ({ live: true, asked: [] as unknown[][] }));
vi.mock('@agent/core/organization/nhi-session-admission', () => ({
  NHI_SESSION_ENV: 'KYBERION_NHI_SESSION',
  findLiveSessionAdmission: vi.fn((...args: unknown[]) => {
    admissions.asked.push(args);
    return admissions.live ? { instance_id: 'nhi-session:1' } : undefined;
  }),
}));
vi.mock('@agent/core/authority', () => ({
  withExecutionContext: (_role: string, run: () => unknown) => run(),
}));
vi.mock('@agent/core/governance/delegated-decision-charter', () => ({
  decideUnderCharter: vi.fn(() => null),
}));

const { attestedMcpNhi, decideMcpUnderCharter, mcpCharterDecisionType } =
  await import('./mcp-charter.js');

const NHI = 'kyberion://agent/tenant-a/_/remote-agent';
const context = {
  principal: 'remote',
  caller_role: 'agent' as const,
  nhi_id: NHI,
  scope: { scope_kind: 'tenant', tier: 'confidential', tenant_slug: 'tenant-a' } as never,
};
const env = { KYBERION_NHI_SESSION: 'kns1.token' } as NodeJS.ProcessEnv;

describe('MCP charter path', () => {
  it('delegates mission creation and lifecycle, never service or actuator effects', () => {
    expect(mcpCharterDecisionType('mission.create:tenant-a')).toBe('mcp_mission_create');
    for (const op of ['record_evidence', 'review_task', 'verify', 'distill'])
      expect(mcpCharterDecisionType(`mission.${op}:MSN-1:T1`)).toBe('mcp_mission_progress');
    // Finishing closes the mission: a charter names it separately.
    expect(mcpCharterDecisionType('mission.finish:MSN-1:')).toBe('mcp_mission_finish');
    for (const effect of ['service.actuate:svc:post', 'actuator.invoke:browser:goto'])
      expect(mcpCharterDecisionType(effect)).toBeUndefined();
  });

  it('attests the server NHI only through a live session admission for the bound tenant', () => {
    admissions.live = true;
    admissions.asked = [];
    expect(attestedMcpNhi(context, env)).toBe(NHI);
    expect(admissions.asked[0]?.slice(0, 3)).toEqual([NHI, 'kns1.token', 'tenant-a']);
    admissions.live = false;
    expect(attestedMcpNhi(context, env)).toBeUndefined();
    admissions.live = true;
    // No session token, no NHI or no bound tenant: the env claim alone proves nothing.
    expect(attestedMcpNhi(context, {} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(attestedMcpNhi({ ...context, nhi_id: undefined }, env)).toBeUndefined();
    expect(
      attestedMcpNhi({ ...context, scope: { scope_kind: 'system', tier: 'public' } as never }, env)
    ).toBeUndefined();
  });

  it('asks the charter with the effect and payload hash only for an attested NHI', () => {
    const decide = vi.fn(() => ({
      charterId: 'chr-1',
      decisionType: 'mcp_mission_create',
      responsible: 'user:owner',
      message: 'ok',
    }));
    const params = {
      context,
      effectBinding: 'mission.create:tenant-a',
      payloadHash: 'abc',
      payload: { operation: 'mission.create', title: 't' },
    };
    expect(decideMcpUnderCharter(params, { attest: () => NHI, decide })).toEqual({
      charterId: 'chr-1',
      responsible: 'user:owner',
      nhiId: NHI,
    });
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionType: 'mcp_mission_create',
        scope: { kind: 'organization', tenant_slug: 'tenant-a' },
        operationId: 'mcp:mission.create:tenant-a:abc',
        agentId: 'remote-agent',
        payload: expect.objectContaining({ nhi_id: NHI }),
      })
    );
    decide.mockClear();
    expect(decideMcpUnderCharter(params, { attest: () => undefined, decide })).toBeNull();
    expect(
      decideMcpUnderCharter(
        { ...params, effectBinding: 'service.actuate:svc:post' },
        { attest: () => NHI, decide }
      )
    ).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
});
