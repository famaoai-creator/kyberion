import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const realFsSecureIo = vi.hoisted(() => ({
  assertSafeRepositoryPath: (filePath: string, options: { allowMissingLeaf?: boolean } = {}) => {
    const root = path.resolve(process.env.KYBERION_ROOT || process.cwd());
    const resolved = path.resolve(filePath);
    const relative = path.relative(root, resolved);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(`[RESOURCE_PATH_SCOPE] ${filePath}`);
    }
    let current = root;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          throw new Error(`[RESOURCE_PATH_SYMLINK] ${filePath}`);
        }
      } catch (error: any) {
        if (error?.code === 'ENOENT') break;
        throw error;
      }
    }
    if (!options.allowMissingLeaf && !fs.existsSync(resolved)) {
      throw new Error(`Resource path does not exist: ${resolved}`);
    }
    return resolved;
  },
  safeAppendFileSync: (filePath: string, data: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, data, 'utf8');
  },
  safeExistsSync: (filePath: string) => fs.existsSync(filePath),
  // The performance-index projections require the leaf to be a regular file
  // before they load it; without this export the check throws into a silent
  // catch and the index reads back empty.
  safeLstat: (filePath: string) => fs.lstatSync(filePath),
  safeStat: (filePath: string) => fs.statSync(filePath),
  safeReaddir: (dirPath: string) => fs.readdirSync(dirPath),
  safeMkdir: (dirPath: string, options?: { recursive?: boolean }) =>
    fs.mkdirSync(dirPath, { recursive: options?.recursive !== false }),
  safeReadFile: (filePath: string, options: { encoding?: BufferEncoding | null } = {}) =>
    options.encoding === null ? fs.readFileSync(filePath) : fs.readFileSync(filePath, 'utf8'),
  loadJson: <T>(filePath: string): T => JSON.parse(fs.readFileSync(filePath, 'utf8')) as T,
  loadJsonIfPresent: <T>(filePath: string): T | null => {
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch {
      return null;
    }
  },
  safeWriteFile: (filePath: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
  },
}));
vi.mock('../secure-io.js', () => realFsSecureIo);
vi.mock('../foundation/io.js', () => ({
  getFoundationIo: () => ({
    loadJson: realFsSecureIo.loadJson,
    loadJsonIfPresent: realFsSecureIo.loadJsonIfPresent,
    appendFile: realFsSecureIo.safeAppendFileSync,
    exists: realFsSecureIo.safeExistsSync,
    readFile: (filePath: string) => String(realFsSecureIo.safeReadFile(filePath)),
    stat: (filePath: string) => fs.statSync(filePath),
    // Streaming JSONL readers (jsonl-read.ts) read bounded byte ranges.
    readRange: (filePath: string, position: number, length: number) => {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const read = fs.readSync(fd, buffer, 0, length, position);
        return buffer.subarray(0, read);
      } finally {
        fs.closeSync(fd);
      }
    },
    writeFile: realFsSecureIo.safeWriteFile,
  }),
  registerFoundationIo: vi.fn(),
}));
vi.mock('../core.js', () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

vi.mock('../reasoning/reasoning-model-routing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../reasoning/reasoning-model-routing.js')>();
  const fixture = [{ model_id: 'openai:gpt-5.6-luna' }];
  return {
    ...actual,
    loadModelRegistry: () => ({ models: fixture }),
    resolveRegisteredModelId: (id: string, models: readonly { model_id: string }[] = fixture) =>
      actual.resolveRegisteredModelId(id, models),
  };
});

vi.mock('../foundation/lock-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../foundation/lock-utils.js')>()),
  withLockSync: <T>(_key: string, run: () => T) => run(),
}));

const backendPrompt = vi.hoisted(() => vi.fn());
const backendName = vi.hoisted(() => ({ value: 'claude-agent' }));
vi.mock('../reasoning/reasoning-backend.js', () => ({
  getReasoningBackend: () => ({ name: backendName.value, prompt: backendPrompt }),
}));

const notify = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../surface/operator-notifications.js', () => ({ notifyOperator: notify }));

const MISSION = 'MSN-RETRO-FIXTURE';

describe('mission retrospective loop', () => {
  let tmpRoot: string;
  let mod: typeof import('./mission-retrospective.js');
  let missionDir: string;

  beforeEach(async () => {
    tmpRoot = path.join(os.tmpdir(), `kyberion-retro-${randomUUID()}`);
    missionDir = path.join(tmpRoot, 'active', 'missions', MISSION);
    fs.mkdirSync(path.join(missionDir, 'coordination', 'events'), { recursive: true });
    fs.mkdirSync(path.join(missionDir, 'coordination', 'tickets'), { recursive: true });
    fs.mkdirSync(path.join(missionDir, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{}');
    fs.mkdirSync(path.join(tmpRoot, 'knowledge'), { recursive: true });
    const schemaPath = path.join(tmpRoot, 'knowledge/product/schemas/mission-state.schema.json');
    fs.mkdirSync(path.dirname(schemaPath), { recursive: true });
    fs.copyFileSync(
      path.resolve(process.cwd(), 'knowledge/product/schemas/mission-state.schema.json'),
      schemaPath
    );
    // agent-performance-index.ts records outcomes through governed catalogs;
    // mission-retrospective.ts reads the dispatch manifest through one too.
    for (const schemaName of [
      'agent-role-outcome',
      'agent-performance-index',
      'mission-workitem-dispatch-manifest',
      'mission-ticket-dispatch-manifest',
      'mission-next-tasks',
      'model-role-outcome',
      'model-performance-index',
      'process-improvement-proposal',
      'memory-candidate',
    ]) {
      fs.copyFileSync(
        path.resolve(process.cwd(), `knowledge/product/schemas/${schemaName}.schema.json`),
        path.join(tmpRoot, `knowledge/product/schemas/${schemaName}.schema.json`)
      );
    }
    const governance = path.join(tmpRoot, 'knowledge/product/governance');
    fs.mkdirSync(governance, { recursive: true });
    for (const policy of ['security-policy.json', 'agent-policies.yaml']) {
      fs.copyFileSync(
        path.resolve(process.cwd(), 'knowledge/product/governance', policy),
        path.join(governance, policy)
      );
    }
    vi.stubEnv('KYBERION_ROOT', tmpRoot);
    vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
    vi.stubEnv('MISSION_ROLE', 'mission_controller');

    fs.writeFileSync(
      path.join(missionDir, 'NEXT_TASKS.json'),
      JSON.stringify([
        { task_id: 'T-1', assigned_to: { role: 'implementer' } },
        { task_id: 'T-2', assigned_to: { role: 'reviewer' } },
        { task_id: 'T-3', assigned_to: { role: 'qa' } },
      ])
    );
    fs.writeFileSync(
      path.join(missionDir, 'coordination', 'tickets', 'dispatch-manifest.json'),
      JSON.stringify({
        mission_id: MISSION,
        records: [
          { task_id: 'T-3', status: 'failed', notes: ['missing assigned_to.agent_id'] },
          {
            task_id: 'T-1',
            status: 'created',
            notes: ['role qa unstaffed; using reviewer staffing (x)'],
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(missionDir, 'coordination', 'events', 'task-events.jsonl'),
      [
        JSON.stringify({ decision: 'best_of_judged', payload: {} }),
        JSON.stringify({ decision: 'task_reviewed', payload: { rework_requested: true } }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(missionDir, 'mission-state.json'),
      JSON.stringify({
        mission_id: MISSION,
        tier: 'public',
        status: 'active',
        execution_mode: 'local',
        priority: 1,
        org_role: 'worker',
        confidence_score: 1,
        git: {
          branch: 'mission-retrospective-test',
          start_commit: 'abc123',
          latest_commit: 'abc123',
          checkpoints: [],
        },
        history: [],
        context: { goal_reconciliation_round: 1 },
      })
    );
    fs.mkdirSync(path.join(tmpRoot, 'work', 'metrics'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'work', 'metrics', 'execution-metrics.jsonl'),
      [
        JSON.stringify({
          mission_id: MISSION,
          model: 'claude-fable-5',
          usage: { prompt_tokens: 100, completion_tokens: 40 },
          cost_usd: 0.0123,
        }),
        JSON.stringify({
          mission_id: 'OTHER-MISSION',
          model: 'codex',
          usage: { prompt_tokens: 900, completion_tokens: 900 },
          cost_usd: 9,
        }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'work', 'metrics', 'resource-usage.jsonl'),
      [
        JSON.stringify({
          type: 'resource_usage',
          mission_id: MISSION,
          resource_kind: 'llm',
          quantity: 1,
          unit: 'call',
          cost_usd: 0.02,
        }),
      ].join('\n') + '\n'
    );
    fs.mkdirSync(path.join(tmpRoot, 'active', 'shared', 'observability', 'mission-control'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(
        tmpRoot,
        'active',
        'shared',
        'observability',
        'mission-control',
        'agent-runtime-supervisor-events.jsonl'
      ),
      JSON.stringify({
        decision: 'agent_runtime_ask_completed',
        mission_id: MISSION,
        correlation_id: 'runtime-correlation-1',
        model_id: 'agy-runtime-model',
        input_tokens: 10,
        output_tokens: 5,
      }) + '\n'
    );

    vi.resetModules();
    mod = await import('./mission-retrospective.js');
    backendPrompt.mockReset();
    notify.mockClear();
    backendName.value = 'claude-agent';
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('collects deterministic execution stats from mission records', () => {
    fs.appendFileSync(
      path.join(tmpRoot, 'work', 'metrics', 'execution-metrics.jsonl'),
      JSON.stringify({ mission_id: MISSION, component: 'catalog-refresh', duration_ms: 10 }) + '\n'
    );
    const stats = mod.collectMissionExecutionStats(MISSION);
    expect(stats.task_total).toBe(3);
    expect(stats.tasks_by_role).toEqual({ implementer: 1, reviewer: 1, qa: 1 });
    expect(stats.ticket_failures).toHaveLength(1);
    expect(stats.ticket_failures[0].task_id).toBe('T-3');
    expect(stats.unstaffed_role_fallbacks).toHaveLength(1);
    expect(stats.best_of_judgements).toBe(1);
    expect(stats.rework_events).toBe(1);
    expect(stats.goal_reconciliation_rounds).toBe(1);
    expect(stats.token_usage).toMatchObject({
      prompt_tokens: 110,
      completion_tokens: 45,
      total_tokens: 155,
      // Supervisor token observations have no monetary evidence, so only the
      // execution-metrics entry contributes a known cash subtotal.
      cost_usd: 0.0123,
      unknown_cost_entries: 1,
      cost_complete: false,
      entries: 2,
    });
    expect(stats.token_usage.by_model['agy-runtime-model']).toMatchObject({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    });
    expect(stats.resource_usage).toMatchObject({
      entries: 1,
      cost_usd: 0.02,
      cost_complete: true,
      unknown_cost_entries: 0,
    });
  });

  it('merges the legacy supervisor file with rotated dated files (AC-10)', () => {
    // The beforeEach fixture already seeded the legacy
    // `agent-runtime-supervisor-events.jsonl` with one `agent_runtime_ask_completed`
    // record for `agy-runtime-model`. Add a second, dated file
    // (`agent-runtime-events.ts` writes these post-rotation) for a distinct
    // model and assert both partitions are read and summed.
    fs.writeFileSync(
      path.join(
        tmpRoot,
        'active',
        'shared',
        'observability',
        'mission-control',
        'agent-runtime-supervisor-events-2026-09-06.jsonl'
      ),
      JSON.stringify({
        decision: 'agent_runtime_ask_completed',
        mission_id: MISSION,
        correlation_id: 'runtime-correlation-dated-1',
        model_id: 'dated-runtime-model',
        input_tokens: 20,
        output_tokens: 8,
      }) + '\n'
    );

    const stats = mod.collectMissionExecutionStats(MISSION);

    // Legacy entry (model: agy-runtime-model) + dated entry (model: dated-runtime-model).
    expect(stats.token_usage.entries).toBe(3);
    expect(stats.token_usage.by_model['agy-runtime-model']).toMatchObject({
      prompt_tokens: 10,
      completion_tokens: 5,
    });
    expect(stats.token_usage.by_model['dated-runtime-model']).toMatchObject({
      prompt_tokens: 20,
      completion_tokens: 8,
    });
    expect(stats.token_usage.prompt_tokens).toBe(130);
    expect(stats.token_usage.completion_tokens).toBe(53);
  });

  it('reports evidence timing: closing bursts and deliverables edited after record', () => {
    // Mission ran ~2h (history span); all evidence was recorded inside a
    // 4-minute closing window, and one deliverable was edited after its
    // record-evidence call — the retrofit signature this stat exists to catch.
    const base = Date.parse('2026-10-06T10:00:00.000Z');
    // T-1's deliverable was written before its record (normal); T-2's was
    // modified after its record ts — the current file mtime vs the frozen
    // ledger stamp is what flags it.
    fs.writeFileSync(path.join(missionDir, 'evidence', 'T-1.md'), '# t1\n');
    fs.writeFileSync(path.join(missionDir, 'evidence', 'T-2.md'), '# t2\n');
    fs.utimesSync(
      path.join(missionDir, 'evidence', 'T-1.md'),
      new Date(base + 2 * 3600_000 - 60_000),
      new Date(base + 2 * 3600_000 - 60_000)
    );
    fs.utimesSync(
      path.join(missionDir, 'evidence', 'T-2.md'),
      new Date(base + 2 * 3600_000 + 180_000),
      new Date(base + 2 * 3600_000 + 180_000)
    );
    const ledger = [
      {
        ts: new Date(base + 2 * 3600_000).toISOString(),
        event_type: 'evidence_recorded',
        task_id: 'T-1',
        payload: {
          deliverable_path: 'evidence/T-1.md',
          deliverable_mtime: new Date(base + 2 * 3600_000 - 60_000).toISOString(),
        },
      },
      {
        ts: new Date(base + 2 * 3600_000 + 120_000).toISOString(),
        event_type: 'evidence_recorded',
        task_id: 'T-2',
        payload: {
          deliverable_path: 'evidence/T-2.md',
          deliverable_mtime: new Date(base + 2 * 3600_000 - 30_000).toISOString(),
        },
      },
      {
        ts: new Date(base + 2 * 3600_000 + 240_000).toISOString(),
        event_type: 'evidence_recorded',
        task_id: 'T-3',
        payload: {},
      },
    ];
    fs.writeFileSync(
      path.join(missionDir, 'execution-ledger.jsonl'),
      ledger.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(missionDir, 'mission-state.json'),
      JSON.stringify({
        mission_id: MISSION,
        tier: 'public',
        status: 'archived',
        execution_mode: 'local',
        priority: 1,
        org_role: 'worker',
        confidence_score: 1,
        git: {
          branch: 'mission-retrospective-test',
          start_commit: 'abc123',
          latest_commit: 'abc123',
          checkpoints: [],
        },
        history: [
          { ts: new Date(base).toISOString(), event: 'ACTIVATE', note: 'activated' },
          {
            ts: new Date(base + 2 * 3600_000 + 300_000).toISOString(),
            event: 'ARCHIVE',
            note: 'archived',
          },
        ],
        context: {},
      })
    );

    const stats = mod.collectMissionExecutionStats(MISSION);
    expect(stats.evidence_timing.events).toBe(3);
    expect(stats.evidence_timing.span_ms).toBe(240_000);
    expect(stats.evidence_timing.mission_active_ms).toBe(2 * 3600_000 + 300_000);
    expect(stats.evidence_timing.densest_window_share).toBe(1);
    expect(stats.evidence_timing.closing_burst).toBe(true);
    expect(stats.evidence_timing.edited_after_record).toEqual(['T-2']);
  });

  describe('usage_unrecorded', () => {
    const removeUsageFixtures = () => {
      fs.rmSync(path.join(tmpRoot, 'work', 'metrics'), { recursive: true, force: true });
      fs.rmSync(path.join(tmpRoot, 'active', 'shared', 'observability'), {
        recursive: true,
        force: true,
      });
    };
    const completeTasks = () =>
      fs.writeFileSync(
        path.join(missionDir, 'NEXT_TASKS.json'),
        JSON.stringify([
          { task_id: 'T-1', status: 'completed', assigned_to: { role: 'implementer' } },
          { task_id: 'T-2', status: 'done', assigned_to: { role: 'reviewer' } },
          { task_id: 'T-3', status: 'planned', assigned_to: { role: 'qa' } },
        ])
      );

    it('flags completed tasks with zero usage entries and says so in the report', async () => {
      removeUsageFixtures();
      completeTasks();
      const stats = mod.collectMissionExecutionStats(MISSION);
      expect(stats.tasks_completed).toBe(2);
      expect(stats.token_usage.entries).toBe(0);
      expect(stats.resource_usage.entries).toBe(0);
      expect(stats.usage_unrecorded).toBe(true);

      backendName.value = 'stub';
      const result = await mod.runMissionRetrospective(MISSION);
      expect(fs.readFileSync(result.report_path, 'utf8')).toMatch(
        // vocabulary is not seeded under the fixture root, so t() yields the key
        /retro_usage_unrecorded|Usage not recorded|使用量が未記録/u
      );
    });

    it('is false when no task is completed, or when a direct_cli estimate was recorded', async () => {
      removeUsageFixtures();
      // Nothing completed yet: zero usage is not a gap.
      expect(mod.collectMissionExecutionStats(MISSION).usage_unrecorded).toBe(false);

      completeTasks();
      const { MetricsCollector } = await import('../analysis/metrics.js');
      const { recordDirectCliTaskUsage } = await import('./mission-direct-cli-usage.js');
      const [entry] = recordDirectCliTaskUsage({
        missionId: MISSION,
        taskId: 'T-1',
        event: 'record_evidence',
        actorId: 'codex-implementer',
        state: { tier: 'public' },
        collector: new MetricsCollector({ metricsDir: path.join(tmpRoot, 'work', 'metrics') }),
      });
      expect(entry).toMatchObject({
        status: 'estimated',
        source: 'direct_cli',
        cost_usd: null,
        cost_status: 'unknown',
      });

      const stats = mod.collectMissionExecutionStats(MISSION);
      expect(stats.resource_usage).toMatchObject({
        entries: 1,
        cost_usd: 0,
        cost_complete: false,
        unknown_cost_entries: 1,
      });
      expect(stats.usage_unrecorded).toBe(false);
    });

    it("counts a tenant mission's partitioned entries, never another tenant's", async () => {
      removeUsageFixtures();
      completeTasks();
      const statePath = path.join(missionDir, 'mission-state.json');
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      fs.writeFileSync(
        statePath,
        JSON.stringify({ ...state, tier: 'confidential', tenant_slug: 'tenant-a' })
      );
      const { MetricsCollector } = await import('../analysis/metrics.js');
      const { recordDirectCliTaskUsage } = await import('./mission-direct-cli-usage.js');
      for (const [taskId, tenant] of [
        ['T-1', 'tenant-a'],
        ['T-2', 'tenant-a'],
        ['T-1', 'tenant-b'],
      ] as const) {
        recordDirectCliTaskUsage({
          missionId: MISSION,
          taskId,
          event: 'record_evidence',
          actorId: 'codex-implementer',
          state: { tier: 'confidential', tenant_slug: tenant },
          collector: new MetricsCollector(),
        });
      }
      const ledger = (tenant: string) =>
        path.join(
          tmpRoot,
          'active/shared/runtime/usage-ledger/confidential',
          tenant,
          'resource-usage.jsonl'
        );
      expect(fs.readFileSync(ledger('tenant-a'), 'utf8').trim().split('\n')).toHaveLength(2);
      expect(fs.existsSync(path.join(tmpRoot, 'work', 'metrics', 'resource-usage.jsonl'))).toBe(
        false
      );

      const stats = mod.collectMissionExecutionStats(MISSION);
      expect(stats.resource_usage).toMatchObject({
        entries: 2,
        cost_usd: 0,
        cost_complete: false,
        unknown_cost_entries: 2,
      });
      expect(stats.usage_unrecorded).toBe(false);
    });

    it("counts a tenant mission's partitioned execution metrics, never another tenant's", async () => {
      removeUsageFixtures();
      completeTasks();
      const statePath = path.join(missionDir, 'mission-state.json');
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      fs.writeFileSync(
        statePath,
        JSON.stringify({ ...state, tier: 'confidential', tenant_slug: 'tenant-a' })
      );
      const { MetricsCollector } = await import('../analysis/metrics.js');
      const collector = new MetricsCollector();
      const call = (tokens: number, scope?: { tier: 'confidential'; tenant_slug: string }) =>
        collector.record('anthropic-sdk', 1, 'success', {
          mission_id: MISSION,
          model: 'claude-fable-5',
          usage: { prompt_tokens: tokens, completion_tokens: 0 },
          cost_usd: 0,
          ...(scope ? { scope } : {}),
        });
      call(10, { tier: 'confidential', tenant_slug: 'tenant-a' });
      call(20); // unscoped, attributed by mission id only (system partition)
      // Same tenant, another tier: still this mission's spend.
      collector.record('anthropic-sdk', 1, 'success', {
        mission_id: MISSION,
        model: 'claude-fable-5',
        usage: { prompt_tokens: 5, completion_tokens: 0 },
        cost_usd: 0,
        scope: { tier: 'personal', tenant_slug: 'tenant-a' },
      });
      call(400, { tier: 'confidential', tenant_slug: 'tenant-b' });
      const partition = (tenant: string) =>
        path.join(
          tmpRoot,
          'active/shared/runtime/execution-metrics/confidential',
          tenant,
          'execution-metrics.jsonl'
        );
      expect(fs.readFileSync(partition('tenant-a'), 'utf8')).toContain(MISSION);
      expect(fs.readFileSync(partition('tenant-b'), 'utf8')).toContain(MISSION);

      const stats = mod.collectMissionExecutionStats(MISSION);
      expect(stats.token_usage).toMatchObject({ prompt_tokens: 35, entries: 3 });
    });
  });

  it('does not flag a closing burst for a short mission', () => {
    const base = Date.parse('2026-10-06T10:00:00.000Z');
    fs.writeFileSync(
      path.join(missionDir, 'execution-ledger.jsonl'),
      [
        {
          ts: new Date(base + 60_000).toISOString(),
          event_type: 'evidence_recorded',
          task_id: 'T-1',
          payload: {},
        },
        {
          ts: new Date(base + 240_000).toISOString(),
          event_type: 'evidence_recorded',
          task_id: 'T-2',
          payload: {},
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n'
    );
    const stats = mod.collectMissionExecutionStats(MISSION);
    expect(stats.evidence_timing.events).toBe(2);
    expect(stats.evidence_timing.densest_window_share).toBe(1);
    // 2 events is too few to call it bookkeeping collapse, and the mission's
    // own duration is unknown (no history) — no burst flag.
    expect(stats.evidence_timing.closing_burst).toBe(false);
    expect(stats.evidence_timing.edited_after_record).toEqual([]);
  });

  it('does not derive lifecycle stats from a schema-invalid mission state', () => {
    fs.writeFileSync(
      path.join(missionDir, 'mission-state.json'),
      JSON.stringify({
        mission_id: MISSION,
        context: {
          goal_reconciliation_round: 99,
          mission_finish_gate_last_reason: 'must not be reported',
        },
      })
    );

    const stats = mod.collectMissionExecutionStats(MISSION);

    expect(stats.goal_reconciliation_rounds).toBe(0);
    expect(stats.finish_gate_failures).toEqual([]);
  });

  it('fails closed when mission task or ticket manifest roots are malformed', () => {
    fs.writeFileSync(path.join(missionDir, 'NEXT_TASKS.json'), JSON.stringify({ tasks: [] }));
    fs.writeFileSync(
      path.join(missionDir, 'coordination', 'tickets', 'dispatch-manifest.json'),
      JSON.stringify({ mission_id: MISSION, records: 'invalid' })
    );

    const stats = mod.collectMissionExecutionStats(MISSION);

    expect(stats.task_total).toBe(0);
    expect(stats.tasks_by_role).toEqual({});
    expect(stats.ticket_failures).toEqual([]);
  });

  it('skips malformed JSONL records and does not count non-object events', () => {
    fs.writeFileSync(
      path.join(missionDir, 'coordination', 'events', 'task-events.jsonl'),
      [
        JSON.stringify([]),
        JSON.stringify(null),
        JSON.stringify({ decision: 'best_of_judged', payload: [] }),
        '{broken json',
      ].join('\n') + '\n'
    );

    const stats = mod.collectMissionExecutionStats(MISSION);
    expect(stats.best_of_judgements).toBe(1);
    expect(stats.rework_events).toBe(0);
    expect(stats.clarifications).toBe(0);
  });

  it('does not read symlinked mission telemetry into the retrospective', () => {
    const taskEventsPath = path.join(missionDir, 'coordination', 'events', 'task-events.jsonl');
    const externalEventsPath = path.join(tmpRoot, 'external-task-events.jsonl');
    fs.writeFileSync(
      externalEventsPath,
      JSON.stringify({ decision: 'best_of_judged', payload: {} }) + '\n'
    );
    fs.unlinkSync(taskEventsPath);
    fs.symlinkSync(externalEventsPath, taskEventsPath, 'file');

    try {
      const stats = mod.collectMissionExecutionStats(MISSION);
      expect(stats.best_of_judgements).toBe(0);
      expect(fs.existsSync(externalEventsPath)).toBe(true);
    } finally {
      fs.unlinkSync(taskEventsPath);
    }
  });

  it('fails closed when the process improvement queue is a symlink', () => {
    const queuePath = mod.processImprovementQueuePath();
    const externalQueuePath = path.join(tmpRoot, 'external-process-improvements.jsonl');
    fs.mkdirSync(path.dirname(queuePath), { recursive: true });
    fs.writeFileSync(externalQueuePath, '');
    fs.symlinkSync(externalQueuePath, queuePath, 'file');

    try {
      expect(() => mod.listProcessImprovementProposals()).toThrow('[RESOURCE_PATH_SYMLINK]');
    } finally {
      fs.unlinkSync(queuePath);
      fs.unlinkSync(externalQueuePath);
    }
  });

  it('queues LLM proposals for operator ratification and notifies', async () => {
    backendPrompt.mockResolvedValue(
      JSON.stringify({
        proposals: [
          {
            kind: 'team_composition',
            target: 'team-blueprint',
            proposal: 'qa ロールを既定でスタッフィングする',
            rationale: 'ticket_failures に qa の agent_id 欠如が記録されている',
            evidence: ['ticket_failures[0]'],
          },
        ],
      })
    );
    const result = await mod.runMissionRetrospective(MISSION);
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].status).toBe('proposed');
    expect(fs.existsSync(result.report_path)).toBe(true);
    expect(fs.readFileSync(result.report_path, 'utf8')).toContain('qa ロールを既定で');

    const queued = mod.listProcessImprovementProposals();
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe('team_composition');
    expect(queued[0].mission_id).toBe(MISSION);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe('question');
    // the prompt is grounded in the deterministic stats
    expect(String(backendPrompt.mock.calls[0][0])).toContain('EXECUTION STATS');
    expect(String(backendPrompt.mock.calls[0][0])).toContain('goal_reconciliation_rounds');
  });

  it('rejects malformed LLM proposal shapes and malformed queued records', async () => {
    backendPrompt.mockResolvedValue(
      JSON.stringify({
        proposals: [
          [],
          { proposal: 42 },
          { proposal: 'valid', kind: 'unknown', evidence: ['ok'] },
          { proposal: 'valid', kind: 'tooling', evidence: ['ok'] },
        ],
      })
    );
    const result = await mod.runMissionRetrospective(MISSION);
    expect(result.proposals).toHaveLength(1);

    const queuePath = mod.processImprovementQueuePath();
    fs.mkdirSync(path.dirname(queuePath), { recursive: true });
    fs.appendFileSync(queuePath, `${JSON.stringify([])}\n${JSON.stringify({ proposal: 'bad' })}\n`);
    expect(mod.listProcessImprovementProposals()).toHaveLength(1);
    expect(mod.normalizeProcessImprovementProposal([])).toBeUndefined();
  });

  it('D8: queues proposals on the MemoryCandidate queue with the mission scope', async () => {
    backendPrompt.mockResolvedValue(
      JSON.stringify({
        proposals: [{ kind: 'tooling', target: 'queue', proposal: 'one queue', evidence: ['x'] }],
      })
    );
    const result = await mod.runMissionRetrospective(MISSION);
    const queue = await import('../knowledge/memory-promotion-queue.js');
    const rows = queue
      .listMemoryPromotionCandidates()
      .filter((row) => row.origin?.record_kind === 'process_improvement');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      candidate_id: result.proposals[0].proposal_id,
      kind: 'process_improvement',
      status: 'queued',
      scope: { tier: 'public', mission_id: MISSION },
    });
    // The legacy shared queue is never written again.
    expect(fs.existsSync(mod.processImprovementQueuePath())).toBe(false);
  });

  it('D8: migrates pending legacy proposals with their mission scope and reports the rest', () => {
    const queuePath = mod.processImprovementQueuePath();
    fs.mkdirSync(path.dirname(queuePath), { recursive: true });
    const legacy = (proposal_id: string, mission_id: string, status: string) => ({
      $schema: 'https://example.invalid/proposal.json',
      proposal_id,
      mission_id,
      kind: 'tooling',
      target: 'queue',
      proposal: `proposal ${proposal_id}`,
      rationale: 'legacy',
      evidence: [],
      status,
      created_at: '2026-11-01T00:00:00.000Z',
    });
    const legacyText = [
      legacy('PIP-LEGACY01', MISSION, 'proposed'),
      legacy('PIP-LEGACY02', MISSION, 'applied'),
      legacy('PIP-LEGACY03', 'MSN-DOES-NOT-EXIST', 'proposed'),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n');
    fs.writeFileSync(queuePath, `${legacyText}\n`);

    expect(() => mod.decideProcessImprovementProposal('PIP-LEGACY01', 'approved')).toThrow(
      'PROCESS_IMPROVEMENT_NOT_ON_QUEUE'
    );
    const dryRun = mod.migrateLegacyProcessImprovementProposals();
    expect(dryRun.imported.map((entry) => entry.proposal_id)).toEqual(['PIP-LEGACY01']);
    expect(dryRun.left_as_history).toEqual(['PIP-LEGACY02']);
    expect(dryRun.unresolved).toEqual([
      expect.objectContaining({ proposal_id: 'PIP-LEGACY03', mission_id: 'MSN-DOES-NOT-EXIST' }),
    ]);

    const applied = mod.migrateLegacyProcessImprovementProposals({ apply: true });
    expect(applied.imported).toHaveLength(1);
    expect(mod.migrateLegacyProcessImprovementProposals().already_on_queue).toEqual([
      'PIP-LEGACY01',
    ]);
    expect(mod.decideProcessImprovementProposal('PIP-LEGACY01', 'approved').status).toBe(
      'approved'
    );
    // The legacy store stays read-only.
    expect(fs.readFileSync(queuePath, 'utf8')).toBe(`${legacyText}\n`);
    const statuses = Object.fromEntries(
      mod.listProcessImprovementProposals().map((entry) => [entry.proposal_id, entry.status])
    );
    expect(statuses).toEqual({
      'PIP-LEGACY01': 'approved',
      'PIP-LEGACY02': 'applied',
      'PIP-LEGACY03': 'proposed',
    });
  });

  it('does not promote dangerous LLM proposal responses', async () => {
    backendPrompt.mockResolvedValue(
      '{"proposals":[{"kind":"tooling","proposal":"unsafe"}],"meta":{"__proto__":{}}}'
    );
    const result = await mod.runMissionRetrospective(MISSION);
    expect(result.proposals).toHaveLength(0);
  });

  it('records agent×role outcomes into the performance index and adjusts selection scores', async () => {
    // add outcomes to the dispatch manifest fixture
    fs.mkdirSync(path.join(missionDir, 'evidence'), { recursive: true });
    fs.writeFileSync(
      path.join(missionDir, 'evidence', 'workitem-dispatch-manifest.json'),
      JSON.stringify({
        // The manifest is validated against its schema now, which requires
        // mission_id — without it the retrospective records no outcomes.
        mission_id: MISSION,
        records: Array.from({ length: 8 }, (_, index) => ({
          item_id: `witem-${index}`,
          team_role: 'implementer',
          assignee_peer_id: 'implementation-architect',
          provider: 'openai',
          model_id: 'gpt-5.6-luna',
          ...(index !== 6 ? { model_id_source: 'provider_reported' } : {}),
          ...(index === 7 ? { model_evaluation_excluded: 'clarification' } : {}),
          work_item_status_after: index < 5 ? 'done' : 'blocked',
        })),
      })
    );
    backendName.value = 'stub';
    await mod.runMissionRetrospective(MISSION);

    const perf = await import('../agent/agent-performance-index.js');
    perf.resetAgentPerformanceIndexCache();
    const record = perf.getAgentRolePerformance('implementation-architect', 'implementer');
    expect(record).toBeTruthy();
    expect(record!.samples).toBe(8);
    expect(record!.success).toBe(5);
    // 5/6 ≈ 0.83 → positive bounded bonus
    const bonus = perf.performanceScoreAdjustment('implementation-architect', 'implementer');
    expect(bonus).toBeGreaterThan(0);
    expect(bonus).toBeLessThanOrEqual(8);
    // below min samples → neutral
    expect(perf.performanceScoreAdjustment('unknown-agent', 'implementer')).toBe(0);

    const modelPerf = await import('../reasoning/model-performance-index.js');
    modelPerf.resetModelPerformanceIndexCache();
    const scope = { tier: 'public' } as const;
    expect(
      modelPerf.getModelRolePerformance('openai:gpt-5.6-luna', 'implementer', scope)
    ).toMatchObject({
      samples: 6,
      success: 5,
      blocked: 1,
    });
    expect(
      modelPerf.modelPerformanceScoreAdjustment('openai:gpt-5.6-luna', 'implementer', scope)
    ).toBeGreaterThan(0);
  });

  it('proposal lifecycle: approve → apply issues a work order; reject blocks apply', async () => {
    backendPrompt.mockResolvedValue(
      JSON.stringify({
        proposals: [
          {
            kind: 'workflow_rule',
            target: 'wf',
            proposal: 'ルールAを追加',
            rationale: 'r',
            evidence: [],
          },
          {
            kind: 'tooling',
            target: 'tool',
            proposal: 'ツールBを直す',
            rationale: 'r',
            evidence: [],
          },
        ],
      })
    );
    const result = await mod.runMissionRetrospective(MISSION);
    const [first, second] = result.proposals;

    const approved = mod.decideProcessImprovementProposal(first.proposal_id, 'approved');
    expect(approved.status).toBe('approved');
    const applied = mod.applyProcessImprovementProposal(first.proposal_id);
    expect(applied.proposal.status).toBe('applied');
    expect(fs.existsSync(applied.work_order_path)).toBe(true);
    expect(fs.readFileSync(applied.work_order_path, 'utf8')).toContain('ルールAを追加');

    const rejected = mod.decideProcessImprovementProposal(second.proposal_id, 'rejected');
    expect(rejected.status).toBe('rejected');
    expect(() => mod.applyProcessImprovementProposal(second.proposal_id)).toThrow(/approve/);

    const statuses = mod
      .listProcessImprovementProposals()
      .map((entry) => entry.status)
      .sort();
    expect(statuses).toEqual(['applied', 'rejected']);
  });

  it('degrades gracefully on stub backend: stats-only report, no proposals, no noise', async () => {
    backendName.value = 'stub';
    const result = await mod.runMissionRetrospective(MISSION);
    expect(result.proposals).toHaveLength(0);
    expect(backendPrompt).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(fs.readFileSync(result.report_path, 'utf8')).toContain('stub backend');
  });

  it('never overwrites the hand-written evidence/retrospective.md deliverable', async () => {
    backendName.value = 'stub';
    const handWrittenPath = path.join(missionDir, 'evidence', 'retrospective.md');
    const handWritten = Buffer.from('# Retrospective\n\nRecorded via record-evidence.\n', 'utf8');
    fs.writeFileSync(handWrittenPath, handWritten);

    const result = await mod.runMissionRetrospective(MISSION);

    expect(fs.readFileSync(handWrittenPath).equals(handWritten)).toBe(true);
    expect(result.report_path).toBe(path.join(missionDir, 'evidence', 'retrospective-stats.md'));
    expect(fs.readFileSync(result.report_path, 'utf8')).toContain(
      `# Mission Retrospective — ${MISSION}`
    );
    expect(fs.existsSync(path.join(missionDir, 'evidence', 'retrospective.json'))).toBe(true);
  });

  it('writes generated files only to paths no workflow template declares as a deliverable', () => {
    const catalog: unknown = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), 'knowledge/product/governance/mission-workflow-catalog.json'),
        'utf8'
      )
    );
    const deliverables = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'deliverable' && typeof value === 'string') deliverables.add(value);
        else walk(value);
      }
    };
    walk(catalog);
    expect(deliverables.has('evidence/retrospective.md')).toBe(true);
    for (const generated of [mod.RETROSPECTIVE_STATS_REPORT, 'evidence/retrospective.json']) {
      expect(deliverables.has(generated)).toBe(false);
    }
  });

  it('keeps phase pipelines from writing the deliverable a non-deterministic phase records', () => {
    // A judgment / review / approval phase's deliverable is authored by the
    // team and recorded via record-evidence. The phase's pipeline_ref template
    // may read evidence, but must not target that deliverable path (in its
    // context or steps) — a pipeline write would truncate the recorded file or
    // satisfy the task with boilerplate. Deterministic phases are the
    // pipeline's own output and are exempt.
    const repoRoot = process.cwd();
    const catalog: unknown = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'knowledge/product/governance/mission-workflow-catalog.json'),
        'utf8'
      )
    );
    type Phase = { id?: string; kind?: string; pipeline_ref?: string; default_tasks?: unknown };
    const phases: Phase[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      if (typeof record.pipeline_ref === 'string') phases.push(record as Phase);
      Object.values(record).forEach(walk);
    };
    walk(catalog);

    const violations: string[] = [];
    let checked = 0;
    for (const phase of phases) {
      if (phase.kind === 'deterministic' || !phase.pipeline_ref) continue;
      const templatePath = path.join(repoRoot, phase.pipeline_ref);
      if (!fs.existsSync(templatePath)) continue;
      const template = JSON.parse(fs.readFileSync(templatePath, 'utf8')) as Record<string, unknown>;
      const writable = JSON.stringify({ context: template.context, steps: template.steps });
      const tasks = Array.isArray(phase.default_tasks) ? phase.default_tasks : [];
      for (const task of tasks as Array<{ deliverable?: unknown }>) {
        if (typeof task.deliverable !== 'string') continue;
        checked += 1;
        const fileName = task.deliverable.replace(/^evidence\//u, '');
        const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        if (new RegExp(`(?:evidence|\\}\\})/${escaped}(?![\\w.-])`, 'u').test(writable)) {
          violations.push(
            `${phase.id} (${phase.kind}) → ${phase.pipeline_ref}: ${task.deliverable}`
          );
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('does not create evidence/retrospective.md when no deliverable was recorded', async () => {
    backendName.value = 'stub';
    const result = await mod.runMissionRetrospective(MISSION);
    expect(path.basename(result.report_path)).toBe('retrospective-stats.md');
    expect(fs.existsSync(path.join(missionDir, 'evidence', 'retrospective.md'))).toBe(false);
  });
});
