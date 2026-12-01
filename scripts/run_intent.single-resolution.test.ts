import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * R2 of the intent resolver unification plan (concept model v2, D7): one
 * request resolves its utterance once. The gateway resolves at the entry and
 * hands the packet and RoutingDecision downstream; the execution path must act
 * on them instead of re-resolving.
 */

const counters = vi.hoisted(() => ({ resolutions: [] as string[] }));
const executeRegisteredSuperPipeline = vi.hoisted(() =>
  vi.fn(async (steps: unknown[]) => ({ status: 'succeeded', steps }))
);

vi.mock('@agent/core/intent/intent-resolution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/intent/intent-resolution')>();
  return {
    ...actual,
    resolveIntentResolutionPacket: (
      ...args: Parameters<typeof actual.resolveIntentResolutionPacket>
    ) => {
      counters.resolutions.push(args[0]);
      return actual.resolveIntentResolutionPacket(...args);
    },
    gatherImprovementHints: async () => [],
  };
});
vi.mock('@agent/core/reasoning/reasoning-bootstrap', () => ({
  installReasoningBackends: vi.fn(),
}));
vi.mock('@agent/core/super-nerve-execution-port', () => ({ executeRegisteredSuperPipeline }));
vi.mock('../libs/actuators/orchestrator-actuator/src/super-nerve/index.js', () => ({}));

const { main } = await import('./run_intent.js');
const { resolveAndExecuteIntent } =
  await import('../libs/actuators/orchestrator-actuator/src/super-nerve/resolver.js');
const { resolveRoutingDecision } = await import('@agent/core/intent');
const { createWorkItem } = await import('@agent/core/workforce/work-coordination');
const { loadTaskSession } = await import('@agent/core/task/task-session');
const { main: runWork } = await import('./work/work_coordination.js');

describe('one resolution per request (R2)', () => {
  beforeEach(() => {
    counters.resolutions.length = 0;
    executeRegisteredSuperPipeline.mockClear();
  });

  it('starts a Task Session under an existing Issue while keeping normal intent resolution', async () => {
    const item = createWorkItem({ title: 'Report follow-up', description: 'Prepare the report' });
    const result = await main(['generate-report', '--work-item-id', item.item_id]);
    expect(result).toMatchObject({ status: 'collecting_requirements', work_item_id: item.item_id });
    expect(loadTaskSession(String(result.session_id))?.work_item_id).toBe(item.item_id);
    expect(executeRegisteredSuperPipeline).not.toHaveBeenCalled();
  });

  it('adds tracking to a standalone session through the work command', async () => {
    const result = await main(['generate-report']);
    const sessionId = String(result.session_id);
    expect(loadTaskSession(sessionId)?.work_item_id).toBeUndefined();
    const capture = vi.fn();
    await runWork(['track-session', '--session-id', sessionId, '--json'], capture);
    const output = JSON.parse(String(capture.mock.calls[0]?.[0]));
    expect(output).toMatchObject({ session_id: sessionId, work_item_id: expect.any(String) });
    expect(loadTaskSession(sessionId)?.work_item_id).toBe(output.work_item_id);
    expect(output).toMatchObject({
      session_status: 'collecting_requirements',
      issue_command: expect.any(Array),
    });
    capture.mockClear();
    await runWork(['session-summary', '--item-id', output.work_item_id, '--json'], capture);
    expect(JSON.parse(String(capture.mock.calls[0]?.[0]))).toMatchObject({
      status: 'ready',
      task_sessions: [
        { session_id: sessionId, session_status: 'collecting_requirements', surface: 'terminal' },
      ],
    });
  });

  it('rejects an Issue reference on a pipeline route before executing it', async () => {
    await expect(
      main(['reconcile-capability-lifecycle', '--work-item-id', 'witem-unused'])
    ).rejects.toThrow('requires an executable Task Session route');
    expect(executeRegisteredSuperPipeline).not.toHaveBeenCalled();
  });

  it('retains deterministic routing when the legacy classification is task_session', async () => {
    const item = createWorkItem({ title: 'Service request', description: 'Manage service' });
    await expect(main(['サービスを停止して', '--work-item-id', item.item_id])).rejects.toThrow(
      'uses a deterministic route'
    );
    expect(executeRegisteredSuperPipeline).not.toHaveBeenCalled();
  });

  it('resolves a gateway request once and executes off the carried decision', async () => {
    const result = await main(['サービスを停止して']);

    expect(counters.resolutions).toEqual(['サービスを停止して']);
    expect(executeRegisteredSuperPipeline).toHaveBeenCalledTimes(1);
    const [steps, context] = executeRegisteredSuperPipeline.mock.calls[0] as unknown as [
      Array<{ op: string }>,
      Record<string, unknown>,
    ];
    expect(steps[0]?.op).toBe('system:shell');
    expect(context.routing_decision).toMatchObject({
      kind: 'routing_decision',
      intent_id: 'stop-service',
    });
    expect(result).toMatchObject({ status: 'succeeded' });
  });

  it('re-resolves only when no decision for this request is carried', async () => {
    const { packet, decision } = resolveRoutingDecision('サービスを停止して');
    counters.resolutions.length = 0;

    await resolveAndExecuteIntent('stop-service', {
      resolution_packet: packet,
      routing_decision: decision,
      source_text: 'サービスを停止して',
    });
    expect(counters.resolutions).toEqual([]);

    // A decision for a different intent is not this request's decision.
    await resolveAndExecuteIntent('stop-service', {
      routing_decision: { ...decision, intent_id: 'start-service' },
    });
    expect(counters.resolutions[0]).toBe('stop-service');
  });
});
