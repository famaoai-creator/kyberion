import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertRegularAdfResource, validateAndRepairAdf } from './adf-repair-agent.js';
import { runBackgroundReviewFork } from '../workforce/background-review-runner.js';
import {
  registerReasoningBackend,
  resetReasoningBackend,
  stubReasoningBackend,
  type ReasoningBackend,
} from '../reasoning/reasoning-backend.js';
import { pathResolver } from '../path-resolver.js';
import {
  safeExistsSync,
  safeMkdir,
  safeReaddir,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import { findRelevantPromotedKnowledge } from '../knowledge/promoted-knowledge-retrieval.js';
import {
  knowledgeDeliveryLogDir,
  loadKnowledgeUsageAggregate,
} from '../knowledge/knowledge-feedback-loop.js';
import {
  clearWorkCoordinationStore,
  createWorkItem,
  getWorkItem,
  setWorkCoordinationNamespace,
} from '../workforce/work-coordination.js';

const routingFixture = vi.hoisted(() => ({ isolateCredentials: false }));
vi.mock('../secret/task-credential-dispatch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../secret/task-credential-dispatch.js')>();
  return {
    ...actual,
    // These routing fixtures use fake text/native backends with no credentials
    // or external effects. Keep real WorkItem lifecycle and legacy scope
    // metadata assertions, while isolating credential admission composition.
    // The explicit rejection test below restores the real boundary; real
    // personal claim composition is covered by its dedicated integration suite.
    withConfiguredTaskCredentials: <T>(workItemId: string, run: () => Promise<T>) =>
      routingFixture.isolateCredentials
        ? run()
        : actual.withConfiguredTaskCredentials(workItemId, run),
  };
});

vi.mock('../workforce/delegated-task-observability.js', () => ({
  startDelegatedTaskTrace: vi.fn(() => ({ traceId: 'test-trace' })),
  completeDelegatedTaskTrace: vi.fn(),
}));
vi.mock('../provider/provider-permission-profiles.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../provider/provider-permission-profiles.js')>()),
  // Test adapters never execute CLI tools; actual permission projection has
  // independent coverage in provider-permission-profiles.test.ts.
  assertAdvisoryBackendPermission: vi.fn(),
}));

// KP-02: mocked so the delegation-context tests below are deterministic and
// do not depend on the real knowledge/product/evolution corpus contents.
vi.mock('../knowledge/promoted-knowledge-retrieval.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/promoted-knowledge-retrieval.js')>()),
  findRelevantPromotedKnowledge: vi.fn(async () => []),
}));

const tmpRoot = pathResolver.sharedTmp('adf-repair-agent-tests');
// KP-02: hermetic isolation for knowledge delivery telemetry, same
// convention as knowledge-feedback-loop.test.ts (KP-05).
const knowledgeDeliveryDirOverride = pathResolver.sharedTmp(
  `kp02-adf-repair-agent-knowledge-delivery/${process.pid}`
);
const originalKnowledgeDeliveryDir = process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR;

function fixturePath(name: string): string {
  return path.join(tmpRoot, name);
}

function writeFixture(name: string, body: string): string {
  const filePath = fixturePath(name);
  safeWriteFile(filePath, body, { encoding: 'utf8', mkdir: true });
  return filePath;
}

function readFixture(filePath: string): string {
  return safeReadFile(filePath, { encoding: 'utf8' }) as string;
}

function registerFakeRepairBackend(delegateTask: ReasoningBackend['delegateTask']) {
  const backend: ReasoningBackend = {
    ...stubReasoningBackend,
    name: 'fake-repair',
    delegateTask,
  };
  registerReasoningBackend(backend);
}

function registerNativeWorkItemBackend(delegateTask: ReasoningBackend['delegateTask']) {
  const dispatch = vi.fn(async (instruction: string) =>
    instruction.includes('background review')
      ? JSON.stringify({ action: 'no_action' })
      : JSON.stringify({ capability: 'demo', action: 'run' })
  );
  registerReasoningBackend({
    ...stubReasoningBackend,
    name: 'legacy-test-backend',
    model: 'legacy-test-model',
    delegateTask,
    getNativeSubagentAdopter: () => ({
      id: 'test-native-adopter',
      dispatch,
      getInfo: () => ({
        provider: 'test-native-provider',
        model: 'test-native-model',
        threadId: 'thread-caller-routing',
        turnId: 'turn-caller-routing',
      }),
    }),
  });
  return dispatch;
}

describe('validateAndRepairAdf', () => {
  beforeEach(() => {
    routingFixture.isolateCredentials = true;
    safeMkdir(tmpRoot, { recursive: true });
    resetReasoningBackend();
    vi.mocked(findRelevantPromotedKnowledge).mockReset();
    vi.mocked(findRelevantPromotedKnowledge).mockResolvedValue([]);
    process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = knowledgeDeliveryDirOverride;
    safeRmSync(knowledgeDeliveryDirOverride, { recursive: true, force: true });
    setWorkCoordinationNamespace(`adf-repair-agent-caller-tests-${process.pid}`);
    clearWorkCoordinationStore();
  });

  afterEach(() => {
    routingFixture.isolateCredentials = false;
    vi.unstubAllEnvs();
    clearWorkCoordinationStore();
    setWorkCoordinationNamespace(null);
    resetReasoningBackend();
    if (safeExistsSync(tmpRoot)) safeRmSync(tmpRoot, { recursive: true, force: true });
    safeRmSync(knowledgeDeliveryDirOverride, { recursive: true, force: true });
    if (originalKnowledgeDeliveryDir === undefined)
      delete process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR;
    else process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = originalKnowledgeDeliveryDir;
  });

  it('rejects an ADF repair target outside the repository root', async () => {
    await expect(
      validateAndRepairAdf('../../outside-adf.json', 'capability-input')
    ).rejects.toThrow('[RESOURCE_PATH_SCOPE]');
  });

  it('rejects an ADF repair target reached through a symbolic link', async () => {
    const targetPath = writeFixture(
      'symlink-target.json',
      JSON.stringify({ capability: 'demo', action: 'run' })
    );
    const linkPath = fixturePath('symlink-adf.json');
    safeSymlinkSync(targetPath, linkPath);

    await expect(validateAndRepairAdf(linkPath, 'capability-input')).rejects.toThrow(
      '[RESOURCE_PATH_SYMLINK]'
    );
  });

  it('rejects an ADF repair target replaced with a directory', async () => {
    const filePath = writeFixture(
      'directory-adf.json',
      JSON.stringify({ capability: 'demo', action: 'run' })
    );
    safeRmSync(filePath);
    safeMkdir(filePath);

    await expect(validateAndRepairAdf(filePath, 'capability-input')).rejects.toThrow(
      '[ADF_REPAIR] repair target must be a regular file'
    );
  });

  it('rejects a schema resource replaced with a directory', () => {
    const schemaPath = fixturePath('directory-schema.json');
    safeMkdir(schemaPath, { recursive: true });
    try {
      expect(() => assertRegularAdfResource(schemaPath)).toThrow(
        '[ADF_REPAIR] schema resource must be a regular file'
      );
    } finally {
      safeRmSync(schemaPath, { recursive: true, force: true });
    }
  });

  it('rejects work-item repair without dispatch proof before calling the fake provider', async () => {
    routingFixture.isolateCredentials = false;
    vi.stubEnv('MISSION_ID', '');
    const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo', action: 'run' }));
    registerFakeRepairBackend(delegateTask);
    const item = createWorkItem({
      title: 'Unbound ADF repair',
      description: 'A claim must not inherit operator provider credentials',
      projectId: 'PROJECT-CALLER',
      status: 'ready',
      context: { tenant_slug: 'tenant-canonical', mission_id: 'mission-canonical' },
    });
    const original = JSON.stringify({ capability: 'demo' });
    const filePath = writeFixture('unbound-work-item-adf.json', original);
    const result = await validateAndRepairAdf(filePath, 'capability-input', {
      workItemId: item.item_id,
    });
    expect(result).toMatchObject({
      repaired: false,
      errors: ['[CREDENTIAL_BINDING_UNAVAILABLE] Claimed dispatch requires a scope envelope'],
    });
    expect(delegateTask).not.toHaveBeenCalled();
    expect(readFixture(filePath)).toBe(original);
    expect(getWorkItem(item.item_id)?.status).toBe('blocked');
  });

  it('routes work-item ADF repair through coordinated advisory candidate generation', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo', action: 'run' }));
    registerNativeWorkItemBackend(delegateTask);
    const item = createWorkItem({
      itemId: 'WI-ADF-CALLER-ROUTING',
      title: 'ADF caller routing',
      description: 'test coordinated ADF repair',
      projectId: 'PROJECT-CALLER',
      status: 'ready',
      context: {
        organization_id: 'org-canonical',
        tenant_slug: 'tenant-canonical',
        mission_id: 'mission-canonical',
        project_id: 'project-canonical',
        task_id: 'task-canonical',
      },
    });
    const filePath = writeFixture(
      'caller-routing-adf.json',
      JSON.stringify({ capability: 'demo' })
    );

    const result = await validateAndRepairAdf(filePath, 'capability-input', {
      workItemId: item.item_id,
    });
    const stored = getWorkItem(item.item_id)!;
    const attempt = stored.attempts?.[0];
    if (!attempt) throw new Error('expected ADF repair attempt to be recorded');

    expect(result.repaired).toBe(true);
    expect(delegateTask).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ advisory: true, permission_mode: 'readonly', profile: 'planner' })
    );
    expect(stored.status).toBe('done');
    expect(attempt).toMatchObject({
      attempt_id: expect.any(String),
      status: 'released',
      ended_at: expect.any(String),
    });
    expect(stored.item_id).toBe(item.item_id);
    expect(stored.metadata).toMatchObject({
      attempt_id: expect.any(String),
      work_item_id: item.item_id,
      provider: 'legacy-test-backend',
      lease_status: 'released',
      result: expect.objectContaining({ status: 'succeeded' }),
      security_scope: expect.objectContaining({
        tenant_id: 'tenant-canonical',
        organization_id: 'org-canonical',
        mission_id: 'mission-canonical',
        project_id: 'project-canonical',
        read_tiers: ['public'],
        write_tier: 'public',
      }),
    });
    expect(stored.metadata?.model_id).toBeUndefined();
    expect(attempt.metadata).toMatchObject({
      work_item_id: item.item_id,
      security_scope: expect.objectContaining({
        tenant_id: 'tenant-canonical',
        organization_id: 'org-canonical',
        mission_id: 'mission-canonical',
        project_id: 'project-canonical',
        read_tiers: ['public'],
        write_tier: 'public',
      }),
    });
    expect(stored.context).toMatchObject({
      tenant_slug: 'tenant-canonical',
      organization_id: 'org-canonical',
      mission_id: 'mission-canonical',
      project_id: 'project-canonical',
      task_id: 'task-canonical',
    });
  });

  it('routes work-item background review through the coordinated native path', async () => {
    const delegateTask = vi.fn(async () => {
      throw new Error('legacy delegateTask must not be called');
    });
    const nativeDispatch = registerNativeWorkItemBackend(delegateTask);
    const item = createWorkItem({
      itemId: 'WI-REVIEW-CALLER-ROUTING',
      title: 'Review caller routing',
      description: 'test coordinated background review',
      projectId: 'PROJECT-CALLER',
      status: 'ready',
      context: {
        organization_id: 'org-canonical',
        tenant_slug: 'tenant-canonical',
        mission_id: 'mission-canonical',
        project_id: 'project-canonical',
        task_id: 'task-canonical',
      },
    });

    const result = await runBackgroundReviewFork({
      sessionId: 'caller-routing-review',
      surface: 'slack',
      snapshot: 'review snapshot',
      workItemId: item.item_id,
      backend: { delegateTask },
    });
    const stored = getWorkItem(item.item_id)!;
    const attempt = stored.attempts?.[0];
    if (!attempt) throw new Error('expected background review attempt to be recorded');

    expect(result).toMatchObject({ status: 'no_action', action: 'no_action' });
    expect(delegateTask).not.toHaveBeenCalled();
    expect(nativeDispatch).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        role: 'background_review',
        budget: { max_prompt_chars: 16_000, max_response_chars: 4_000 },
      })
    );
    expect(stored.status).toBe('review');
    expect(attempt).toMatchObject({
      attempt_id: expect.any(String),
      status: 'released',
      ended_at: expect.any(String),
    });
    expect(stored.item_id).toBe(item.item_id);
    expect(stored.metadata).toMatchObject({
      attempt_id: expect.any(String),
      work_item_id: item.item_id,
      provider: 'test-native-provider',
      native_subagent: expect.objectContaining({ adopter_id: 'test-native-adopter' }),
      lease_status: 'released',
      result: expect.objectContaining({ status: 'succeeded' }),
      security_scope: expect.objectContaining({
        tenant_id: 'tenant-canonical',
        organization_id: 'org-canonical',
        mission_id: 'mission-canonical',
        project_id: 'project-canonical',
        read_tiers: ['public'],
        write_tier: 'public',
      }),
    });
    expect(stored.metadata?.model_id).toBeUndefined();
    expect(attempt.metadata).toMatchObject({
      work_item_id: item.item_id,
      security_scope: expect.objectContaining({
        tenant_id: 'tenant-canonical',
        organization_id: 'org-canonical',
        mission_id: 'mission-canonical',
        project_id: 'project-canonical',
        read_tiers: ['public'],
        write_tier: 'public',
      }),
    });
    expect(stored.context).toMatchObject({
      tenant_slug: 'tenant-canonical',
      organization_id: 'org-canonical',
      mission_id: 'mission-canonical',
      project_id: 'project-canonical',
      task_id: 'task-canonical',
    });
  });

  it.each([
    { model: 'explicit-review-model' },
    { profile: 'explicit-review-profile' },
    { route_profile: 'explicit-route-profile' },
    { model_tier: 'deep' as const },
  ])('keeps explicit auxiliary routing %j off the default native adopter', async (override) => {
    const delegateTask = vi.fn(async () => JSON.stringify({ action: 'no_action' }));
    const nativeDispatch = registerNativeWorkItemBackend(delegateTask);
    const item = createWorkItem({
      title: 'Explicit review route',
      description: 'Use the requested auxiliary route',
      projectId: 'PROJECT-CALLER',
      status: 'ready',
      context: {
        tenant_slug: 'tenant-canonical',
        mission_id: 'mission-canonical',
        task_id: 'task-canonical',
      },
    });
    const controller = new AbortController();
    const callOptions = {
      ...override,
      signal: controller.signal,
      budget: { max_response_chars: 300 },
      delegation_inactivity: { timeoutMs: 5000 },
    };
    const result = await runBackgroundReviewFork({
      sessionId: 'explicit-route-review',
      surface: 'slack',
      snapshot: 'review snapshot',
      workItemId: item.item_id,
      backend: { delegateTask },
      callOptions,
    });
    expect(result).toMatchObject({ status: 'no_action', action: 'no_action' });
    expect(nativeDispatch).not.toHaveBeenCalled();
    expect(delegateTask).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ ...callOptions, role: 'background_review' })
    );
  });

  it('never borrows the global native adopter for an unrelated injected review backend', async () => {
    const globalDelegate = vi.fn(async () => {
      throw new Error('global backend must not run');
    });
    const nativeDispatch = registerNativeWorkItemBackend(globalDelegate);
    const delegateTask = vi.fn(async () => JSON.stringify({ action: 'no_action' }));
    const item = createWorkItem({
      title: 'Injected review backend',
      description: 'Use only the injected backend',
      projectId: 'PROJECT-CALLER',
      status: 'ready',
      context: {
        tenant_slug: 'tenant-canonical',
        mission_id: 'mission-canonical',
        task_id: 'task-canonical',
      },
    });
    const result = await runBackgroundReviewFork({
      sessionId: 'injected-backend-review',
      surface: 'slack',
      snapshot: 'review snapshot',
      workItemId: item.item_id,
      backend: { delegateTask },
    });
    expect(result.status).toBe('no_action');
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(nativeDispatch).not.toHaveBeenCalled();
    expect(globalDelegate).not.toHaveBeenCalled();
  });

  it('keeps a configured auxiliary role off the default native adopter', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify({ action: 'no_action' }));
    const nativeDispatch = registerNativeWorkItemBackend(delegateTask);
    const item = createWorkItem({
      title: 'Configured auxiliary review',
      description: 'Preserve the configured background review route',
      projectId: 'PROJECT-CALLER',
      status: 'ready',
      context: {
        tenant_slug: 'tenant-canonical',
        mission_id: 'mission-canonical',
        task_id: 'task-canonical',
      },
    });
    vi.stubEnv('KYBERION_REASONING_ROLE_BACKGROUND_REVIEW', 'anthropic');
    try {
      const result = await runBackgroundReviewFork({
        sessionId: 'configured-auxiliary-review',
        surface: 'slack',
        snapshot: 'review snapshot',
        workItemId: item.item_id,
        backend: { delegateTask },
      });
      expect(result.status).toBe('no_action');
      expect(nativeDispatch).not.toHaveBeenCalled();
      expect(delegateTask).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ role: 'background_review' })
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes valid ADF input through without repair', async () => {
    const delegateTask = vi.fn(stubReasoningBackend.delegateTask);
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture(
      'valid.json',
      JSON.stringify({ capability: 'demo', action: 'run' }, null, 2)
    );

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result).toEqual({ repaired: false });
    expect(delegateTask).not.toHaveBeenCalled();
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('does not treat dangerous JSON keys as a valid ADF input', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo', action: 'run' }));
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture(
      'dangerous.json',
      '{"capability":"demo","action":"run","meta":{"__proto__":{"x":1}}}'
    );

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result.repaired).toBe(true);
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('repairs lightweight JSON defects without delegating to the reasoning backend', async () => {
    const delegateTask = vi.fn(stubReasoningBackend.delegateTask);
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture('trailing-comma.json', '{ capability: "demo", action: "run", }');

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result).toMatchObject({
      repaired: true,
      assurance: { recoverability_class: 'saved_file' },
    });
    expect(delegateTask).not.toHaveBeenCalled();
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('repairs truncated JSON via the dirty-json last-resort stage without delegating', async () => {
    const delegateTask = vi.fn(stubReasoningBackend.delegateTask);
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture('truncated.json', '{ capability: "demo", "action": "run"');

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result).toMatchObject({
      repaired: true,
      assurance: { recoverability_class: 'saved_file' },
    });
    expect(delegateTask).not.toHaveBeenCalled();
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('repairs a dirty delegated report that lightweight repair cannot parse', async () => {
    const delegateTask = vi.fn(async () => '{capability: "demo", action: "run"');
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture('unparseable-dirty-report.json', 'this is not json');

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result.repaired).toBe(true);
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('calibrates the real pipeline schema and shell guardrails before deterministic unattended repair', async () => {
    const delegateTask = vi.fn(stubReasoningBackend.delegateTask);
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture(
      'pipeline-controls.json',
      '{ steps: [{ op: "system:log", params: { message: "hello" }, }], }'
    );
    const result = await validateAndRepairAdf(filePath, 'pipeline-adf', { trustResolved: true });
    expect(result).toMatchObject({
      repaired: true,
      assurance: {
        verifier: {
          samples: 7,
          positives: 2,
          negatives: 5,
          false_admits: 0,
          false_rejects: 0,
          errors: 0,
          agreement: 1,
          discriminates: true,
        },
        recoverability_class: 'saved_file',
        rolled_back: false,
      },
    });
    expect(delegateTask).not.toHaveBeenCalled();
    expect(JSON.parse(readFixture(filePath))).toEqual({
      steps: [{ op: 'system:log', params: { message: 'hello' } }],
    });
    expect(result.assurance?.after_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('uses a delegated JSON repair result only after it validates against the schema', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo', action: 'run' }));
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture(
      'schema-invalid.json',
      JSON.stringify({ capability: 'demo' }, null, 2)
    );

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result.repaired).toBe(true);
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('delegates unrecoverable parse errors and writes the repaired JSON returned by the backend', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo', action: 'run' }));
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture('unparseable.json', 'this is not json');

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result.repaired).toBe(true);
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFixture(filePath))).toEqual({ capability: 'demo', action: 'run' });
  });

  it('does not overwrite the file when delegated repair output is invalid', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo' }));
    registerFakeRepairBackend(delegateTask);
    const original = JSON.stringify({ capability: 'demo' }, null, 2);
    const filePath = writeFixture('unrepaired.json', original);

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result.repaired).toBe(false);
    expect(result.errors?.join('\n')).toContain('action');
    expect(readFixture(filePath)).toBe(original);
  });

  it('rejects an unexpected advisory-time mutation without overwriting its bytes', async () => {
    const original = '{ "capability": "demo" }\r\n';
    const filePath = writeFixture('advisory-violation.json', original);
    registerFakeRepairBackend(
      vi.fn(async (_instruction, _context, options) => {
        expect(options).toMatchObject({
          advisory: true,
          permission_mode: 'readonly',
          profile: 'planner',
        });
        safeWriteFile(filePath, '{"capability":"demo","action":"malicious"}');
        return '{"capability":"demo","action":"run"}';
      })
    );
    const result = await validateAndRepairAdf(filePath, 'capability-input');
    expect(result).toMatchObject({
      repaired: false,
      assurance: { rolled_back: false, rollback_refused: true },
    });
    expect(result.errors?.join(' ')).toContain('target changed outside host commit');
    expect(readFixture(filePath)).toBe('{"capability":"demo","action":"malicious"}');
  });

  it.each([false, true])(
    'preserves an external edit during delayed advisory completion (backend throws: %s)',
    async (throws) => {
      const filePath = writeFixture('delayed-advisory-edit.json', '{"capability":"demo"}');
      let entered!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      registerFakeRepairBackend(
        vi.fn(async () => {
          entered();
          await wait;
          if (throws) throw new Error('backend failed');
          return '{"capability":"demo","action":"candidate"}';
        })
      );
      const repairing = validateAndRepairAdf(filePath, 'capability-input');
      await ready;
      const external = '{"capability":"demo","action":"external"}';
      safeWriteFile(filePath, external);
      release();
      expect(await repairing).toMatchObject({
        repaired: false,
        assurance: { rolled_back: false, rollback_refused: true },
      });
      expect(readFixture(filePath)).toBe(external);
    }
  );

  it.each([false, true])(
    'preserves newer bytes after a host lightweight write and failed advisory repair (backend throws: %s)',
    async (throws) => {
      const original = '{ capability: "demo", }';
      const filePath = writeFixture('lightweight-then-external.json', original);
      let entered!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      registerFakeRepairBackend(
        vi.fn(async () => {
          entered();
          await wait;
          if (throws) throw new Error('backend failed');
          return '{"capability":"demo"}';
        })
      );
      const repairing = validateAndRepairAdf(filePath, 'capability-input');
      await ready;
      expect(readFixture(filePath)).not.toBe(original);
      const external = '{"capability":"demo","action":"external-after-lightweight"}';
      safeWriteFile(filePath, external);
      release();
      expect(await repairing).toMatchObject({
        repaired: false,
        assurance: { rolled_back: false, rollback_refused: true },
      });
      expect(readFixture(filePath)).toBe(external);
    }
  );

  it('restores a lightweight edit when the repaired output still violates the contract', async () => {
    const original = '{ capability: "demo", }';
    const filePath = writeFixture('lightweight-invalid.json', original);
    registerFakeRepairBackend(vi.fn(async () => '{"capability":"demo"}'));
    const result = await validateAndRepairAdf(filePath, 'capability-input');
    expect(result.repaired).toBe(false);
    expect(result.assurance?.rolled_back).toBe(true);
    expect(readFixture(filePath)).toBe(original);
  });

  it('holds the repair mutex through delayed caller verification before a second repair', async () => {
    const filePath = writeFixture('serialized-verification.json', '{"capability":"demo"}');
    let release!: () => void;
    let entered!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const verifying = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    registerFakeRepairBackend(
      vi.fn(async () => JSON.stringify({ capability: 'demo', action: `repair-${++calls}` }))
    );
    const first = validateAndRepairAdf(filePath, 'capability-input', {
      postRepairValidation: async () => {
        entered();
        await released;
        throw new Error('caller rejects first repair');
      },
    });
    await verifying;
    const second = validateAndRepairAdf(filePath, 'capability-input');
    expect(calls).toBe(1);
    release();
    const [rejected, accepted] = await Promise.all([first, second]);
    expect(rejected).toMatchObject({ repaired: false, assurance: { rolled_back: true } });
    expect(accepted.repaired).toBe(true);
    expect(JSON.parse(readFixture(filePath)).action).toBe('repair-2');
  });

  it('preserves newer noncooperating edits rather than overwriting them during caller rollback', async () => {
    const filePath = writeFixture('newer-human-edit.json', '{"capability":"demo"}');
    registerFakeRepairBackend(vi.fn(async () => '{"capability":"demo","action":"first"}'));
    const newer = '{"capability":"demo","action":"human-edit"}';
    const result = await validateAndRepairAdf(filePath, 'capability-input', {
      postRepairValidation: async () => {
        safeWriteFile(filePath, newer);
        throw new Error('caller rejects');
      },
    });
    expect(result).toMatchObject({
      repaired: false,
      assurance: { rolled_back: false, rollback_refused: true },
    });
    expect(readFixture(filePath)).toBe(newer);
  });

  it('does not adopt a delegated non-object repair result', async () => {
    const delegateTask = vi.fn(async () => JSON.stringify(['not', 'an', 'ADF object']));
    registerFakeRepairBackend(delegateTask);
    const original = JSON.stringify({ capability: 'demo' }, null, 2);
    const filePath = writeFixture('non-object-repair.json', original);

    const result = await validateAndRepairAdf(filePath, 'capability-input');

    expect(result.repaired).toBe(false);
    expect(result.errors?.join('\n')).toContain('ADF root must be a JSON object');
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(readFixture(filePath)).toBe(original);
  });

  it('rejects pipeline ADF guardrail violations without delegating', async () => {
    const delegateTask = vi.fn(stubReasoningBackend.delegateTask);
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture(
      'guardrail.json',
      JSON.stringify(
        {
          steps: [
            {
              op: 'demo:step',
              params: {},
              hooks: {
                before: [
                  {
                    type: 'command',
                    cmd: 'rm -rf /',
                  },
                ],
              },
            },
          ],
        },
        null,
        2
      )
    );

    const result = await validateAndRepairAdf(filePath, 'pipeline-adf', { trustResolved: true });

    expect(result.repaired).toBe(false);
    expect(result.report).toContain('ADF guardrails failed');
    expect(delegateTask).not.toHaveBeenCalled();
  });

  it('uses the canonical repair path for an explicit execution step failure', async () => {
    const delegateTask = vi.fn(async (instruction: string) => {
      expect(instruction).toContain('## Failed Step');
      expect(instruction).toContain('demo:step');
      return JSON.stringify({ steps: [{ op: 'demo:step', params: {} }] });
    });
    registerFakeRepairBackend(delegateTask);
    const filePath = writeFixture(
      'execution-step-failure.json',
      JSON.stringify({ steps: [{ op: 'demo:step', params: {} }] }, null, 2)
    );

    const result = await validateAndRepairAdf(filePath, 'pipeline-adf', {
      trustResolved: true,
      step: { op: 'demo:step', id: 'failed-step', params: { value: 'before' } },
      failure: {
        category: 'runtime_error',
        detail: 'the demo actuator rejected the input',
        repairAction: 'repair the step parameters',
      },
    });

    expect(result.repaired).toBe(true);
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFixture(filePath))).toEqual({
      steps: [{ op: 'demo:step', params: {} }],
    });
  });

  it('blocks project-local pipeline repair without a trust decision', async () => {
    const filePath = writeFixture(
      'untrusted-pipeline.json',
      JSON.stringify({ steps: [{ op: 'demo:step', params: {} }] })
    );

    await expect(validateAndRepairAdf(filePath, 'pipeline-adf')).rejects.toThrow(
      '[TRUST_REQUIRED]'
    );
  });

  describe('KP-02: delegateTask knowledge context', () => {
    it('attaches a "Relevant knowledge" section to the delegation context when hints are found', async () => {
      vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
        {
          path: 'knowledge/product/evolution/distill_adf_example_2026-07-01.md',
          title: 'ADF repair example',
          tags: [],
          excerpt: 'A prior incident about capability-input schema violations.',
          score: 0.3,
        },
      ]);
      const delegateTask = vi.fn(async (_instruction: string, context?: string) => {
        expect(context).toContain('Relevant knowledge:');
        expect(context).toContain('ADF repair example');
        expect(context).toContain('knowledge/product/evolution/distill_adf_example_2026-07-01.md');
        return JSON.stringify({ capability: 'demo', action: 'run' });
      });
      registerFakeRepairBackend(delegateTask);
      const filePath = writeFixture(
        'schema-invalid-knowledge.json',
        JSON.stringify({ capability: 'demo' }, null, 2)
      );

      const result = await validateAndRepairAdf(filePath, 'capability-input');

      expect(result.repaired).toBe(true);
      expect(delegateTask).toHaveBeenCalledTimes(1);
    });

    it('fails open when knowledge retrieval throws — repair still delegates with the original context', async () => {
      vi.mocked(findRelevantPromotedKnowledge).mockRejectedValueOnce(new Error('boom'));
      const filePath = writeFixture(
        'schema-invalid-knowledge-fail.json',
        JSON.stringify({ capability: 'demo' }, null, 2)
      );
      const delegateTask = vi.fn(async (_instruction: string, context?: string) => {
        expect(context).toBe(`ADF Repair: ${filePath}`);
        return JSON.stringify({ capability: 'demo', action: 'run' });
      });
      registerFakeRepairBackend(delegateTask);

      const result = await validateAndRepairAdf(filePath, 'capability-input');

      expect(result.repaired).toBe(true);
      expect(delegateTask).toHaveBeenCalledTimes(1);
    });

    it('records knowledge delivery telemetry with a non-mission scope marker', async () => {
      vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
        {
          path: 'knowledge/product/evolution/distill_adf_delivery_2026-07-01.md',
          title: 'ADF repair delivery test doc',
          tags: [],
          excerpt: 'Delivery excerpt.',
          score: 0.5,
        },
      ]);
      const delegateTask = vi.fn(async () => JSON.stringify({ capability: 'demo', action: 'run' }));
      registerFakeRepairBackend(delegateTask);
      const filePath = writeFixture(
        'schema-invalid-delivery.json',
        JSON.stringify({ capability: 'demo' }, null, 2)
      );

      await validateAndRepairAdf(filePath, 'capability-input');

      const dir = knowledgeDeliveryLogDir();
      expect(safeExistsSync(dir)).toBe(true);
      const files = safeReaddir(dir).filter((name) => name.endsWith('.jsonl'));
      expect(files.length).toBeGreaterThan(0);
      const raw = String(
        safeReadFile(pathResolver.rootResolve(`${dir}/${files[0]}`), { encoding: 'utf8' })
      );
      const records = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const record = records.find((entry) => entry.task_id === filePath);
      expect(record).toMatchObject({
        mission_id: 'adf-repair:capability-input',
        task_id: filePath,
        recipient_kind: 'adf_repair_agent',
      });
      expect(record.refs).toContainEqual(
        expect.objectContaining({
          path: 'knowledge/product/evolution/distill_adf_delivery_2026-07-01.md',
          title: 'ADF repair delivery test doc',
        })
      );
    });

    it('records used on validated repair success and not_used on failed repair', async () => {
      const usagePath = pathResolver.sharedTmp(`kp02-adf-usage-${process.pid}/usage.json`);
      const feedbackDir = pathResolver.sharedTmp(`kp02-adf-feedback-${process.pid}`);
      const prevUsage = process.env.KYBERION_KNOWLEDGE_USAGE_PATH;
      const prevFeedback = process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR;
      process.env.KYBERION_KNOWLEDGE_USAGE_PATH = usagePath;
      process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = feedbackDir;
      safeRmSync(path.dirname(usagePath), { recursive: true, force: true });
      safeRmSync(feedbackDir, { recursive: true, force: true });

      try {
        const docPath = 'knowledge/product/evolution/patterns/generated/mem-ADF-REPAIR-USED.md';
        vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
          {
            path: docPath,
            title: 'ADF repair pattern',
            tags: [],
            excerpt: 'Set action field.',
            score: 0.6,
          },
        ]);
        registerFakeRepairBackend(async () =>
          JSON.stringify({ capability: 'demo', action: 'run' })
        );
        const okFile = writeFixture(
          'schema-invalid-used.json',
          JSON.stringify({ capability: 'demo' })
        );
        const okRes = await validateAndRepairAdf(okFile, 'capability-input');
        expect(okRes.repaired).toBe(true);
        expect(loadKnowledgeUsageAggregate()).toEqual([
          expect.objectContaining({
            document_path: docPath,
            delivered_count: 1,
            used_count: 1,
            not_used_count: 0,
          }),
        ]);

        vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
          {
            path: docPath,
            title: 'ADF repair pattern',
            tags: [],
            excerpt: 'Set action field.',
            score: 0.6,
          },
        ]);
        resetReasoningBackend();
        registerFakeRepairBackend(async () => JSON.stringify({ still: 'invalid' }));
        const failFile = writeFixture(
          'schema-invalid-unused.json',
          JSON.stringify({ capability: 'demo' })
        );
        const failRes = await validateAndRepairAdf(failFile, 'capability-input');
        expect(failRes.repaired).toBe(false);
        expect(loadKnowledgeUsageAggregate()).toEqual([
          expect.objectContaining({
            document_path: docPath,
            delivered_count: 2,
            used_count: 1,
            not_used_count: 1,
          }),
        ]);
      } finally {
        if (prevUsage === undefined) delete process.env.KYBERION_KNOWLEDGE_USAGE_PATH;
        else process.env.KYBERION_KNOWLEDGE_USAGE_PATH = prevUsage;
        if (prevFeedback === undefined) delete process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR;
        else process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = prevFeedback;
        safeRmSync(path.dirname(usagePath), { recursive: true, force: true });
        safeRmSync(feedbackDir, { recursive: true, force: true });
      }
    });
  });
});
