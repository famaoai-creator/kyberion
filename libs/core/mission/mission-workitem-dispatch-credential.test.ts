import { installFactoryProjectDeliveryDispatchVerifier } from './mission-development-continuation.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReasoningSelectionError } from '../reasoning/reasoning-route-resolver.js';
import { classifyDispatchAttemptOutcome } from '../task/task-routing-judgment.js';
import { explicitWorkItemModel } from './mission-subagent-task.js';
import { reasoningSelectionWireModel } from '../reasoning/reasoning-fixed-binding.js';
import { runInExecutionScope } from '../foundation/execution-scope.js';
import {
  credentialBindingReadiness,
  withTaskCredentialBinding,
} from '../foundation/credential-binding.js';
import type { WorkItem } from '../workforce/work-coordination.js';
import * as deliveryBudget from '../project/project-delivery-budget-store.js';
import * as factory from '../governance/factory-delivery-envelope.js';
import * as resources from '../project/project-delivery-envelope.js';
import * as budgets from '../project/project-delivery-budget.js';
import * as missions from './mission-state.js';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import { assertFactoryMissionHasDispatchReservation, assertMissionProjectDeliveryDispatchCurrent } from './mission-project-delivery-dispatch.js';
import { missionDevelopmentWorkspaceRelativePath } from './mission-development-workspace-path.js';
import type { MissionState } from './mission-types.js';
import * as deliverySpend from '../finance/project-delivery-spend.js';
import {
  delegateSubagentTask,
  routeToAgentOrSubagent,
} from './mission-workitem-dispatch-review.js';
import {
  reportDelegationResultMetadata,
  markDelegationExecutionStarted,
} from '../workforce/delegation-execution-tracker.js';

const probes = vi.hoisted(() => ({
  build: vi.fn(),
  dispatch: vi.fn(),
  nativeInfo: vi.fn(),
  reset: vi.fn(),
  event: vi.fn(),
  insideClaim: false,
}));

vi.mock('../agent/agent-runtime-events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent/agent-runtime-events.js')>()),
  appendSupervisorEvent: probes.event,
}));

vi.mock('../workforce/task-execution-port.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workforce/task-execution-port.js')>()),
  buildTaskReasoningBackend: probes.build,
}));
vi.mock('../agent/agent-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent/agent-dispatch.js')>()),
  HarnessSubagentDispatcher: class {
    dispatch(...args: unknown[]) {
      return probes.dispatch(...args);
    }
  },
}));
vi.mock('../agent/coordinated-agent-execution-port.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent/coordinated-agent-execution-port.js')>()),
  delegateCoordinatedCliSubagentTask: async (
    _request: unknown,
    execute: () => Promise<unknown>
  ) => {
    expect(probes.build).not.toHaveBeenCalled();
    return runInExecutionScope({ tenantBound: true, tenantSlug: 'alpha' }, () =>
      withTaskCredentialBinding(
        { tenantSlug: 'alpha', secrets: { TEST_KEY: 'task-secret' } },
        async () => {
          probes.insideClaim = true;
          try {
            return await execute();
          } finally {
            probes.insideClaim = false;
          }
        }
      )
    );
  },
}));

afterEach(() => {
  probes.insideClaim = false;
  vi.resetAllMocks();
});

function input() {
  return {
    item: {
      item_id: 'WI-BINDING',
      version: 1,
      project_id: 'MSN-BINDING',
      metadata: {},
    } as WorkItem,
    prompt: 'perform bounded task',
    routingOptions: {
      mode: 'codex-cli',
      model: 'test-model',
      role: 'implementer',
      route_profile: 'test-route',
      effort: 'high',
    },
    adapters: {},
    notes: [] as string[],
    signal: new AbortController().signal,
    securityScope: { tier: 'confidential', tenant_slug: 'alpha' } as never,
    contextMode: 'project' as never,
  };
}

describe('post-claim CLI task backend construction', () => {
  it('blocks Factory admissions before the first reservation and leaves ordinary work eligible', () => {
    const dir = pathResolver.sharedTmp(`vitest-factory-marker-${randomUUID()}`);
    const evidence = path.join(dir, 'evidence');
    const marker = path.join(evidence, 'continuous-owner.json');
    const state = {
      mission_id: 'MSN-BINDING', tier: 'confidential', tenant_slug: 'alpha', organization_id: 'ORG-A',
      relationships: { project: { project_id: 'PRJ-A' } },
    } as MissionState;
    const reservation = vi.spyOn(deliveryBudget, 'readProjectDeliveryExecutionReservation')
      .mockReturnValue(undefined);
    try {
      safeMkdir(evidence, { recursive: true });
      safeWriteFile(marker, JSON.stringify({ development: {} }));
      expect(() => assertFactoryMissionHasDispatchReservation(state, dir)).not.toThrow();
      expect(reservation).not.toHaveBeenCalled();
      safeRmSync(marker, { force: true });
      expect(() => assertFactoryMissionHasDispatchReservation({
        ...state, requires_factory_project_delivery: true,
      }, dir)).toThrow('waiting for its approved Project delivery reservation');
      reservation.mockClear();
      safeWriteFile(marker, JSON.stringify({ development: { project_delivery: {} } }));
      expect(() => assertFactoryMissionHasDispatchReservation(state, dir))
        .toThrow('waiting for its approved Project delivery reservation');
      expect(reservation).toHaveBeenCalledExactlyOnceWith({
        tenant_slug: 'alpha', organization_id: 'ORG-A', project_id: 'PRJ-A',
      }, 'MSN-BINDING');
    } finally {
      reservation.mockRestore();
      safeRmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['revoked Grant', 'spend reached', 'wrong source path'])(
    'refuses deferred Project reviewer dispatch when %s',
    async (failure) => {
      installFactoryProjectDeliveryDispatchVerifier();
      const grant = {
        grant_id: 'GRT-TEST', principal_id: 'nhi:test', organization_id: 'ORG-A',
        project_id: 'PRJ-A', phase_id: 'PHASE-A',
      };
      const envelope = factory.createFactoryDeliveryEnvelope({
        mission_id: 'MSN-BINDING', tenant_slug: 'alpha', authority_kind: 'project_grant',
        project_grant: grant, development_branch: 'agent/factory-example', scope_in: ['libs/core/test.ts'],
        allowed_paths: ['libs/core/test.ts'], merge_mode: 'human_only',
      });
      const reservation = {
        execution_id: 'MSN-BINDING', ...grant, reserved_minor: 75, currency: 'USD',
        dispatch_envelope: envelope,
      };
      const spies = [
        vi.spyOn(deliveryBudget, 'readProjectDeliveryExecutionReservation').mockReturnValue(reservation),
        vi.spyOn(missions, 'loadMissionStateIncludingArchive').mockReturnValue({
          mission_id: 'MSN-BINDING', tier: 'confidential', tenant_slug: 'alpha',
          organization_id: 'ORG-A', relationships: {
            project: { project_id: 'PRJ-A' }, track: { track_id: 'PHASE-A' },
          },
        } as ReturnType<typeof missions.loadMissionStateIncludingArchive>),
        vi.spyOn(resources, 'assertProjectDeliveryResourcesCurrent').mockImplementation(() => {}),
        vi.spyOn(budgets, 'reserveProjectDeliveryBudget').mockReturnValue(reservation),
      ];
      const verifyGrant = vi.spyOn(factory, 'assertFactoryProjectGrantCurrent').mockImplementation(() => {
        if (failure === 'revoked Grant') throw new Error(failure);
      });
      const spend = vi.spyOn(deliverySpend, 'assertProjectDeliveryRecordedSpend')
        .mockImplementation(() => { throw new Error('Recorded Mission spend reached the reservation'); });
      const delegateTask = vi.fn();
      try {
        if (failure === 'wrong source path') {
          const state = missions.loadMissionStateIncludingArchive('MSN-BINDING') as MissionState;
          const workspace = missionDevelopmentWorkspaceRelativePath(state, 'task-1');
          const scope = {
            mission_id: 'MSN-BINDING', tenant_slug: 'alpha', organization_id: 'ORG-A',
            project_id: 'PRJ-A', write_tier: 'confidential' as const,
          };
          expect(() => assertMissionProjectDeliveryDispatchCurrent('MSN-BINDING', scope, {
            state, taskId: 'task-1', sourcePaths: [`${workspace}/libs/core/test.ts`],
          })).not.toThrow();
          for (const source of [
            'libs/core/test.ts',
            `${workspace}/libs/core/outside.ts`,
          ]) {
            expect(() => assertMissionProjectDeliveryDispatchCurrent('MSN-BINDING', scope, {
              state, taskId: 'task-1', sourcePaths: [source],
            })).toThrow('exceed the approved Deliverable scope');
          }
          expect(spend).not.toHaveBeenCalled();
          return;
        }
        await expect(routeToAgentOrSubagent({
          ...input(), mode: 'subagent', surfacePurpose: 'review', missionId: 'MSN-BINDING',
          taskModelHint: { tier: 'small', effort: 'low', model_id: 'planned', route_reason: '' },
          adapters: { delegateTask },
          securityScope: {
            mission_id: 'MSN-BINDING', tenant_slug: 'alpha', organization_id: 'ORG-A',
            project_id: 'PRJ-A', write_tier: 'confidential', read_tiers: ['confidential'],
            purpose: 'review',
          },
        })).rejects.toThrow(failure);
        expect(verifyGrant).toHaveBeenCalledWith(envelope);
        if (failure === 'spend reached') {
          expect(spend).toHaveBeenCalledWith({
            tenantSlug: 'alpha', organizationId: 'ORG-A', missionId: 'MSN-BINDING', reservedMinor: 75,
          });
        } else {
          expect(spend).not.toHaveBeenCalled();
        }
        expect(delegateTask).not.toHaveBeenCalled();
      } finally {
        for (const spy of [...spies, verifyGrant, spend]) spy.mockRestore();
      }
    }
  );
  it('marks a selection failure before construction separately from a failure in the provider call', async () => {
    const fault = new ReasoningSelectionError('unavailable', 'unavailable candidate');
    probes.build.mockImplementationOnce(() => {
      throw fault;
    });
    await expect(delegateSubagentTask(input())).rejects.toThrow('WORKITEM_MODEL_SELECTION_FAILED');
    probes.build.mockClear();
    probes.build.mockReturnValueOnce({ name: 'test-task-provider' });
    probes.dispatch.mockRejectedValueOnce(fault);
    await expect(delegateSubagentTask(input())).rejects.toThrow(
      /^\[REASONING_SELECTION_UNAVAILABLE\]/
    );
    expect(classifyDispatchAttemptOutcome([fault.message])).toBe('attempted');
  });
  it('constructs and discovers native capability only inside trusted credential dispatch', async () => {
    probes.build.mockImplementation(() => {
      expect(probes.insideClaim).toBe(true);
      expect(credentialBindingReadiness().status).toBe('bound');
      return {
        name: 'test-task-provider',
        getNativeSubagentAdopter: probes.nativeInfo,
        resetSession: probes.reset,
      };
    });
    probes.nativeInfo.mockImplementation(() => {
      expect(probes.insideClaim).toBe(true);
      return null;
    });
    probes.reset.mockImplementation(async () => {
      expect(probes.insideClaim).toBe(true);
      expect(credentialBindingReadiness().status).toBe('bound');
    });
    probes.dispatch.mockResolvedValue('completed task');
    const result = await delegateSubagentTask(input());
    expect(result.responseText).toBe('completed task');
    expect(result.modelId).toBeUndefined();
    expect(probes.build).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'codex-cli',
        model: 'test-model',
        role: 'implementer',
        profile: 'test-route',
      })
    );
    expect(probes.dispatch).toHaveBeenCalledTimes(1);
    expect(probes.reset).toHaveBeenCalledTimes(1);
  });

  it('cleans up a failed owned backend while preserving the primary execution failure', async () => {
    probes.build.mockReturnValue({ name: 'test-task-provider', resetSession: probes.reset });
    probes.dispatch.mockRejectedValue(new Error('primary task failure'));
    probes.reset.mockImplementation(async () => {
      expect(probes.insideClaim).toBe(true);
      expect(credentialBindingReadiness().status).toBe('bound');
      throw new Error('cleanup failure');
    });
    await expect(delegateSubagentTask(input())).rejects.toThrow('primary task failure');
    expect(probes.reset).toHaveBeenCalledTimes(1);
  });

  it('uses explicit adapters without constructing or inspecting a host backend', async () => {
    const delegateTask = vi.fn(async () => {
      expect(credentialBindingReadiness().status).toBe('bound');
      reportDelegationResultMetadata({ served_model: 'actual-model' });
      return 'adapter result';
    });
    const result = await delegateSubagentTask({ ...input(), adapters: { delegateTask } });
    expect(result.responseText).toBe('adapter result');
    expect(result.modelId).toBe('actual-model');
    expect(delegateTask).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ model: 'test-model', effort: 'high' })
    );
    expect(probes.build).not.toHaveBeenCalled();
    expect(probes.nativeInfo).not.toHaveBeenCalled();
    expect(probes.reset).not.toHaveBeenCalled();
    expect(probes.dispatch).not.toHaveBeenCalled();
  });

  it('keeps measurements from an empty response out of its retry receipt', async () => {
    const delegateTask = vi
      .fn()
      .mockImplementationOnce(async () => {
        reportDelegationResultMetadata({ served_model: 'abandoned-model' });
        return '';
      })
      .mockResolvedValueOnce('second model did not disclose its identity');
    const result = await delegateSubagentTask({
      ...input(),
      adapters: { delegateTask },
      teamRole: 'implementer',
      taskModelHint: {
        tier: 'small',
        effort: 'low',
        model_id: 'planned',
        route_reason: 'private reason',
      },
      securityScope: {
        mission_id: 'MSN-BINDING',
        write_tier: 'confidential',
        tenant_slug: 'alpha',
        read_tiers: ['confidential'],
        purpose: 'implementation',
      },
    });
    expect(result.modelId).toBeUndefined();
    expect(delegateTask).toHaveBeenCalledTimes(2);
    const events = probes.event.mock.calls.map(([event]) => event);
    expect(events).toMatchObject([
      {
        decision: 'task_model_routing_failed',
        model_id: 'abandoned-model',
        model_identity_source: 'provider_reported',
      },
      {
        decision: 'task_model_routing_completed',
        model_identity_source: 'unreported',
        scope: { tier: 'confidential', tenant_slug: 'alpha' },
      },
    ]);
    expect(events[0].routing_attempt_id).not.toBe(events[1].routing_attempt_id);
    expect(JSON.stringify(events)).not.toContain('private reason');
    expect(JSON.stringify(events)).not.toContain('second model did not disclose');
  });

  it('rejects an unregistered implementation pin before a valid router suggestion can replace it', async () => {
    const task = input();
    task.item.metadata = { model_id: 'opencode/glm-5.3-flash-free' };
    expect(explicitWorkItemModel(task.item)).toBe('opencode/glm-5.3-flash-free');
    expect(reasoningSelectionWireModel('opencode:glm-5.3-flash-free')).toBe(
      'opencode/glm-5.3-flash-free'
    );
    const delegateTask = vi.fn().mockResolvedValue('ok');
    task.item.metadata = { model_id: 'not-in-the-model-registry' };
    await expect(
      delegateSubagentTask({
        ...task,
        routingOptions: { model: 'openai:gpt-5.6-luna' },
        adapters: { delegateTask },
      })
    ).rejects.toThrow('WORKITEM_MODEL_INVALID');
    expect(delegateTask).not.toHaveBeenCalled();
    expect(probes.event).not.toHaveBeenCalled();
    const routeA2A = vi.fn();
    await expect(
      routeToAgentOrSubagent({
        ...task,
        mode: 'agent',
        assigneePeerId: 'fixed-peer',
        missionId: 'MSN-BINDING',
        taskModelHint: {
          tier: 'small',
          effort: 'low',
          model_id: 'openai:gpt-5.6-luna',
          route_reason: '',
        },
        adapters: { routeA2A },
      })
    ).rejects.toThrow('WORKITEM_MODEL_INVALID');
    expect(routeA2A).not.toHaveBeenCalled();
    task.item.metadata = { model_id: 'gpt-5.6-luna' };
    await delegateSubagentTask({
      ...task,
      routingOptions: { model: 'openai:gpt-6-sol' },
      adapters: { delegateTask },
    });
    expect(delegateTask).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ model: 'gpt-5.6-luna' })
    );
  });

  it('constructs independent reviewers with their own governed reasoning role', async () => {
    const task = input();
    task.item.metadata = { model_id: 'openai:gpt-5.6-luna' };
    probes.build.mockReturnValue({ name: 'review-backend' });
    probes.dispatch.mockResolvedValue('review complete');
    await delegateSubagentTask({
      ...task,
      purpose: 'review',
      taskModelHint: {
        tier: 'large',
        effort: 'high',
        model_id: 'openai:gpt-6-sol',
        route_reason: 'review policy',
      },
      routingOptions: { model: 'openai:gpt-6-sol' },
    });
    expect(probes.build).toHaveBeenCalledWith({
      role: 'background_review',
      advisoryModel: 'openai:gpt-6-sol',
    });
    expect(probes.dispatch.mock.calls[0][3]).not.toHaveProperty('model');
  });

  it('records a transport failure only after execution has started', async () => {
    const fail = async () => {
      throw new Error('connection failed');
    };
    const delegateTask = vi
      .fn()
      .mockImplementationOnce(fail)
      .mockImplementationOnce(() => {
        markDelegationExecutionStarted();
        return fail();
      });
    const task: Parameters<typeof delegateSubagentTask>[0] = {
      ...input(),
      adapters: { delegateTask },
      teamRole: 'implementer',
      taskModelHint: { tier: 'small', effort: 'low', model_id: 'planned', route_reason: '' },
      securityScope: {
        mission_id: 'MSN-BINDING',
        write_tier: 'public',
        read_tiers: ['public'],
        purpose: 'implementation',
      },
    };
    const run = () => delegateSubagentTask(task);
    await expect(run()).rejects.toThrow('connection failed');
    expect(probes.event).not.toHaveBeenCalled();
    await expect(run()).rejects.toThrow('connection failed');
    expect(probes.event).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        decision: 'task_model_routing_failed',
        model_identity_source: 'unreported',
        model_id: undefined,
      })
    );
  });
});
