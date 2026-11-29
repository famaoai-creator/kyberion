import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskModelHintAssisted } from '../mission/mission-workitem-dispatch-review.js';
import * as judgment from '../task/task-routing-judgment.js';
import {
  selectAgentForTeamRole,
  type SelectAgentForTeamRoleInput,
} from '../organization/team-role-assignment-selection.js';
import type { WorkItem } from '../workforce/work-coordination.js';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeRmSync } from '../secure-io.js';
import { recordModelRoleOutcomes, type ModelRoleOutcome } from './model-performance-index.js';
import { applyTaskModelFeedback } from './task-model-feedback.js';
import * as feedbackProjection from './task-model-feedback.js';
import { resolveTaskModelHint } from './reasoning-model-routing.js';

describe('adaptive task model selection', () => {
  const missionId = 'MSN-FEEDBACK-FIXTURE';
  const scope = { tier: 'public', mission_id: missionId } as const;
  const context = { scope, teamRole: 'implementer', phase: 'implement' } as const;
  const item = {
    item_id: 'WI-FEEDBACK',
    title: 'run a formatting check',
    description: '',
    metadata: { team_role: 'implementer', risk: 'low' },
  } as WorkItem;
  let testRoot: string;
  beforeEach(() => {
    testRoot = pathResolver.sharedTmp('model-feedback-' + randomUUID());
    safeMkdir(testRoot, { recursive: true });
    const root = pathResolver.rootResolve;
    vi.spyOn(pathResolver, 'rootResolve').mockImplementation((file) =>
      file.startsWith('active/shared/runtime/model-performance')
        ? path.join(testRoot, file)
        : root(file)
    );
    vi.stubEnv('KYBERION_TASK_ROUTING_JUDGMENT', 'off');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    safeRmSync(testRoot, { recursive: true, force: true });
  });
  const dispatch = (task = item) =>
    getTaskModelHintAssisted(task, 'implement', { missionId, tier: scope.tier });
  function observations(model: string, status: string, count: number): ModelRoleOutcome[] {
    return Array.from({ length: count }, (_, i) => ({
      mission_id: missionId,
      task_id: 'WI-EVIDENCE-' + i,
      team_role: 'implementer',
      model_id: model,
      model_id_source: 'provider_reported' as const,
      final_status: status,
      recorded_at: '2026-11-29T00:00:00Z',
    }));
  }

  it('uses confirmed outcomes for the next dispatch and revises the choice after contrary evidence', async () => {
    const first = await dispatch();
    const candidate = 'openai:gpt-6-luna';
    expect(first.hint.model_id).toBe('openai:gpt-5.6-luna');
    recordModelRoleOutcomes(observations('gpt-6-luna', 'done', 4), scope);
    expect((await dispatch()).hint).toEqual(first.hint);
    recordModelRoleOutcomes(observations('gpt-6-luna', 'done', 5), scope);
    const learned = (await dispatch()).hint;
    expect(learned).toMatchObject({
      model_id: candidate,
      tier: 'small',
      execution_tier: 'fast',
      effort: 'low',
    });
    expect(learned.route_reason).toContain('5 observations');
    expect(
      (await dispatch({ ...item, metadata: { ...item.metadata, model_id: first.hint.model_id } }))
        .hint.model_id
    ).toBe(first.hint.model_id);
    expect(applyTaskModelFeedback(first.hint, { ...context, teamRole: 'reviewer' })).toEqual(
      first.hint
    );
    expect(
      applyTaskModelFeedback(first.hint, {
        ...context,
        scope: { ...scope, tenant_slug: 'another-tenant' },
      })
    ).toEqual(first.hint);
    expect(applyTaskModelFeedback(first.hint, { ...context, availableModels: new Set() })).toEqual(
      first.hint
    );
    recordModelRoleOutcomes(observations('gpt-6-luna', 'blocked', 5), scope);
    expect((await dispatch()).hint.model_id).toBe(first.hint.model_id);
  });

  it('samples stable low-risk first attempts only after the incumbent has real outcomes', () => {
    const base = resolveTaskModelHint({ phase_kind: 'implement', risk: 'low' });
    expect(applyTaskModelFeedback(base, { ...context, trialKey: 'unseen' })).toEqual(base);
    recordModelRoleOutcomes(observations(base.model_id, 'done', 5), scope);
    const keys = Array.from({ length: 64 }, (_, i) => 'trial-' + i);
    const trials = keys.filter(
      (key) =>
        applyTaskModelFeedback(base, { ...context, trialKey: key }).model_id !== base.model_id
    );
    expect(trials.length).toBeGreaterThan(0);
    expect(trials.length).toBeLessThan(keys.length);
    expect(
      applyTaskModelFeedback(base, { ...context, trialKey: trials[0] }).route_reason
    ).toContain('low-risk trial');
    expect(applyTaskModelFeedback(base, context)).toEqual(base);
  });

  it('uses reported outcomes in the staffed execution target and honors operator and capability constraints', () => {
    const incumbent = 'gpt-5.6-luna';
    const peer = 'gpt-6-luna';
    const provider = {
      provider: 'codex',
      installed: true,
      healthy: true,
      version: null,
      protocol: 'exec' as const,
      models: [incumbent, peer],
      modelCapabilities: { [incumbent]: ['code'], [peer]: ['code'] },
    };
    const input: SelectAgentForTeamRoleInput = {
      missionId,
      tier: 'public',
      tenantSlug: null,
      teamRole: 'implementer',
      teamRoleRecord: {
        description: 'Implement',
        required_capabilities: ['code'],
        compatible_authority_roles: ['engineer'],
        required_scope_classes: ['code'],
        ownership_scope: 'code',
        allowed_delegate_team_roles: [],
        escalation_parent_team_role: null,
        autonomy_level: 'high',
      },
      authorityRoles: {
        engineer: {
          description: 'Implement',
          write_scopes: [],
          scope_classes: ['code'],
          allowed_actuators: [],
          tier_access: ['public'],
        },
      },
      agents: {
        worker: {
          authority_roles: ['engineer'],
          team_roles: ['implementer'],
          capabilities: ['code'],
          selection_hints: { preferred_provider: 'codex', preferred_modelId: incumbent },
        },
      },
      discoveredProviders: [provider],
    };
    expect(selectAgentForTeamRole(input).modelId).toBe(incumbent);
    recordModelRoleOutcomes(observations(peer, 'done', 5), scope);
    const read = vi.spyOn(feedbackProjection, 'readTaskModelFeedback');
    vi.stubEnv('KYBERION_SCOPE_ENV_PATH', path.join(testRoot, 'scope.env'));
    vi.stubEnv('KYBERION_TIER', 'public');
    vi.stubEnv('KYBERION_TENANT', '');
    vi.stubEnv('MISSION_ID', '');
    expect(selectAgentForTeamRole(input).modelId).toBe(incumbent);
    expect(selectAgentForTeamRole({ ...input, tenantSlug: 'another-tenant' }).modelId).toBe(
      incumbent
    );
    expect(read).not.toHaveBeenCalled();
    vi.stubEnv('MISSION_ID', missionId);
    vi.stubEnv('KYBERION_TIER', 'public');
    expect(selectAgentForTeamRole(input)).toMatchObject({
      agent_id: 'worker',
      provider: 'codex',
      modelId: peer,
    });
    expect(
      selectAgentForTeamRole({
        ...input,
        discoveredProviders: [
          {
            ...provider,
            modelCapabilities: { ...provider.modelCapabilities, [peer]: ['read'] },
          },
        ],
      }).modelId
    ).toBe(incumbent);
    const personal = { tier: 'personal', mission_id: missionId } as const;
    recordModelRoleOutcomes(observations(peer, 'done', 5), personal);
    vi.stubEnv('KYBERION_TIER', 'personal');
    expect(selectAgentForTeamRole({ ...input, tier: 'personal' }).modelId).toBe(peer);
    expect(
      selectAgentForTeamRole({ ...input, tier: 'personal', missionId: 'MSN-OTHER' }).modelId
    ).toBe(incumbent);
    vi.stubEnv('MISSION_ID', missionId);
    vi.stubEnv('KYBERION_TIER', 'public');
    for (const mode of ['preferred', 'fixed'] as const) {
      expect(
        selectAgentForTeamRole({
          ...input,
          requestedSelection: { mode, provider: 'codex', model_id: incumbent },
        }).modelId
      ).toBe(incumbent);
    }
  });

  it('protects risk and retry floors and never explores a dispatched WorkItem again', async () => {
    vi.stubEnv('KYBERION_TASK_ROUTING_JUDGMENT', 'on');
    const route = vi.spyOn(judgment, 'routeTaskWithJudgment');
    const high = await dispatch({ ...item, metadata: { ...item.metadata, risk: ' HIGH ' } });
    expect(high.hint.tier).toBe('large');
    expect(route).not.toHaveBeenCalled();
    const review = await getTaskModelHintAssisted(
      {
        ...item,
        metadata: { ...item.metadata, model_id: 'gpt-5.6-luna' },
      },
      'review',
      { missionId, tier: scope.tier }
    );
    expect(review.hint.tier).toBe('large');
    vi.stubEnv('KYBERION_TASK_ROUTING_JUDGMENT', 'off');
    const retry = await dispatch({
      ...item,
      metadata: { ...item.metadata, model_id: 'unknown', routing_minimum_tier: 'large' },
    });
    expect(retry.hint.tier).toBe('large');
    const base = (await dispatch()).hint;
    recordModelRoleOutcomes(observations(base.model_id, 'done', 5), scope);
    const ids = Array.from({ length: 64 }, (_, i) => 'WI-TEST-' + i);
    const id = ids.find(
      (key) =>
        applyTaskModelFeedback(base, {
          ...context,
          trialKey: JSON.stringify([missionId, key, context.teamRole]),
        }).model_id !== base.model_id
    )!;
    expect((await dispatch({ ...item, item_id: id })).hint.model_id).not.toBe(base.model_id);
    const interrupted = await dispatch({
      ...item,
      item_id: id,
      attempts: [
        {
          attempt_id: 'prior',
          run_id: 'prior-run',
          status: 'failed',
          started_at: '2026-11-29T00:00:00Z',
        },
      ],
    });
    expect(interrupted.hint.model_id).toBe(base.model_id);
    for (const metadata of [
      { last_dispatch_attempt_id: 'attempt' },
      { last_dispatch_at: '2026-11-29T00:00:00Z' },
    ]) {
      expect(
        (await dispatch({ ...item, item_id: id, metadata: { ...item.metadata, ...metadata } })).hint
          .model_id
      ).toBe(base.model_id);
    }
  });
});
