import type { MissionStatusView, MissionSummary } from '@agent/core/mission/mission-read-model';
import * as providerEgress from '@agent/core/provider/provider-egress-gate';
import { missionLifecycleService } from '@agent/core/mission/mission-lifecycle-service';
import AjvModule from 'ajv';
import * as addFormatsModule from 'ajv-formats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@agent/core';
import {
  pathResolver,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
  saveProjectRecord,
  saveProjectTrackRecord,
} from '@agent/core';
import * as killSwitch from '@agent/core/governance/kill-switch';
import * as providerDiscovery from '@agent/core/provider/provider-discovery';
import * as orchestratorSession from '@agent/core/mission/orchestrator-session';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import {
  assertCanGrantMissionAuthority,
  extractMissionControllerPositionalArgs,
  extractMissionStartCreateOptionsFromArgv,
  extractProjectRelationshipOptionsFromArgv,
  buildHelpText,
  formatPurgeCandidateTable,
  handoffMission,
  main,
  resolveMissionStartCreateInputFromArgv,
  resolveMissionTicketDispatchOptionsFromArgv,
  resolveMissionWorkItemDispatchOptionsFromArgv,
  shouldSkipReasoningBootstrap,
  missionReasoningInitialization,
  validateMissionStartCreateInput,
} from './mission_controller.js';
import { buildOrganizationDiscoveryReport } from './refactor/mission-organization-commands.js';
import * as missionControllerRouter from './refactor/mission-controller-router.js';
import type { MissionControllerRoutingContext } from './refactor/mission-controller-router.js';

const Ajv = (AjvModule as any).default ?? AjvModule;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

async function captureMissionControllerOutput(): Promise<string> {
  const output: unknown[] = [];
  await main(undefined, (value) => output.push(value));
  return output.map(String).join('\n');
}

function cleanupAutoTrackFixture(): void {
  safeRmSync(pathResolver.shared('runtime/projects/PRJ-TEST-AUTO-TRACK.json'), {
    force: true,
  });
  safeRmSync(pathResolver.shared('runtime/project-tracks/TRK-TEST-AUTO-TRACK.json'), {
    force: true,
  });
}

function cleanupScopeTrackFixture(): void {
  safeRmSync(pathResolver.shared('runtime/projects/PRJ-TEST-SCOPE-TRACK.json'), {
    force: true,
  });
  safeRmSync(pathResolver.shared('runtime/project-tracks/TRK-TEST-SCOPE-TRACK.json'), {
    force: true,
  });
}

function cleanupPublicTenantFixture(): void {
  safeRmSync(pathResolver.shared('runtime/projects/PRJ-TEST-PUBLIC-TENANT.json'), {
    force: true,
  });
}

// Mission → project links must name a registered project (PROJECT_LINK_INVALID).
const LINK_TEST_PROJECT_IDS = [
  'PRJ-TEST-INTENT-DRY',
  'PRJ-TEST-INTENT-LOW',
  'PRJ-TEST-INTENT-CONFIRMED',
  'PRJ-3',
];

function registerLinkTestProject(projectId: string): void {
  saveProjectRecord({
    project_id: projectId,
    name: projectId,
    summary: 'Registered so mission links validate.',
    status: 'active',
    tier: 'public',
  });
}

function cleanupLinkTestProjects(): void {
  for (const projectId of LINK_TEST_PROJECT_IDS) {
    safeRmSync(pathResolver.shared(`runtime/projects/${projectId}.json`), { force: true });
  }
}

function withProjectMissionController<T>(run: () => T): T {
  return withExecutionContext('mission_controller', run, 'ecosystem_architect');
}

function withProjectMissionControllerAsync<T>(run: () => Promise<T> | T): Promise<T> {
  return withExecutionContextAsync('mission_controller', run, 'ecosystem_architect');
}

describe('mission_controller argument parsing', () => {
  beforeEach(cleanupAutoTrackFixture);
  afterEach(() => {
    cleanupAutoTrackFixture();
    cleanupScopeTrackFixture();
    cleanupPublicTenantFixture();
    cleanupLinkTestProjects();
  });

  it('reads provider observations without probing or populating caches during status', async () => {
    const monitor = vi
      .spyOn(killSwitch.killSwitch, 'startMonitor')
      .mockImplementation(() => undefined);
    const discover = vi.spyOn(providerDiscovery, 'discoverProviders').mockImplementation(() => {
      throw new Error('Read-only status must not probe providers');
    });
    const peek = vi
      .spyOn(providerDiscovery, 'peekProviderDiscovery')
      .mockReturnValue({ providers: [], source: 'unavailable' });
    const previousRefresh = process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH;
    process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH = '0';
    const output: unknown[] = [];
    try {
      await main(['status', 'MSN-READ-ONLY-MISSING'], (value) => output.push(value));
      expect(peek).toHaveBeenCalledOnce();
      expect(discover).not.toHaveBeenCalled();
      expect(output.map(String).join('\n')).toContain('current readiness was not probed');
    } finally {
      monitor.mockRestore();
      discover.mockRestore();
      peek.mockRestore();
      if (previousRefresh === undefined) delete process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH;
      else process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH = previousRefresh;
    }
  });

  it('reports current scoped permission separately from cached health for an existing mission', async () => {
    const monitor = vi
      .spyOn(killSwitch.killSwitch, 'startMonitor')
      .mockImplementation(() => undefined);
    const discover = vi.spyOn(providerDiscovery, 'discoverProviders').mockImplementation(() => {
      throw new Error('Must not probe');
    });
    const peek = vi
      .spyOn(providerDiscovery, 'peekProviderDiscovery')
      .mockReturnValue({ providers: [], source: 'unavailable' });
    const statusView = {
      state: {
        mission_id: 'MSN-READ-ONLY-EXISTING',
        status: 'active',
        tier: 'confidential',
        tenant_slug: 'synthetic-status',
        org_role: 'worker',
        confidence_score: 1,
        priority: 1,
        execution_mode: 'local',
        git: { branch: 'test', latest_commit: '12345678', checkpoints: [] },
        history: [],
      },
      missionPath: null,
      nextAction: 'Inspect recorded outcomes',
      recentHistory: [],
      flow: {
        completion: { structural: 'satisfied' },
        runtime: { state: 'unknown', reason: 'Not probed' },
      },
    } as MissionStatusView;
    function statusFixture(id: string): MissionStatusView | null;
    function statusFixture(id?: undefined): MissionSummary[];
    function statusFixture(id?: string): MissionStatusView | MissionSummary[] | null {
      return id ? statusView : [];
    }
    const status = vi.spyOn(missionLifecycleService, 'status').mockImplementation(statusFixture);
    const permission = vi
      .spyOn(providerEgress, 'describeProviderTierAvailability')
      .mockImplementation(() => {
        throw new Error('Synthetic unavailable policy');
      });
    const previous = process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH;
    process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH = '0';
    try {
      const output: unknown[] = [];
      await main(['status', 'MSN-READ-ONLY-EXISTING'], (value) => output.push(value));
      expect(permission).toHaveBeenCalledWith({ tenant_slug: 'synthetic-status' });
      expect(output.map(String).join('\n')).toContain('permission unverified');
      expect(output.map(String).join('\n')).toContain('not proof of model execution');
      expect(discover).not.toHaveBeenCalled();

      output.length = 0;
      peek.mockClear();
      const scoped = ['status', 'MSN-READ-ONLY-EXISTING', '--json', '--tenant-slug'];
      await main([...scoped, 'synthetic-status'], (value) => output.push(value));
      expect(output).toEqual([
        expect.objectContaining({
          mission_id: 'MSN-READ-ONLY-EXISTING',
          tenant_slug: 'synthetic-status',
          status: 'active',
          next_action: 'Inspect recorded outcomes',
        }),
      ]);
      expect(peek).not.toHaveBeenCalled();
      output.length = 0;
      await expect(
        main([...scoped, 'different-tenant'], (value) => output.push(value))
      ).rejects.toMatchObject({
        details: { code: 'MISSION_STATUS_NOT_FOUND', category: 'not_found' },
      });
      expect(output).toEqual([]);
      expect(peek).not.toHaveBeenCalled();
    } finally {
      monitor.mockRestore();
      discover.mockRestore();
      peek.mockRestore();
      status.mockRestore();
      permission.mockRestore();
      if (previous === undefined) delete process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH;
      else process.env.KYBERION_PROVIDER_DISCOVERY_REFRESH = previous;
    }
  });

  it('skips bootstrap for deterministic lifecycle and journal actions', () => {
    // record-task/record-evidence never delegate: skipping their ~3s CLI
    // probe cost keeps per-task worker spawns cheap. Model-running and unknown
    // actions still initialize, so delegation never silently uses the stub.
    expect(shouldSkipReasoningBootstrap('record-task')).toBe(true);
    expect(shouldSkipReasoningBootstrap('record-evidence')).toBe(true);
    expect(shouldSkipReasoningBootstrap('review-task')).toBe(true);
    expect(shouldSkipReasoningBootstrap('help')).toBe(true);
    expect(shouldSkipReasoningBootstrap('list')).toBe(true);
    // Creation/activation record existing agreed intent; model execution and
    // delegation must remain behind the later model-requiring verbs.
    for (const lifecycle of ['create', 'start', 'kickoff'])
      expect(shouldSkipReasoningBootstrap(lifecycle)).toBe(true);
    // R03c: lifecycle verbs are deterministic journal/state transitions.
    // distill's only model stage shells out through the egress-gated profile
    // path (never the in-process backend chain), so none of them consume
    // tenant task credentials — and installing reasoning backends under a
    // persisted tenant scope without a claim would fail closed before the
    // verb even ran.
    for (const lifecycle of ['verify', 'distill', 'finish', 'review-worker-output'])
      expect(shouldSkipReasoningBootstrap(lifecycle)).toBe(true);
    expect(shouldSkipReasoningBootstrap('dispatch-workitems')).toBe(false);
    for (const dispatch of ['dispatch-workitems', 'dispatch-tickets'])
      expect(missionReasoningInitialization(dispatch)).toBe('host');
    expect(missionReasoningInitialization('create')).toBe('none');
    expect(missionReasoningInitialization('finish')).toBe('none');
    // Deterministic memory mutations never need a model; promote keeps an
    // optional LLM contradiction check and degrades to the stub chain unbound.
    for (const memory of ['memory-approve', 'memory-reject'])
      expect(missionReasoningInitialization(memory)).toBe('none');
    for (const memory of ['memory-promote', 'memory-promote-pending'])
      expect(missionReasoningInitialization(memory)).toBe('degrading');
    for (const readOnly of [
      'status',
      'outbox',
      'organization-catalogs',
      'organization-profiles',
      'organization-profile',
      'organization-discovery',
      'memory-queue',
      'memory-review',
    ]) {
      expect(shouldSkipReasoningBootstrap(readOnly)).toBe(true);
    }
    expect(shouldSkipReasoningBootstrap(undefined)).toBe(false);
    expect(shouldSkipReasoningBootstrap('--')).toBe(false);
  });

  it('removes project traceability flags and their values from positional arguments', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-1',
      'confidential',
      'default',
      'development',
      'vision-ref',
      'persona',
      '{}',
      '--project-id',
      'PROJ-1',
      '--project-path',
      'projects/sample',
      '--project-relationship',
      'supports',
      '--affected-artifacts',
      'a.md,b.md',
      '--gate-impact',
      'review_required',
      '--traceability-refs',
      'ADR-1,TEST-9',
      '--project-note',
      'linked mission',
      '--refresh',
    ]);

    expect(positionalArgs).toEqual([
      'start',
      'MSN-1',
      'confidential',
      'default',
      'development',
      'vision-ref',
      'persona',
      '{}',
    ]);
  });

  it('removes boolean execution flags without disturbing positional arguments', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'finish',
      'MSN-2',
      '--seal',
      '--execute',
    ]);

    expect(positionalArgs).toEqual(['finish', 'MSN-2']);
  });

  it('treats --dry-run as a boolean flag instead of a positional argument', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-2B',
      '--dry-run',
    ]);

    expect(positionalArgs).toEqual(['start', 'MSN-2B']);
  });

  it('treats --help and -h as boolean flags instead of positional arguments', () => {
    const longHelpArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-HELP',
      '--help',
    ]);
    const shortHelpArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-HELP',
      '-h',
    ]);

    expect(longHelpArgs).toEqual(['create', 'MSN-HELP']);
    expect(shortHelpArgs).toEqual(['create', 'MSN-HELP']);
  });

  it('treats checkpoint --mission-id as a named option instead of a positional argument', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'checkpoint',
      '--mission-id',
      'MSN-2C',
      'step-1',
      'Progress note',
    ]);

    expect(positionalArgs).toEqual(['checkpoint', 'step-1', 'Progress note']);
  });

  it('treats record-evidence metadata options as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'record-evidence',
      'MSN-2D',
      'review',
      'Evidence recorded',
      '--team-role',
      'reviewer',
      '--actor-id',
      'implementation-architect',
      '--actor-type',
      'agent',
      '--evidence',
      'evidence/report.json,evidence/screenshot.png',
      '--knowledge-used',
      'knowledge/public/lesson.md',
    ]);

    expect(positionalArgs).toEqual(['record-evidence', 'MSN-2D', 'review', 'Evidence recorded']);
  });

  it('treats reconcile-work manifest and dry-run options as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'reconcile-work',
      'MSN-2E',
      '--manifest',
      'active/shared/tmp/reconciliation.json',
      '--dry-run',
    ]);

    expect(positionalArgs).toEqual(['reconcile-work', 'MSN-2E']);
  });

  it('treats memory queue control options as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'memory-promote',
      'MEM-123',
      '--execution-role',
      'chronos_gateway',
      '--note',
      'operator approved',
      '--supersedes',
      'knowledge/public/common/wisdom/generated/OLD.md',
    ]);

    expect(positionalArgs).toEqual(['memory-promote', 'MEM-123']);
  });

  it('treats memory review selectors as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'memory-review',
      'MEM-123',
      '--tenant-slug',
      'acme-corp',
      '--json',
    ]);

    expect(positionalArgs).toEqual(['memory-review', 'MEM-123']);
  });

  it('treats memory bulk promotion flags as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'memory-promote-pending',
      '--execution-role',
      'mission_controller',
      '--note',
      'batch approval',
      '--supersedes',
      'knowledge/public/common/patterns/generated/OLD.md',
      '--dry-run',
    ]);

    expect(positionalArgs).toEqual(['memory-promote-pending']);
  });

  it('extracts project relationship options into a normalized relationship payload', () => {
    const relationships = extractProjectRelationshipOptionsFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-3',
      '--project-id',
      'PROJ-9',
      '--project-path',
      'projects/os-sample',
      '--project-relationship',
      'governs',
      '--affected-artifacts',
      '04_control/mission-ledger.md,04_control/mission-ledger.json',
      '--gate-impact',
      'blocking',
      '--traceability-refs',
      'ADR-9,TEST-22',
      '--project-note',
      'critical governance linkage',
    ]);

    expect(relationships).toEqual({
      project: {
        relationship_type: 'governs',
        project_id: 'PROJ-9',
        project_path: 'projects/os-sample',
        affected_artifacts: ['04_control/mission-ledger.md', '04_control/mission-ledger.json'],
        gate_impact: 'blocking',
        traceability_refs: ['ADR-9', 'TEST-22'],
        note: 'critical governance linkage',
      },
    });
  });

  it('returns an empty relationship object when no project flags are present', () => {
    const relationships = extractProjectRelationshipOptionsFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'status',
      'MSN-4',
    ]);

    expect(relationships).toEqual({});
  });

  it('prefers the canonical Org Role flag and accepts the legacy alias', () => {
    const base = ['node', 'dist/scripts/mission_controller.js', 'start', 'MSN-5'];
    const legacy = [...base, '--persona', 'worker'];
    expect(extractMissionStartCreateOptionsFromArgv(legacy).persona).toBe('worker');
    expect(
      extractMissionStartCreateOptionsFromArgv([...legacy, '--org-role', 'product_manager']).persona
    ).toBe('product_manager');
  });

  it('treats --relationships as a named option instead of a positional argument', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-5',
      '--relationships',
      '{"project":{"project_id":"PRJ-1","project_path":"projects/sample","relationship_type":"belongs_to"}}',
      '--org-role',
      'Ecosystem Architect',
    ]);

    expect(positionalArgs).toEqual(['start', 'MSN-5']);
  });

  it('starts kill-switch monitoring from the mission controller entrypoint', async () => {
    const startSpy = vi.spyOn(killSwitch.killSwitch, 'startMonitor');
    const routerSpy = vi
      .spyOn(missionControllerRouter, 'runMissionControllerAction')
      .mockResolvedValue(undefined as any);
    const originalArgv = process.argv.slice();
    process.argv = ['node', 'dist/scripts/mission_controller.js', 'help'];

    try {
      await main();
      expect(startSpy).toHaveBeenCalled();
      expect(routerSpy).toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      startSpy.mockRestore();
      routerSpy.mockRestore();
    }
  });

  it('prepares tenant dispatch before claim without constructing a credential-dependent backend', async () => {
    const bootstrap = await import('@agent/core/reasoning/reasoning-bootstrap');
    const { credentialBindingReadiness } = await import('@agent/core/secret/secret-guard');
    const install = vi.spyOn(bootstrap, 'installReasoningBackends').mockImplementation(() => {
      throw new Error('Dispatch host must not construct a backend before bindTask');
    });
    const prepare = vi.spyOn(bootstrap, 'prepareReasoningExecutionHost');
    const monitor = vi
      .spyOn(killSwitch.killSwitch, 'startMonitor')
      .mockImplementation(() => undefined);
    const router = vi
      .spyOn(missionControllerRouter, 'runMissionControllerAction')
      .mockImplementation(async () => {
        expect(credentialBindingReadiness().status).toBe('binding_required');
        return undefined as any;
      });
    vi.stubEnv('KYBERION_TENANT', 'alpha');
    vi.stubEnv('MISSION_ID', '');
    vi.stubEnv('KYBERION_TASK_ID', '');
    vi.stubEnv('MISSION_ROLE', 'mission_controller');
    vi.stubEnv('KYBERION_SECRET_RESOLVER_COMMAND', '');
    try {
      await main(['dispatch-workitems', 'MSN-SCOPE-HOST'], () => undefined);
      expect(prepare).toHaveBeenCalledOnce();
      expect(install).not.toHaveBeenCalled();
      expect(router).toHaveBeenCalledOnce();
    } finally {
      install.mockRestore();
      prepare.mockRestore();
      monitor.mockRestore();
      router.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('handles flag help before provider and kill-switch bootstrap', async () => {
    const startSpy = vi.spyOn(killSwitch.killSwitch, 'startMonitor');
    const routerSpy = vi
      .spyOn(missionControllerRouter, 'runMissionControllerAction')
      .mockResolvedValue(undefined as any);
    const originalArgv = process.argv.slice();
    process.argv = ['node', 'dist/scripts/mission_controller.js', 'dispatch-workitems', '--help'];

    try {
      await main();
      expect(startSpy).not.toHaveBeenCalled();
      expect(routerSpy).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      startSpy.mockRestore();
      routerSpy.mockRestore();
    }
  });

  it.each([{ flags: [] }, { flags: ['--machine-only'] }])(
    'previews a stored gate without evaluating it (%j)',
    async ({ flags }) => {
      const output: unknown[] = [];
      await main(
        [
          'gate-pass',
          'MSN-GATE-PREVIEW-MISSING',
          'EXECUTION_DONE',
          '--dry-run',
          '--json',
          ...flags,
        ],
        (value) => output.push(value)
      );
      expect(output).toHaveLength(1);
      expect(JSON.parse(String(output[0]))).toMatchObject({
        action: 'gate-pass',
        machine_only: flags.length > 0,
        input: { preflight: { ready: false, issues: [expect.stringContaining('not found')] } },
      });
    }
  );

  it('refuses to evaluate a later gate while alignment approval is pending', async () => {
    const id = 'MSN-GATE-ALIGNMENT-REQUIRED';
    await withProjectMissionControllerAsync(async () => {
      const missionDir = pathResolver.missionDir(id, 'public');
      const statePath = `${missionDir}/mission-state.json`;
      const state = {
        mission_id: id,
        tier: 'public',
        status: 'planned',
        execution_mode: 'local',
        priority: 1,
        org_role: 'worker',
        confidence_score: 1,
        git: { branch: 'main', start_commit: 'abc1234', latest_commit: 'abc1234', checkpoints: [] },
        history: [],
        process_template: {
          workflow_id: 'test-alignment',
          pattern: 'waterfall',
          phases: ['alignment', 'execution'],
          phase_specs: [
            {
              id: 'alignment',
              title: 'Alignment',
              kind: 'judgment',
              default_tasks: [],
              exit_gate: {
                id: 'ALIGNMENT_APPROVED',
                checks: [{ kind: 'evidence_exists', params: { path: 'evidence/alignment.json' } }],
              },
            },
            {
              id: 'execution',
              exit_gate: {
                id: 'EXECUTION_DONE',
                checks: [{ kind: 'human_override', params: { require_signature: true } }],
              },
            },
          ],
        },
      };
      safeMkdir(missionDir, { recursive: true });
      safeWriteFile(statePath, JSON.stringify(state));
      try {
        const preview: unknown[] = [];
        await main(['workflow-select', id], (value) => preview.push(value));
        expect(JSON.parse(String(preview[0]))).toMatchObject({
          machine_gate_preview: {
            source: 'planned_template',
            workflow_id: 'test-alignment',
            status: 'confirmation_required',
            blockers: [{ phase: 'execution', gate_id: 'EXECUTION_DONE', check: 'human_override' }],
          },
        });
        const args = ['gate-pass', id, 'EXECUTION_DONE'];
        const output: unknown[] = [];
        await main([...args, '--dry-run', '--json'], (value) => output.push(value));
        expect(JSON.parse(String(output[0]))).toMatchObject({
          input: {
            preflight: {
              ready: false,
              issues: [expect.stringContaining('[MISSION_ALIGNMENT_REQUIRED]')],
            },
          },
        });
        await expect(main(args)).rejects.toThrow('[MISSION_ALIGNMENT_REQUIRED]');
        await expect(main([...args, '--machine-only'])).rejects.toThrow(
          '[MISSION_ALIGNMENT_REQUIRED]'
        );
        expect(JSON.parse(safeReadFile(statePath, { encoding: 'utf8' }) as string)).toEqual(state);
      } finally {
        safeRmSync(missionDir, { recursive: true, force: true });
      }
    });
  });

  it('refuses an explicit tenant mismatch even on an active Mission gate', async () => {
    const id = 'MSN-GATE-TENANT-MISMATCH';
    const dir = pathResolver.missionDir(id, 'public');
    await withExecutionContextAsync(
      'mission_controller',
      async () => {
        safeMkdir(dir, { recursive: true });
        try {
          safeWriteFile(
            `${dir}/mission-state.json`,
            JSON.stringify({
              mission_id: id,
              tier: 'public',
              status: 'active',
              execution_mode: 'local',
              priority: 5,
              org_role: 'worker',
              confidence_score: 1,
              git: { branch: 'main', start_commit: 'abc', latest_commit: 'abc', checkpoints: [] },
              history: [],
            })
          );
          const args = ['gate-pass', id, 'EXECUTION_DONE', '--tenant-slug', 'tenant-other'];
          const output: unknown[] = [];
          await main([...args, '--dry-run', '--json'], (value) => output.push(value));
          expect(JSON.parse(String(output[0])).input.preflight.issues[0]).toContain(
            'MISSION_GATE_SCOPE_MISMATCH'
          );
          await expect(main(args)).rejects.toThrow('MISSION_GATE_SCOPE_MISMATCH');
        } finally {
          safeRmSync(dir, { recursive: true, force: true });
        }
      },
      'ecosystem_architect'
    );
  });

  it('keeps overlapping gate previews on their own output and flags', async () => {
    const route = missionControllerRouter.runMissionControllerAction;
    let enterFirst!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enterFirst = resolve;
    });
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const router = vi
      .spyOn(missionControllerRouter, 'runMissionControllerAction')
      .mockImplementation(async (context) => {
        if (context.arg1 === 'MSN-GATE-FIRST-MISSING') {
          enterFirst();
          await firstReleased;
        }
        await route(context);
      });
    const previousMissionId = process.env.MISSION_ID;
    const previousRole = process.env.MISSION_ROLE;
    delete process.env.MISSION_ROLE;
    const first: unknown[] = [];
    const second: unknown[] = [];
    const preview = ['EXECUTION_DONE', '--dry-run', '--json'];
    const firstRun = main(['gate-pass', 'MSN-GATE-FIRST-MISSING', ...preview], (value) =>
      first.push(value)
    );
    try {
      await firstEntered;
      await main(['gate-pass', 'MSN-GATE-SECOND-MISSING', ...preview, '--machine-only'], (value) =>
        second.push(value)
      );
    } finally {
      releaseFirst();
      try {
        await firstRun;
      } finally {
        router.mockRestore();
        const resultingRole = process.env.MISSION_ROLE;
        if (previousRole === undefined) delete process.env.MISSION_ROLE;
        else process.env.MISSION_ROLE = previousRole;
        expect(resultingRole).toBeUndefined();
      }
    }
    expect(process.env.MISSION_ID).toBe(previousMissionId);
    expect(first.map((row) => JSON.parse(String(row)))).toEqual([
      expect.objectContaining({ mission_id: 'MSN-GATE-FIRST-MISSING', machine_only: false }),
    ]);
    expect(second.map((row) => JSON.parse(String(row)))).toEqual([
      expect.objectContaining({ mission_id: 'MSN-GATE-SECOND-MISSING', machine_only: true }),
    ]);
  });

  it('rejects a missing mission ID before provider and kill-switch bootstrap', async () => {
    const startSpy = vi.spyOn(killSwitch.killSwitch, 'startMonitor');
    const routerSpy = vi
      .spyOn(missionControllerRouter, 'runMissionControllerAction')
      .mockResolvedValue(undefined as any);
    const originalArgv = process.argv.slice();
    process.argv = ['node', 'dist/scripts/mission_controller.js', 'dispatch-workitems'];

    try {
      await expect(main()).rejects.toThrow('dispatch-workitems requires a mission ID');
      expect(startSpy).not.toHaveBeenCalled();
      expect(routerSpy).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      startSpy.mockRestore();
      routerSpy.mockRestore();
    }
  });

  it('treats --routing-decision as a named option instead of a positional argument', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-5B',
      '--routing-decision',
      '{"kind":"agent-routing-decision","intent_id":"generate-report"}',
      '--persona',
      'Ecosystem Architect',
    ]);

    expect(positionalArgs).toEqual(['start', 'MSN-5B']);
  });

  it('treats mission goal flags as named options instead of positional context', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-GOAL-FLAGS',
      '--tier',
      'confidential',
      '--tenant-slug',
      'kyberion-service-studio',
      '--organization-id',
      'kyberion-development-team',
      '--goal',
      'Implement the production improvement',
      '--success-condition',
      'Agent runtime completes with evidence',
      '--vision-ref',
      'company://kyberion-service-studio/vision',
    ]);

    expect(positionalArgs).toEqual(['create', 'MSN-GOAL-FLAGS']);
  });

  it('extracts named mission start/create options safely', () => {
    const options = extractMissionStartCreateOptionsFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-6',
      '--tier',
      'public',
      '--persona',
      'Ecosystem Architect',
      '--mission-type',
      'development',
      '--organization-id',
      'demo-org',
      '--relationships',
      '{"project":{"project_id":"PRJ-1","project_path":"projects/sample","relationship_type":"belongs_to"}}',
      '--routing-decision',
      '{"kind":"agent-routing-decision","intent_id":"generate-report","mode":"subagent","owner":"document-specialist"}',
    ]);

    expect(options.tier).toBe('public');
    expect(options.persona).toBe('Ecosystem Architect');
    expect(options.missionType).toBe('development');
    expect(options.organizationId).toBe('demo-org');
    expect(options.routingDecision).toContain('"mode":"subagent"');
    expect(options.relationships).toEqual({
      project: {
        project_id: 'PRJ-1',
        project_path: 'projects/sample',
        relationship_type: 'belongs_to',
      },
    });
  });

  it('extracts track relationship options alongside project options', () => {
    const options = extractMissionStartCreateOptionsFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-6B',
      '--project-id',
      'PRJ-1',
      '--project-path',
      'active/projects/sample',
      '--track-id',
      'TRK-REL-1',
      '--track-name',
      'Release 1',
      '--track-type',
      'release',
      '--lifecycle-model',
      'default-sdlc',
      '--track-relationship',
      'belongs_to',
      '--track-traceability-refs',
      'GATE-RR,REL-1',
      '--track-note',
      'release lane',
    ]);

    expect(options.relationships).toEqual({
      project: {
        project_id: 'PRJ-1',
        project_path: 'active/projects/sample',
        relationship_type: 'independent',
        affected_artifacts: [],
        gate_impact: 'none',
        traceability_refs: [],
        note: undefined,
      },
      track: {
        track_id: 'TRK-REL-1',
        track_name: 'Release 1',
        track_type: 'release',
        lifecycle_model: 'default-sdlc',
        relationship_type: 'belongs_to',
        traceability_refs: ['GATE-RR', 'REL-1'],
        note: 'release lane',
      },
    });
  });

  it('resolves organization id from named mission input options', () => {
    const input = resolveMissionStartCreateInputFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-9',
      '--tier',
      'confidential',
      '--organization-id',
      'demo-org',
      '--tenant-id',
      'tenant-a',
      '--mission-type',
      'operations',
    ]);

    expect(input.organizationId).toBe('demo-org');
    expect(input.tenantId).toBe('tenant-a');
    expect(input.tier).toBe('confidential');
    expect(input.missionType).toBe('operations');
  });

  it('accepts the short --org alias for organization id', () => {
    const options = extractMissionStartCreateOptionsFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-10',
      '--org',
      'demo-org',
    ]);

    expect(options.organizationId).toBe('demo-org');
  });

  it('rejects malformed relationship JSON and unsupported positional tiers', () => {
    expect(() =>
      extractMissionStartCreateOptionsFromArgv([
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-BAD-REL',
        '--relationships',
        '[]',
      ])
    ).toThrow('--relationships-json must be a JSON object');

    expect(() =>
      extractMissionStartCreateOptionsFromArgv([
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-BAD-REL-KEY',
        '--relationships',
        '{"project":{"__proto__":{"polluted":true}}}',
      ])
    ).toThrow('--relationships-json contains a dangerous JSON key');

    expect(() =>
      resolveMissionStartCreateInputFromArgv([
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-BAD-TIER',
        'secret',
      ])
    ).toThrow('mission tier must be one of');

    expect(() =>
      resolveMissionStartCreateInputFromArgv([
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-BAD-LEGACY-REL',
        'public',
        'tenant-a',
        'operations',
        'vision',
        'operator',
        '{"project":{"__proto__":{"polluted":true}}}',
      ])
    ).toThrow('legacy mission relationships contains a dangerous JSON key');

    expect(() =>
      resolveMissionStartCreateInputFromArgv([
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-BAD-LEGACY-REL-SHAPE',
        'public',
        'tenant-a',
        'operations',
        'vision',
        'operator',
        '[]',
      ])
    ).toThrow('legacy mission relationships must be a JSON object');
  });

  it('rejects unsupported ticket and work-item dispatch option values', () => {
    expect(
      resolveMissionWorkItemDispatchOptionsFromArgv(['--dispatch-item-ids', 'WI-ONE,WI-TWO'])
        .itemIds
    ).toEqual(['WI-ONE', 'WI-TWO']);
    expect(() =>
      resolveMissionWorkItemDispatchOptionsFromArgv(['--dispatch-item-ids', 'WI-ONE,,WI-TWO'])
    ).toThrow('distinct canonical');
    expect(() =>
      resolveMissionTicketDispatchOptionsFromArgv(['--ticket-targets', 'workitem,unknown'])
    ).toThrow('--ticket-targets contains unsupported value(s): unknown');
    expect(() =>
      resolveMissionWorkItemDispatchOptionsFromArgv(['--dispatch-mode', 'invalid'])
    ).toThrow('--dispatch-mode must be one of');
    expect(() =>
      resolveMissionWorkItemDispatchOptionsFromArgv(['--dispatch-statuses', 'ready,unknown'])
    ).toThrow('--dispatch-statuses contains unsupported value(s): unknown');
  });

  it('includes the organization selection guide in the help text', () => {
    const help = buildHelpText();

    expect(help).toContain('Organization Selection:');
    expect(help).toContain('knowledge/product/orchestration/organization-selection-guide.md');
    expect(help).toContain('Organization Discovery:');
    expect(help).toContain('knowledge/product/orchestration/organization-discovery.md');
    expect(help).toContain('knowledge/product/orchestration/organization-discovery-reports.md');
    expect(help).toContain('--organization-id <ORG>');
    expect(help).toContain('--org <ORG>');
    expect(help).toContain('--summary');
    expect(help).toContain('organization-discovery [--json]');
    expect(help).toContain(
      'organization-catalogs [--json] [--organization-id <ORG>] [--selected-only] [--summary]'
    );
    expect(help).toContain(
      'organization-profiles [--json] [--organization-id <ORG>] [--active-only] [--ready-only] [--missing-only] [--source <tenant|public>] [--summary]'
    );
    expect(help).toContain('organization-profile [--json] [--organization-id <ORG>] [--summary]');
    expect(help).toContain('organization-profiles --json --summary');
    expect(help).toContain('organization-profile --json --summary');
    expect(help).toContain('organization-catalogs --json --selected-only --summary');
    expect(help).toContain(
      'reconcile-work <ID> --manifest <PATH> [--dry-run] [--approval-request-id <UUID>]'
    );
    expect(help).toContain(
      'resume   [ID]                  Resume the last active mission and replay orchestration journal (or specify ID)'
    );
    expect(help).toContain('scope-approve <ID> [--goal <TEXT>] [--reason <TEXT>]');
  });

  it('prints `mission list --json` as a JSON array even when nothing matches', async () => {
    const output: unknown[] = [];
    await main(['list', 'no-such-status', '--json'], (value) => output.push(value));
    expect(output).toHaveLength(1);
    expect(JSON.parse(String(output[0]))).toEqual([]);
  });

  it('routes early help output through the injected script printer', async () => {
    const output: unknown[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await main(['--help'], (value) => output.push(value));
      expect(output).toHaveLength(1);
      expect(String(output[0])).toContain('Kyberion Sovereign Mission Controller (KSMC)');
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });

  it('treats --json as a boolean flag for organization profile inventory', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profiles',
      '--json',
    ]);

    expect(positionalArgs).toEqual(['organization-profiles']);
  });

  it('treats organization inventory organization selectors as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profiles',
      '--organization-id',
      'demo-org',
      '--json',
    ]);

    expect(positionalArgs).toEqual(['organization-profiles']);
  });

  it('treats organization discovery as a positional command with json as a boolean flag', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-discovery',
      '--json',
    ]);

    expect(positionalArgs).toEqual(['organization-discovery']);
  });

  it('keeps organization command output away from direct console streams', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('scripts/refactor/mission-organization-commands.ts'), {
        encoding: 'utf8',
      })
    );

    expect(source).not.toContain('console.log');
    expect(source).not.toContain('console.error');
    expect(source).toContain('print: Print');
  });

  it('dispatches organization discovery through the mission_controller main entrypoint', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'organization-discovery',
      '--json',
    ];

    try {
      const output = await captureMissionControllerOutput();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(output).toContain('"title": "Organization Discovery"');
      expect(output).toContain('"Organization Selection Guide"');
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('emits clean JSON for organization profile inventory', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profiles',
      '--json',
    ];

    try {
      const output = await captureMissionControllerOutput();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(() => JSON.parse(output)).not.toThrow();
      const payload = JSON.parse(output);
      expect(payload).toHaveProperty('summary');
      expect(payload).toHaveProperty('profiles');
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('emits clean JSON for organization discovery', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'organization-discovery',
      '--json',
    ];

    try {
      const output = await captureMissionControllerOutput();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(() => JSON.parse(output)).not.toThrow();
      const payload = JSON.parse(output);
      expect(payload).toHaveProperty('title', 'Organization Discovery');
      expect(payload).toHaveProperty('documents');
      expect(payload).toHaveProperty('examples');
      expect(payload).toHaveProperty('common_questions');
      expect(payload.documents).toHaveLength(3);
      expect(payload.examples).toHaveLength(4);
      expect(payload.common_questions).toHaveLength(4);
      expect(payload.examples.map((example: any) => example.name)).toEqual([
        'Organization Discovery Example',
        'Organization Profile Example',
        'Organization Profiles Example',
        'Organization Catalog Example',
      ]);
      expect(payload.examples.map((example: any) => example.path)).toEqual([
        'knowledge/product/schemas/organization-discovery-report.example.json',
        'knowledge/product/schemas/organization-profile-report.example.json',
        'knowledge/product/schemas/organization-profiles-report.example.json',
        'knowledge/product/schemas/organization-catalog-report.example.json',
      ]);
      expect(payload.examples.map((example: any) => example.schema)).toEqual([
        'knowledge/product/schemas/organization-discovery-report.schema.json',
        'knowledge/product/schemas/organization-profile-report.schema.json',
        'knowledge/product/schemas/organization-profiles-report.schema.json',
        'knowledge/product/schemas/organization-catalog-report.schema.json',
      ]);
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('emits canonical examples in the organization discovery text output', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = ['node', 'dist/scripts/mission_controller.js', 'organization-discovery'];

    try {
      const output = await captureMissionControllerOutput();
      expect(output).toContain('Canonical examples:');
      expect(output).toContain('Organization Discovery Example');
      expect(output).toContain('Organization Profiles Example');
      expect(output).toContain('organization-discovery-report.example.json');
      expect(output).toContain('organization-profile-report.example.json');
      expect(output).toContain('organization-profiles-report.example.json');
      expect(output).toContain('organization-catalog-report.example.json');
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('emits clean JSON for organization profile detail', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = ['node', 'dist/scripts/mission_controller.js', 'organization-profile', '--json'];

    try {
      const output = await captureMissionControllerOutput();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(() => JSON.parse(output)).not.toThrow();
      const payload = JSON.parse(output);
      expect(payload).toHaveProperty('selected_catalog');
      expect(payload).toHaveProperty('profile');
      const ajv = new Ajv({ allErrors: true });
      addFormats(ajv);
      const profileSchema = JSON.parse(
        safeReadFile(pathResolver.knowledge('product/schemas/organization-profile.schema.json'), {
          encoding: 'utf8',
        }) as string
      );
      ajv.addSchema(
        profileSchema,
        'https://kyberion.local/schemas/organization-profile.schema.json'
      );
      const validate = ajv.compile(
        JSON.parse(
          safeReadFile(
            pathResolver.knowledge('product/schemas/organization-profile-report.schema.json'),
            { encoding: 'utf8' }
          ) as string
        )
      );
      expect(validate(payload), JSON.stringify(validate.errors || [])).toBe(true);
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('emits clean JSON for organization catalog inventory', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'organization-catalogs',
      '--json',
    ];

    try {
      const output = await captureMissionControllerOutput();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(() => JSON.parse(output)).not.toThrow();
      const payload = JSON.parse(output);
      expect(payload).toHaveProperty('selected_catalog');
      expect(payload).toHaveProperty('catalogs');
      const ajv = new Ajv({ allErrors: true });
      addFormats(ajv);
      const validate = ajv.compile(
        JSON.parse(
          safeReadFile(
            pathResolver.knowledge('product/schemas/organization-catalog-report.schema.json'),
            { encoding: 'utf8' }
          ) as string
        )
      );
      expect(validate(payload), JSON.stringify(validate.errors || [])).toBe(true);
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('dispatches the compact organization discovery summary through the main entrypoint', async () => {
    const originalArgv = process.argv;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'organization-discovery',
      '--summary',
    ];

    try {
      const output = [
        await captureMissionControllerOutput(),
        ...infoSpy.mock.calls.flat().map(String),
      ].join('\n');
      expect(output).toContain('Organization Discovery');
      expect(output).toContain('Organization Selection Guide');
      expect(output).toContain('Organization Discovery Reports');
      expect(output).toContain('Organization Discovery Copy/Paste');
      expect(output).toContain('Canonical examples:');
      expect(output).toContain('Organization Profiles Example');
      expect(output).not.toContain('Common questions:');
    } finally {
      process.argv = originalArgv;
      infoSpy.mockRestore();
    }
  });

  it('builds the organization discovery report with the expected documents and questions', () => {
    const report = buildOrganizationDiscoveryReport();

    expect(report.title).toBe('Organization Discovery');
    expect(report.summary).toContain(
      'organization selection, inventory, and template overlay inspection'
    );
    expect(report.documents).toHaveLength(3);
    expect(report.documents.map((doc) => doc.name)).toEqual([
      'Organization Selection Guide',
      'Organization Discovery Reports',
      'Organization Discovery Copy/Paste',
    ]);
    expect(report.documents.map((doc) => doc.path)).toEqual([
      'knowledge/product/orchestration/organization-selection-guide.md',
      'knowledge/product/orchestration/organization-discovery-reports.md',
      'knowledge/product/orchestration/README.md',
    ]);
    expect(report.examples.map((example) => example.schema)).toEqual([
      'knowledge/product/schemas/organization-discovery-report.schema.json',
      'knowledge/product/schemas/organization-profile-report.schema.json',
      'knowledge/product/schemas/organization-profiles-report.schema.json',
      'knowledge/product/schemas/organization-catalog-report.schema.json',
    ]);
    expect(report.examples.map((example) => example.name)).toEqual([
      'Organization Discovery Example',
      'Organization Profile Example',
      'Organization Profiles Example',
      'Organization Catalog Example',
    ]);
    expect(report.examples.map((example) => example.path)).toEqual([
      'knowledge/product/schemas/organization-discovery-report.example.json',
      'knowledge/product/schemas/organization-profile-report.example.json',
      'knowledge/product/schemas/organization-profiles-report.example.json',
      'knowledge/product/schemas/organization-catalog-report.example.json',
    ]);
    expect(report.common_questions).toHaveLength(4);
    expect(report.common_questions.map((item) => item.question)).toEqual([
      'What organization is selected right now?',
      'Which customer orgs are missing a profile?',
      'Which team template overlays are active for this org?',
      'Which organization profiles are ready to use?',
    ]);
  });

  it('validates the organization discovery report against its schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(
      JSON.parse(
        safeReadFile(
          pathResolver.knowledge('product/schemas/organization-discovery-report.schema.json'),
          { encoding: 'utf8' }
        ) as string
      )
    );

    expect(
      validate(buildOrganizationDiscoveryReport()),
      JSON.stringify(validate.errors || [])
    ).toBe(true);
  });

  it('accepts the canonical organization discovery example', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(
      JSON.parse(
        safeReadFile(
          pathResolver.knowledge('product/schemas/organization-discovery-report.schema.json'),
          { encoding: 'utf8' }
        ) as string
      )
    );
    const example = JSON.parse(
      safeReadFile(
        pathResolver.knowledge('product/schemas/organization-discovery-report.example.json'),
        { encoding: 'utf8' }
      ) as string
    );

    expect(validate(example), JSON.stringify(validate.errors || [])).toBe(true);
  });

  it('treats organization inventory filters as named options', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profiles',
      '--active-only',
      '--ready-only',
      '--missing-only',
      '--source',
      'customer',
    ]);

    expect(positionalArgs).toEqual(['organization-profiles']);
  });

  it('treats --missing-only as a boolean flag for organization inventory', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profiles',
      '--missing-only',
    ]);

    expect(positionalArgs).toEqual(['organization-profiles']);
  });

  it('treats --json as a boolean flag for organization catalog inventory', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-catalogs',
      '--json',
    ]);

    expect(positionalArgs).toEqual(['organization-catalogs']);
  });

  it('treats selected-only as a boolean flag for organization catalog inventory', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-catalogs',
      '--selected-only',
    ]);

    expect(positionalArgs).toEqual(['organization-catalogs']);
  });

  it('treats summary as a boolean flag for organization inventory commands', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-catalogs',
      '--summary',
    ]);

    expect(positionalArgs).toEqual(['organization-catalogs']);
  });

  it('parses organization profile compact summary flags without disturbing positional arguments', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profile',
      '--organization-id',
      'demo-org',
      '--summary',
    ]);

    expect(positionalArgs).toEqual(['organization-profile']);
  });

  it('treats --json as a boolean flag for organization profile detail output', () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'organization-profile',
      '--organization-id',
      'demo-org',
      '--json',
    ]);

    expect(positionalArgs).toEqual(['organization-profile']);
  });

  it('includes the selected catalog template ids in the organization profile summary text', () => {
    const help = buildHelpText();

    expect(help).toContain('--summary');
    expect(help).toContain('organization-profile');
    expect(help).toContain('organization-catalogs');
    expect(help).toContain('knowledge/product/schemas/organization-discovery-report.example.json');
    expect(help).toContain('knowledge/product/schemas/organization-profile-report.example.json');
    expect(help).toContain('knowledge/product/schemas/organization-profiles-report.example.json');
    expect(help).toContain('knowledge/product/schemas/organization-catalog-report.example.json');
  });

  it('resolves normalized ledger targets for linked missions', () => {
    const input = resolveMissionStartCreateInputFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-7',
      '--tier',
      'public',
      '--project-id',
      'PRJ-2',
      '--project-path',
      'projects/sample',
      '--project-relationship',
      'supports',
    ]);

    expect(input.relationships?.project?.project_path).toBe('projects/sample');
    expect(
      input.ledgerTargets?.markdown.endsWith('projects/sample/04_control/mission-ledger.md')
    ).toBe(true);
    expect(
      input.ledgerTargets?.json.endsWith('projects/sample/04_control/mission-ledger.json')
    ).toBe(true);
  });

  it('inherits the project default track when project linkage is provided without explicit track flags', () => {
    saveProjectTrackRecord({
      track_id: 'TRK-TEST-AUTO-TRACK',
      project_id: 'PRJ-TEST-AUTO-TRACK',
      name: 'Primary Delivery',
      summary: 'Default delivery lane',
      status: 'active',
      track_type: 'delivery',
      lifecycle_model: 'sdlc',
      tier: 'public',
    });
    saveProjectRecord({
      project_id: 'PRJ-TEST-AUTO-TRACK',
      name: 'Auto Track Project',
      summary: 'Project with default track',
      status: 'active',
      tier: 'public',
      default_track_id: 'TRK-TEST-AUTO-TRACK',
      active_tracks: ['TRK-TEST-AUTO-TRACK'],
    });

    const input = resolveMissionStartCreateInputFromArgv([
      'node',
      'dist/scripts/mission_controller.js',
      'start',
      'MSN-7B',
      '--tier',
      'public',
      '--project-id',
      'PRJ-TEST-AUTO-TRACK',
      '--project-path',
      'active/projects/sample',
      '--project-relationship',
      'belongs_to',
    ]);

    expect(input.relationships?.track).toEqual({
      relationship_type: 'belongs_to',
      track_id: 'TRK-TEST-AUTO-TRACK',
      track_name: 'Primary Delivery',
      track_type: 'delivery',
      lifecycle_model: 'sdlc',
      traceability_refs: [],
    });
  });

  it('rejects an explicit track whose scope differs from the linked project', () => {
    saveProjectRecord({
      project_id: 'PRJ-TEST-SCOPE-TRACK',
      name: 'Scoped Track Project',
      summary: 'Scope validation fixture.',
      status: 'active',
      tier: 'confidential',
      tenant_slug: 'tenant-a',
    });
    saveProjectTrackRecord({
      track_id: 'TRK-TEST-SCOPE-TRACK',
      project_id: 'PRJ-TEST-SCOPE-TRACK',
      name: 'Foreign Track',
      summary: 'Foreign tenant track.',
      status: 'active',
      track_type: 'release',
      lifecycle_model: 'continuous_delivery',
      tier: 'confidential',
      tenant_slug: 'tenant-b',
    });

    expect(() =>
      validateMissionStartCreateInput('start', 'MSN-TEST-SCOPE-TRACK', [
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-TEST-SCOPE-TRACK',
        '--tier',
        'confidential',
        '--tenant-slug',
        'tenant-a',
        '--project-id',
        'PRJ-TEST-SCOPE-TRACK',
        '--project-path',
        'active/projects/tenant-a/PRJ-TEST-SCOPE-TRACK',
        '--track-id',
        'TRK-TEST-SCOPE-TRACK',
      ])
    ).toThrow('must match project scope');
  });

  it('requires the project tenant even for a public tenant-bound project', () => {
    const projectId = 'PRJ-TEST-PUBLIC-TENANT';
    saveProjectRecord({
      project_id: projectId,
      name: 'Public tenant-bound project',
      summary: 'Scope validation fixture.',
      status: 'active',
      tier: 'public',
      tenant_slug: 'tenant-a',
    });

    withProjectMissionController(() => {
      expect(() =>
        validateMissionStartCreateInput('create', 'MSN-TEST-PUBLIC-TENANT', [
          'node',
          'dist/scripts/mission_controller.js',
          'create',
          '--tier',
          'public',
          '--tenant-slug',
          'tenant-a',
          '--project-id',
          projectId,
          '--project-path',
          'active/projects/public/tenant-a/project',
        ])
      ).not.toThrow();

      // An omitted tenant is inherited from the project (MSN-PROJECT-LINKAGE);
      // a stated mismatching tenant is still rejected.
      expect(
        validateMissionStartCreateInput('create', 'MSN-TEST-PUBLIC-TENANT-MISSING', [
          'node',
          'dist/scripts/mission_controller.js',
          'create',
          '--tier',
          'public',
          '--project-id',
          projectId,
          '--project-path',
          'active/projects/public/tenant-a/project',
        ]).tenantSlug
      ).toBe('tenant-a');
      expect(() =>
        validateMissionStartCreateInput('create', 'MSN-TEST-PUBLIC-TENANT-OTHER', [
          'node',
          'dist/scripts/mission_controller.js',
          'create',
          '--tier',
          'public',
          '--tenant-slug',
          'tenant-b',
          '--project-id',
          projectId,
          '--project-path',
          'active/projects/public/tenant-a/project',
        ])
      ).toThrow(
        /\[PROJECT_LINK_INVALID\] create MSN-TEST-PUBLIC-TENANT-OTHER: \[SCOPE_CONTRADICTS_OWNER\] project .+ is public\/tenant-a, not public\/tenant-b .*next: .*tenant 'tenant-a'/u
      );
    });
  });

  it('emits a redacted intent-track gate summary for project-linked dry runs', async () => {
    registerLinkTestProject('PRJ-TEST-INTENT-DRY');
    const originalArgv = process.argv;
    const output: unknown[] = [];
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-TEST-INTENT-DRY',
      '--dry-run',
      '--project-id',
      'PRJ-TEST-INTENT-DRY',
      '--project-path',
      'active/projects/sample',
      '--project-relationship',
      'belongs_to',
      '--intent-id',
      'request-feature-development',
      '--intent-confidence',
      '0.9',
    ];

    try {
      await withProjectMissionControllerAsync(async () => {
        await main(undefined, (value) => output.push(value));
        const payload = JSON.parse(String(output[0]));
        expect(payload.input.relationships.track.track_id).toBe('TRK-TEST-INTENT-DRY-DELIVERY');
        expect(payload.intentTrackGate.status).toBe('ready_to_provision');
        expect(payload.intentTrackGate.track_record.project_id).toBe('PRJ-TEST-INTENT-DRY');
        expect(payload.intentTrackGate.track_record.tier).toBe('public');
        expect(payload.intentTrackGate.policy).toBeUndefined();
        expect(payload.intentTrackGate.effective_policy).toBeUndefined();
        expect(payload.intentTrackGate.track_record.metadata).toBeUndefined();
      });
    } finally {
      process.argv = originalArgv;
    }
  });

  it('keeps the project default track when intent routing suggests a new track', async () => {
    const projectId = 'PRJ-TEST-AUTO-TRACK';
    const trackId = 'TRK-TEST-AUTO-TRACK';
    saveProjectRecord({
      project_id: projectId,
      name: 'Project',
      summary: 'Project with a selected lane',
      status: 'active',
      tier: 'public',
      default_track_id: trackId,
    });
    saveProjectTrackRecord({
      project_id: projectId,
      track_id: trackId,
      name: 'Operations',
      summary: 'Existing work',
      status: 'active',
      tier: 'public',
      track_type: 'operations',
      lifecycle_model: 'continuous_operations',
    });
    const output: unknown[] = [];
    const originalArgv = process.argv;
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-TEST-INTENT-DRY',
      '--dry-run',
      '--project-id',
      projectId,
      '--project-path',
      'active/projects/sample',
      '--project-relationship',
      'belongs_to',
      '--intent-id',
      'request-feature-development',
      '--intent-confidence',
      '0.9',
    ];
    try {
      await withProjectMissionControllerAsync(async () => {
        await main(undefined, (value) => output.push(value));
        const payload = JSON.parse(String(output[0]));
        expect(payload.input.relationships.track).toMatchObject({
          track_id: trackId,
          track_type: 'operations',
        });
        expect(payload.intentTrackGate).toBeNull();
      });
    } finally {
      process.argv = originalArgv;
    }
  });

  it('requires a project link when intent-to-track gating is requested', async () => {
    const originalArgv = process.argv;
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-TEST-INTENT-NO-PROJECT',
      '--dry-run',
      '--intent-id',
      'request-feature-development',
      '--intent-confidence',
      '0.9',
    ];

    try {
      await expect(main()).rejects.toThrow('--intent-id requires --project-id and --project-path');
    } finally {
      process.argv = originalArgv;
    }
  });

  it('surfaces low-confidence intent-track gates unless explicitly confirmed', async () => {
    registerLinkTestProject('PRJ-TEST-INTENT-LOW');
    const originalArgv = process.argv;
    const output: unknown[] = [];
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-TEST-INTENT-LOW',
      '--dry-run',
      '--project-id',
      'PRJ-TEST-INTENT-LOW',
      '--project-path',
      'active/projects/sample',
      '--project-relationship',
      'belongs_to',
      '--intent-id',
      'request-feature-development',
      '--intent-confidence',
      '0.4',
    ];

    try {
      await withProjectMissionControllerAsync(async () => {
        await main(undefined, (value) => output.push(value));
        const payload = JSON.parse(String(output[0]));
        expect(payload.intentTrackGate.status).toBe('escalation_required');
        expect(payload.input.relationships.track).toBeUndefined();
      });
    } finally {
      process.argv = originalArgv;
    }
  });

  it('allows low-confidence intent-track dry runs with explicit confirmation', async () => {
    registerLinkTestProject('PRJ-TEST-INTENT-CONFIRMED');
    const originalArgv = process.argv;
    const output: unknown[] = [];
    process.argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'create',
      'MSN-TEST-INTENT-CONFIRMED',
      '--dry-run',
      '--project-id',
      'PRJ-TEST-INTENT-CONFIRMED',
      '--project-path',
      'active/projects/sample',
      '--project-relationship',
      'belongs_to',
      '--intent-id',
      'request-feature-development',
      '--intent-confidence',
      '0.4',
      '--confirm-intent-track',
      'human approved after triage',
    ];

    try {
      await withProjectMissionControllerAsync(async () => {
        await main(undefined, (value) => output.push(value));
        const payload = JSON.parse(String(output[0]));
        expect(payload.intentTrackGate.status).toBe('ready_to_provision');
        expect(payload.input.relationships.track.note).toContain('confirmed below threshold');
      });
    } finally {
      process.argv = originalArgv;
    }
  });

  it('fails fast when a linked project path is not writable for the current authority', () => {
    registerLinkTestProject('PRJ-3');
    process.env.MISSION_ROLE = 'mission_controller';
    process.env.KYBERION_BASE_ROLE = 'worker';
    process.env.KYBERION_SUDO = 'false';

    expect(() =>
      validateMissionStartCreateInput('start', 'MSN-8', [
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-8',
        '--project-id',
        'PRJ-3',
        '--project-path',
        'libs/core',
        '--project-relationship',
        'governs',
      ])
    ).toThrow("project ledger target 'libs/core/04_control/mission-ledger.md' is not writable");
  });

  it('requires a project relationship when track linkage is provided', () => {
    expect(() =>
      validateMissionStartCreateInput('start', 'MSN-8B', [
        'node',
        'dist/scripts/mission_controller.js',
        'start',
        'MSN-8B',
        '--track-id',
        'TRK-REL-2',
      ])
    ).toThrow('start MSN-8B: --track-id requires --project-id');
  });

  it('requires sudo authority before granting mission access', () => {
    process.env.MISSION_ROLE = 'mission_controller';
    process.env.KYBERION_BASE_ROLE = 'worker';
    process.env.KYBERION_SUDO = 'false';

    expect(() => assertCanGrantMissionAuthority()).toThrow('Sudo authority is required');
  });

  it('allows grant flows when the caller has sudo authority', () => {
    process.env.MISSION_ROLE = 'mission_controller';
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.KYBERION_SUDO = 'true';

    expect(() => assertCanGrantMissionAuthority()).not.toThrow();
  });
});

describe('handoffMission — SO-02 orchestrator-session release hook', () => {
  const missionId = 'MSN-SO02-HANDOFF-HOOK-001';
  const missionPath = pathResolver.missionDir(missionId, 'public');

  beforeEach(() => {
    process.env.MISSION_ROLE = 'mission_controller';
    process.env.KYBERION_BASE_ROLE = 'worker';
    safeMkdir(missionPath, { recursive: true });
    safeWriteFile(
      `${missionPath}/mission-state.json`,
      JSON.stringify(
        {
          mission_id: missionId,
          tier: 'public',
          status: 'active',
          execution_mode: 'delegated',
          priority: 1,
          org_role: 'worker',
          confidence_score: 1,
          git: { branch: 'main', start_commit: 'start', latest_commit: 'latest', checkpoints: [] },
          history: [],
        },
        null,
        2
      )
    );
  });

  afterEach(() => {
    safeRmSync(missionPath, { recursive: true, force: true });
    delete process.env.MISSION_ROLE;
    delete process.env.KYBERION_BASE_ROLE;
  });

  it('triggers a best-effort orchestrator-session release with reason "handoff" after a successful handoff', async () => {
    // Full mission-state seeding above is proportionate here (handoffMission
    // reads/mutates/saves real mission state); the release side effect
    // itself is spied rather than seeding a real orchestrator session, per
    // the SO-02 brief's "mock/spy the release function" allowance.
    const releaseSpy = vi
      .spyOn(orchestratorSession, 'releaseOrchestratorSessionForMissionBestEffort')
      .mockImplementation(() => {});

    await handoffMission(missionId, 'ecosystem_architect', 'handoff test note');

    expect(releaseSpy).toHaveBeenCalledWith(missionId, 'handoff');
    releaseSpy.mockRestore();
  });
});

describe('mission controller router — archive verb (AL-03)', () => {
  // The router context has many members, but each `case` only touches the
  // handlers it routes to — a minimal stub (cast) keeps this an argv-contract
  // test rather than a full CLI integration test.
  function makeRoutingContext(argv: string[], action: string) {
    return {
      argv,
      action,
      arg1: argv[argv.indexOf(action) + 1],
      hasRefresh: false,
      hasDryRun: argv.includes('--dry-run'),
      getOptionValue: (flag: string, args: string[]) => {
        const index = args.indexOf(flag);
        return index >= 0 ? args[index + 1] : undefined;
      },
      parseCsvOption: (() => undefined) as any,
      purgeMissions: vi.fn(async () => undefined),
      archiveMissions: vi.fn(async () => undefined),
      reconcileExistingWork: vi.fn(async () => undefined),
      requestMissionWorkReconciliationApproval: vi.fn(async () => undefined),
      requestMissionTaskSupersedeApproval: vi.fn(async () => undefined),
      supersedeMissionTask: vi.fn(async () => undefined),
      showHelp: vi.fn(),
    } as any;
  }

  it('routes offline source preparation with an exact baseline argument', async () => {
    const argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'prepare-source-workspace',
      'MSN-PRIVATE',
      'implement',
      '--baseline-commit',
      'a'.repeat(40),
    ];
    expect(extractMissionControllerPositionalArgs(argv)).toEqual([
      'prepare-source-workspace',
      'MSN-PRIVATE',
      'implement',
    ]);
    const context = makeRoutingContext(argv, 'prepare-source-workspace');
    context.arg1 = 'MSN-PRIVATE';
    context.arg2 = 'implement';
    context.prepareSourceWorkspace = vi.fn(() => ({ created: true }));
    await missionControllerRouter.runMissionControllerAction(context);
    expect(context.prepareSourceWorkspace).toHaveBeenCalledWith(
      'MSN-PRIVATE',
      'implement',
      'a'.repeat(40)
    );
    expect(shouldSkipReasoningBootstrap('prepare-source-workspace')).toBe(true);
  });

  it('routes source preparation to the canonical facade without elevating a worker', async () => {
    const argv = [
      'prepare-source-workspace',
      'MSN-NOT-PRESENT',
      'implement',
      '--baseline-commit',
      'a'.repeat(40),
    ];
    const context = makeRoutingContext(argv, 'prepare-source-workspace');
    context.arg2 = 'implement';
    await expect(
      withExecutionContextAsync('worker', () =>
        missionControllerRouter.runMissionControllerAction(context)
      )
    ).rejects.toThrow('[TASK_WORKSPACE_OWNER]');
  });

  it('routes supersede-task approval requests, dry runs and applies; flag values stay out of positionals', async () => {
    const base = [
      'node',
      'dist/scripts/mission_controller.js',
      'supersede-task',
      'MSN-SUPERSEDE',
      'task-held',
      '--by',
      'task-new',
      '--reason',
      'agenda withdrawn',
    ];
    const positional = extractMissionControllerPositionalArgs([
      ...base,
      '--approval-request-id',
      'approval-9',
      '--request-approval',
    ]);
    expect(positional).toEqual(['supersede-task', 'MSN-SUPERSEDE', 'task-held']);

    const request = makeRoutingContext(
      [...base, '--request-approval', '--requested-by', 'operator'],
      'supersede-task'
    );
    request.arg2 = 'task-held';
    await missionControllerRouter.runMissionControllerAction(request);
    expect(request.requestMissionTaskSupersedeApproval).toHaveBeenCalledWith({
      missionId: 'MSN-SUPERSEDE',
      taskId: 'task-held',
      byTaskId: 'task-new',
      reason: 'agenda withdrawn',
      requestedBy: 'operator',
    });
    expect(request.supersedeMissionTask).not.toHaveBeenCalled();

    const apply = makeRoutingContext(
      [...base, '--approval-request-id', 'approval-9'],
      'supersede-task'
    );
    apply.arg2 = 'task-held';
    await missionControllerRouter.runMissionControllerAction(apply);
    expect(apply.supersedeMissionTask).toHaveBeenCalledWith({
      missionId: 'MSN-SUPERSEDE',
      taskId: 'task-held',
      byTaskId: 'task-new',
      reason: 'agenda withdrawn',
      dryRun: false,
      approvalRequestId: 'approval-9',
    });

    const missing = makeRoutingContext(base.slice(0, 5), 'supersede-task');
    missing.arg2 = 'task-held';
    await expect(missionControllerRouter.runMissionControllerAction(missing)).rejects.toThrow(
      /--by <new_task_id> --reason <text>/u
    );
  });

  it("routes 'archive' to archiveMissions, passing --mission and --execute through", async () => {
    const targeted = makeRoutingContext(
      ['node', 'dist/scripts/mission_controller.js', 'archive', '--mission', 'msn-al03-1'],
      'archive'
    );
    await missionControllerRouter.runMissionControllerAction(targeted);
    expect(targeted.archiveMissions).toHaveBeenCalledWith({
      missionId: 'msn-al03-1',
      execute: false,
    });

    const sweep = makeRoutingContext(
      ['node', 'dist/scripts/mission_controller.js', 'archive', '--execute'],
      'archive'
    );
    await missionControllerRouter.runMissionControllerAction(sweep);
    expect(sweep.archiveMissions).toHaveBeenCalledWith({ missionId: undefined, execute: true });
    expect(sweep.purgeMissions).not.toHaveBeenCalled();
  });

  it('renders the purge preview table on the CLI side (G08)', () => {
    const lines = formatPurgeCandidateTable('/repo', [
      {
        mission: 'MSN-OLD-FAILED',
        targetPath: '/repo/active/archive/failed_missions/MSN-OLD-FAILED',
        policyName: 'purge-orphaned',
      },
    ]);
    expect(lines).toEqual([
      '',
      '  Missions matching purge policies: 1',
      '',
      `    ${'MSN-OLD-FAILED'.padEnd(30)} → active/archive/failed_missions/MSN-OLD-FAILED  (purge-orphaned)`,
      '',
    ]);
  });

  it("keeps the existing 'purge' argv contract unchanged (dry-run by default, --execute to apply)", async () => {
    const dry = makeRoutingContext(
      ['node', 'dist/scripts/mission_controller.js', 'purge'],
      'purge'
    );
    await missionControllerRouter.runMissionControllerAction(dry);
    expect(dry.purgeMissions).toHaveBeenCalledWith(true);
    expect(dry.archiveMissions).not.toHaveBeenCalled();

    const execute = makeRoutingContext(
      ['node', 'dist/scripts/mission_controller.js', 'purge', '--execute'],
      'purge'
    );
    await missionControllerRouter.runMissionControllerAction(execute);
    expect(execute.purgeMissions).toHaveBeenCalledWith(false);
  });

  it('routes reconciliation approval requests separately from apply', async () => {
    const request = makeRoutingContext(
      [
        'node',
        'dist/scripts/mission_controller.js',
        'reconcile-work',
        'MSN-RECONCILE',
        '--manifest',
        'active/shared/tmp/reconciliation.json',
        '--request-approval',
        '--requested-by',
        'operator',
      ],
      'reconcile-work'
    );
    await missionControllerRouter.runMissionControllerAction(request);
    expect(request.requestMissionWorkReconciliationApproval).toHaveBeenCalledWith(
      'MSN-RECONCILE',
      'active/shared/tmp/reconciliation.json',
      'operator'
    );
    expect(request.reconcileExistingWork).not.toHaveBeenCalled();

    const apply = makeRoutingContext(
      [
        'node',
        'dist/scripts/mission_controller.js',
        'reconcile-work',
        'MSN-RECONCILE',
        '--manifest',
        'active/shared/tmp/reconciliation.json',
        '--approval-request-id',
        'approval-123',
      ],
      'reconcile-work'
    );
    await missionControllerRouter.runMissionControllerAction(apply);
    expect(apply.reconcileExistingWork).toHaveBeenCalledWith(
      'MSN-RECONCILE',
      'active/shared/tmp/reconciliation.json',
      false,
      'approval-123'
    );
  });

  it('recognizes revert evidence flags and requires explicit apply', async () => {
    const argv = [
      'reconcile-revert', 'MSN-RECONCILE',
      '--work-item-id', 'WI-IMPLEMENTATION',
      '--revert-commit', 'a'.repeat(40),
    ];
    expect(extractMissionControllerPositionalArgs(argv)).toEqual(['reconcile-revert', 'MSN-RECONCILE']);
    expect(shouldSkipReasoningBootstrap('reconcile-revert')).toBe(true);
    await expect(missionControllerRouter.runMissionControllerAction(
      makeRoutingContext(argv, 'reconcile-revert')
    )).rejects.toThrow(/--apply/);
  });

  it('reports a scoped revert reconciliation only after durable audit succeeds on retry', async () => {
    const states = await import('@agent/core/mission/mission-state');
    const coordination = await import('@agent/core/workforce/work-coordination');
    const reverts = await import('@agent/core/mission/mission-development-revert');
    const { auditChain } = await import('@agent/core/governance/audit-chain');
    const mission = {
      mission_id: 'MSN-RECONCILE',
      tier: 'confidential',
      tenant_slug: 'acme',
      organization_id: 'ORG-ACME',
      relationships: { project: { project_id: 'PRJ-ACME' } },
    };
    const item = { item_id: 'WI-IMPLEMENTATION' };
    const proof = { revert_commit: 'a'.repeat(40), publication_head: 'b'.repeat(40) };
    const load = vi.spyOn(states, 'loadMissionStateIncludingArchive').mockReturnValue(mission as never);
    const work = vi.spyOn(coordination, 'getWorkItem').mockReturnValue(item as never);
    const reconcile = vi.spyOn(reverts, 'reconcilePublishedDevelopmentRevert').mockResolvedValue(proof);
    const audit = vi.spyOn(auditChain, 'recordDurable').mockReturnValue({} as never);
    audit.mockImplementationOnce(() => {
      throw new Error('AUDIT_CHAIN_PERSIST_FAILED');
    });
    try {
      const context = makeRoutingContext([
        'reconcile-revert', mission.mission_id, '--tenant-slug', 'acme',
        '--work-item-id', item.item_id, '--revert-commit', proof.revert_commit, '--apply',
      ], 'reconcile-revert');
      context.print = vi.fn();
      await expect(missionControllerRouter.runMissionControllerAction(context))
        .rejects.toThrow('AUDIT_CHAIN_PERSIST_FAILED');
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(context.print).not.toHaveBeenCalled();
      await missionControllerRouter.runMissionControllerAction(context);
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(audit).toHaveBeenCalledTimes(2);
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'mission.convergence_revert_reconciled',
        scope: expect.objectContaining({ tenant_slug: 'acme', project_id: 'PRJ-ACME', mission_id: mission.mission_id }),
        metadata: { work_item_id: item.item_id, ...proof },
      }));
      expect(audit.mock.calls[1]).toEqual(audit.mock.calls[0]);
      expect(context.print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(proof, null, 2));
    } finally {
      load.mockRestore();
      work.mockRestore();
      reconcile.mockRestore();
      audit.mockRestore();
    }
  });

  it("'archive' and '--mission' stay out of positional argument extraction (argv contract)", () => {
    const positionalArgs = extractMissionControllerPositionalArgs([
      'node',
      'dist/scripts/mission_controller.js',
      'archive',
      '--mission',
      'MSN-AL03-POS',
      '--execute',
    ]);
    expect(positionalArgs).toEqual(['archive']);
  });
});

describe('mission controller router — mission ID and help guards', () => {
  function makeGuardContext(argv: string[], action: string) {
    return {
      argv,
      action,
      hasRefresh: false,
      hasDryRun: false,
      getOptionValue: () => undefined,
      parseCsvOption: (() => undefined) as any,
      showHelp: vi.fn(),
    } as any;
  }

  it('short-circuits dispatch help before requiring a mission ID', async () => {
    const context = makeGuardContext(
      ['node', 'dist/scripts/mission_controller.js', 'dispatch-workitems', '--help'],
      'dispatch-workitems'
    );

    await missionControllerRouter.runMissionControllerAction(context);

    expect(context.showHelp).toHaveBeenCalledTimes(1);
  });

  it('rejects dispatch-workitems without a mission ID', async () => {
    const context = makeGuardContext(
      ['node', 'dist/scripts/mission_controller.js', 'dispatch-workitems'],
      'dispatch-workitems'
    );

    await expect(missionControllerRouter.runMissionControllerAction(context)).rejects.toThrow(
      'dispatch-workitems requires a mission ID'
    );
  });

  it.each([
    'status',
    'team',
    'staff',
    'classify',
    'workflow-select',
    'plan-tasks',
    'handoff',
    'kickoff',
  ])('rejects %s without a mission ID', (action) => {
    expect(() => missionControllerRouter.assertMissionIdArgument(action, undefined)).toThrow(
      `${action} requires a mission ID`
    );
  });

  it('surfaces the mission ID convention in missing/invalid ID errors', () => {
    expect(() => missionControllerRouter.assertMissionIdArgument('kickoff', undefined)).toThrow(
      'MSN-LOG-OPT-20260930'
    );
    expect(() => missionControllerRouter.assertMissionIdArgument('start', 'bad id')).toThrow(
      '<PREFIX>-<TOPIC>-<YYYYMMDD>'
    );
  });
});

describe('mission controller router — kickoff verb', () => {
  function makeKickoffContext(positional: string[], options: string[] = [], dryRun = false) {
    const argv = [
      'node',
      'dist/scripts/mission_controller.js',
      'kickoff',
      ...positional,
      ...options,
    ];
    const optionValue = (flag: string, args: string[]) => {
      const index = args.indexOf(flag);
      return index >= 0 ? args[index + 1] : undefined;
    };
    return {
      argv,
      action: 'kickoff',
      arg1: positional[0],
      arg2: positional[1],
      arg3: positional[2],
      hasRefresh: false,
      hasDryRun: dryRun,
      getOptionValue: optionValue,
      parseCsvOption: () => undefined,
      validateMissionStartCreateInput: vi.fn(() => ({ tier: 'public' })),
      startMission: vi.fn(async () => undefined),
      recordRoutingDecisionInMissionState: vi.fn(async () => undefined),
      showHelp: vi.fn(),
      print: vi.fn(),
    } as unknown as MissionControllerRoutingContext & {
      validateMissionStartCreateInput: ReturnType<typeof vi.fn>;
      startMission: ReturnType<typeof vi.fn>;
      recordRoutingDecisionInMissionState: ReturnType<typeof vi.fn>;
      print: ReturnType<typeof vi.fn>;
    };
  }

  it('creates-and-activates through the shared start path', async () => {
    const context = makeKickoffContext(['MSN-KICKOFF-1'], ['--tier', 'public']);

    await missionControllerRouter.runMissionControllerAction(context);

    expect(context.validateMissionStartCreateInput).toHaveBeenCalledWith(
      'kickoff',
      'MSN-KICKOFF-1',
      context.argv
    );
    expect(context.startMission).toHaveBeenCalledTimes(1);
    const [missionId, tier] = context.startMission.mock.calls[0];
    expect(missionId).toBe('MSN-KICKOFF-1');
    expect(tier).toBe('public');
    // kickoff records the START routing sync (auto-create inside startMission),
    // not CREATE — pin the event so the audit semantics can't regress.
    expect(context.recordRoutingDecisionInMissionState).toHaveBeenCalledWith(
      'MSN-KICKOFF-1',
      {},
      'START'
    );
  });

  it('prefixes validation errors with kickoff, not start', async () => {
    const context = makeKickoffContext(
      ['MSN-KICKOFF-ERR'],
      ['--tier', 'public', '--project-id', 'PRJ-X']
    );
    context.validateMissionStartCreateInput = vi.fn(() => {
      throw new Error('kickoff MSN-KICKOFF-ERR: --project-id requires --project-path');
    });

    await expect(missionControllerRouter.runMissionControllerAction(context)).rejects.toThrow(
      /^kickoff MSN-KICKOFF-ERR:/
    );
    expect(context.validateMissionStartCreateInput).toHaveBeenCalledWith(
      'kickoff',
      'MSN-KICKOFF-ERR',
      context.argv
    );
  });

  it('reports kickoff as the action in --dry-run output', async () => {
    const context = makeKickoffContext(['MSN-KICKOFF-DRY'], [], true);

    await missionControllerRouter.runMissionControllerAction(context);

    expect(context.startMission).not.toHaveBeenCalled();
    expect(context.print).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(context.print.mock.calls[0][0] as string);
    expect(payload.action).toBe('kickoff');
    expect(payload.mission_id).toBe('MSN-KICKOFF-DRY');
  });

  it('documents kickoff, the ID convention, and the public-tier hint in help', () => {
    const help = buildHelpText();
    expect(help).toContain('kickoff  <ID>');
    expect(help).toContain('<PREFIX>-<TOPIC>-<YYYYMMDD>');
    expect(help).toContain('--tier public');
  });
});

describe('mission controller router — runtime input boundaries', () => {
  function makeContext(action: string, positional: string[], options: string[] = []) {
    const argv = ['node', 'dist/scripts/mission_controller.js', action, ...positional, ...options];
    const optionValue = (flag: string, args: string[]) => {
      const index = args.indexOf(flag);
      return index >= 0 ? args[index + 1] : undefined;
    };
    return {
      argv,
      action,
      arg1: positional[0],
      arg2: positional[1],
      arg3: positional[2],
      hasRefresh: false,
      hasDryRun: false,
      getOptionValue: optionValue,
      parseCsvOption: (flag: string, args: string[]) => {
        const raw = optionValue(flag, args);
        return raw ? raw.split(',') : undefined;
      },
      recordTask: vi.fn(async () => undefined),
      recordEvidence: vi.fn(async () => undefined),
      recordArtifactReview: vi.fn(async () => undefined),
      listMemoryQueue: vi.fn(),
      promoteMemoryCandidate: vi.fn(async () => undefined),
      promotePendingMemoryCandidates: vi.fn(),
      enqueueMission: vi.fn(async () => undefined),
      showHelp: vi.fn(),
    } as unknown as MissionControllerRoutingContext & {
      recordTask: ReturnType<typeof vi.fn>;
      recordEvidence: ReturnType<typeof vi.fn>;
      recordArtifactReview: ReturnType<typeof vi.fn>;
      listMemoryQueue: ReturnType<typeof vi.fn>;
      promoteMemoryCandidate: ReturnType<typeof vi.fn>;
      promotePendingMemoryCandidates: ReturnType<typeof vi.fn>;
      enqueueMission: ReturnType<typeof vi.fn>;
    };
  }

  it('rejects malformed or non-object record-task details before dispatch', async () => {
    const malformed = makeContext('record-task', ['MSN-BOUNDARY', 'task', '{broken']);
    await expect(missionControllerRouter.runMissionControllerAction(malformed)).rejects.toThrow(
      'record-task details must contain valid JSON'
    );

    const array = makeContext('record-task', ['MSN-BOUNDARY', 'task', '[]']);
    await expect(missionControllerRouter.runMissionControllerAction(array)).rejects.toThrow(
      'record-task details must contain a JSON object'
    );
    expect(array.recordTask).not.toHaveBeenCalled();
  });

  it('routes publish-artifact with its options and requires a mission id', async () => {
    const context = makeContext(
      'publish-artifact',
      ['MSN-BOUNDARY'],
      ['--path', 'evidence/final.html', '--class', 'export', '--name', 'out.html', '--json']
    ) as ReturnType<typeof makeContext> & { publishMissionArtifact: ReturnType<typeof vi.fn> };
    context.publishMissionArtifact = vi.fn(async () => undefined);
    await missionControllerRouter.runMissionControllerAction(context);
    expect(context.publishMissionArtifact).toHaveBeenCalledWith('MSN-BOUNDARY', {
      path: 'evidence/final.html',
      artifactClass: 'export',
      name: 'out.html',
      kind: undefined,
      json: true,
    });
    expect(() =>
      missionControllerRouter.assertMissionIdArgument('publish-artifact', undefined)
    ).toThrow('publish-artifact requires a mission ID');
  });

  it('rejects invalid review and evidence metadata before dispatch', async () => {
    const findings = makeContext(
      'review-task',
      ['MSN-BOUNDARY', 'review', 'agent'],
      ['--findings', '{}']
    );
    await expect(missionControllerRouter.runMissionControllerAction(findings)).rejects.toThrow(
      '--findings must contain a JSON array'
    );

    const evidence = makeContext(
      'record-evidence',
      ['MSN-BOUNDARY', 'task', 'note'],
      ['--actor-type', 'robot']
    );
    await expect(missionControllerRouter.runMissionControllerAction(evidence)).rejects.toThrow(
      '--actor-type must be one of: agent, human, service'
    );
    expect(evidence.recordEvidence).not.toHaveBeenCalled();
  });

  it('requires a value for --knowledge-used before recording evidence', async () => {
    const context = makeContext(
      'record-evidence',
      ['MSN-BOUNDARY', 'task', 'note'],
      ['--knowledge-used']
    );
    await expect(missionControllerRouter.runMissionControllerAction(context)).rejects.toThrow(
      '--knowledge-used requires a comma-separated list'
    );
    expect(context.recordEvidence).not.toHaveBeenCalled();
  });

  it('reports when knowledge use cannot bind to a recorded mission task', async () => {
    const context = makeContext(
      'record-evidence',
      ['MSN-BOUNDARY', 'typo', 'note'],
      ['--knowledge-used', 'knowledge/doc.md']
    );
    context.recordEvidence.mockResolvedValue({ task_id: 'typo' });
    context.print = vi.fn();
    await missionControllerRouter.runMissionControllerAction(context);
    expect(context.print).toHaveBeenCalledWith({
      task_id: 'typo',
      knowledge_usage: [{ reference: 'knowledge/doc.md', status: 'task_not_recorded' }],
    });
  });

  it('rejects invalid memory and queue enum values before dispatch', async () => {
    const memory = makeContext('memory-queue', ['unknown']);
    await expect(missionControllerRouter.runMissionControllerAction(memory)).rejects.toThrow(
      'memory-queue status must be one of: queued, approved, rejected, promoted'
    );

    const promote = makeContext('memory-promote', ['candidate'], ['--execution-role', 'operator']);
    await expect(missionControllerRouter.runMissionControllerAction(promote)).rejects.toThrow(
      '--execution-role must be one of: mission_controller, chronos_gateway'
    );

    const enqueue = makeContext('enqueue', ['MSN-BOUNDARY', 'private']);
    await expect(missionControllerRouter.runMissionControllerAction(enqueue)).rejects.toThrow(
      'mission tier must be one of: personal, confidential, public'
    );
    expect(enqueue.enqueueMission).not.toHaveBeenCalled();

    const malformedPriority = makeContext('enqueue', ['MSN-BOUNDARY', 'public', '12junk']);
    await expect(
      missionControllerRouter.runMissionControllerAction(malformedPriority)
    ).rejects.toThrow('enqueue priority must be an integer');
    expect(malformedPriority.enqueueMission).not.toHaveBeenCalled();
  });

  it('KL-04/KL-05: validates --approval-channel and forwards --target-root', async () => {
    const badChannel = Object.assign(
      makeContext('memory-approve', ['MEM-1'], ['--approval-channel', 'merge_bot']),
      { approveMemoryCandidate: vi.fn() }
    );
    await expect(missionControllerRouter.runMissionControllerAction(badChannel)).rejects.toThrow(
      '--approval-channel must be one of: steward, pr_review'
    );
    expect(badChannel.approveMemoryCandidate).not.toHaveBeenCalled();

    const prReview = Object.assign(
      makeContext('memory-approve', ['MEM-1'], ['--approval-channel', 'pr_review']),
      { approveMemoryCandidate: vi.fn() }
    );
    await missionControllerRouter.runMissionControllerAction(prReview);
    expect(prReview.approveMemoryCandidate.mock.calls[0][7]).toBe('pr_review');

    const promote = makeContext('memory-promote', ['MEM-1'], ['--target-root', '/wt/pr']);
    await missionControllerRouter.runMissionControllerAction(promote);
    expect(promote.promoteMemoryCandidate.mock.calls[0][5]).toBe('/wt/pr');

    const pending = makeContext(
      'memory-promote-pending',
      [],
      ['--target-root', '/wt/pr', '--mission', 'MSN-KL-05']
    );
    await missionControllerRouter.runMissionControllerAction(pending);
    expect(pending.promotePendingMemoryCandidates.mock.calls[0][0]).toMatchObject({
      targetRoot: '/wt/pr',
      missionId: 'MSN-KL-05',
    });
  });
});
