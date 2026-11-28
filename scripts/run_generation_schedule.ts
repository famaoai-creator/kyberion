import * as path from 'node:path';
import { assertSafeRepositoryPath, safeExistsSync } from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import {
  registerGenerationSchedule,
  findGenerationSchedulePath,
  readGenerationSchedule,
  runGenerationScheduleAction as runGovernedGenerationScheduleAction,
  GENERATION_SCHEDULER_AUTHORITY,
} from '@agent/core/generation-scheduler';
import { normalizeEventScope, type EventScopeInput } from '@agent/core/event-scope';
import { assertProtocolServiceRegistered } from '@agent/core/protocol-service-registry';
import { recordProtocolServiceLifecycleBestEffort } from '@agent/core/protocol-service-lifecycle';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/governance';
import { currentScope } from '@agent/core/scope-context';
import { scopedCompletionFeedback } from './lib/scoped-completion-feedback.js';
import { createStandardYargs } from '@agent/core/cli-utils';
import { defineScript, isDirectScript, stripSharedScriptFlags } from './lib/harness.js';

/**
 * EV-01: this script used to carry a full second copy of the tick logic
 * (reconcile → dependency check → due check → submit), and since the daemon
 * invokes `dist/scripts/run_generation_schedule.js --action tick`, that copy —
 * not the one in libs/core — was the code that actually fired. The two drifted:
 * the library gained the trigger gate, the script kept firing ungoverned.
 *
 * The CLI now owns only argument handling and `register`; `list`/`tick`
 * delegate to the single governed implementation in
 * `libs/core/daemon/generation-scheduler.ts`, which holds the leader lease, the
 * TriggerRunner idempotency gate, and the `generation_scheduler` authority.
 */
export async function runGenerationScheduleAction(argv: {
  action: string;
  input?: string;
  schedule?: string;
  scope?: EventScopeInput;
}) {
  assertProtocolServiceRegistered('generation-scheduler');
  const lifecycleScope = argv.scope || { scope_kind: 'system' as const, tier: 'public' as const };
  const recordHealthy = () =>
    recordProtocolServiceLifecycleBestEffort({
      serviceId: 'generation-scheduler',
      action: 'health_check',
      status: 'healthy',
      scope: lifecycleScope,
      actorRole: 'infrastructure_sentinel',
      principal: { kind: 'service', id: 'generation-scheduler' },
      requestedBy: 'generation-scheduler',
      metadata: { action: argv.action },
    });
  switch (argv.action) {
    case 'register': {
      if (!argv.input) throw new Error('register requires --input');
      return withExecutionContext('surface_runtime', () => {
        const inputPath = String(argv.input);
        const logicalPath = assertSafeRepositoryPath(
          path.isAbsolute(inputPath) ? inputPath : pathResolver.resolve(inputPath)
        );
        if (!safeExistsSync(logicalPath))
          throw new Error(`schedule file not found: ${logicalPath}`);
        const result = registerGenerationSchedule(logicalPath);
        recordHealthy();
        return result;
      });
    }
    case 'list':
    case 'tick': {
      // The library re-enters its own execution context; running inside the
      // same role here keeps a child process spawned mid-tick on the same
      // authority (buildExecutionEnv() / buildSafeExecEnv() follow the scope,
      // DR-01 delegates it under SYSTEM_ROLE). process.env is never rewritten.
      const action = argv.action; // narrowed to 'list' | 'tick' outside the closure
      const result = await withExecutionContextAsync(
        GENERATION_SCHEDULER_AUTHORITY.authority_role,
        () =>
          runGovernedGenerationScheduleAction({
            action,
            ...(argv.schedule ? { schedule: argv.schedule } : {}),
            ...(argv.scope ? { scope: argv.scope } : {}),
          })
      );
      recordHealthy();
      return result;
    }
    default:
      throw new Error(`Unsupported action: ${argv.action}`);
  }
}

function readGenerationScheduleResult(argv: {
  schedule?: string;
  scope?: EventScopeInput;
  outcome?: string;
  jobId?: string;
}) {
  if (argv.scope || !argv.schedule || !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(argv.schedule))
    throw new Error('[GENERATION_RESULT] Select scope and provide the schedule ID');
  const selected = currentScope();
  if (selected.tier === 'personal') throw new Error('[GENERATION_RESULT_UNAVAILABLE]');
  const scopeKind = selected.session_id
    ? 'session'
    : selected.task_id
      ? 'task'
      : selected.mission_id
        ? 'mission'
        : selected.project_id
          ? 'project'
          : selected.organization_id
            ? 'organization'
            : selected.tenant_slug
              ? 'tenant'
              : 'system';
  const schedule = readGenerationSchedule(
    findGenerationSchedulePath(argv.schedule, {
      ...selected,
      scope_kind: scopeKind,
    })
  );
  const stored = normalizeEventScope(schedule.scope ?? { tier: 'public', scope_kind: 'system' });
  const scopeKeys = [
    'tier',
    'tenant_slug',
    'organization_id',
    'project_id',
    'mission_id',
    'task_id',
    'session_id',
  ] as const;
  if (
    schedule.schedule_id !== argv.schedule ||
    scopeKeys.some((key) => stored[key] !== selected[key])
  )
    throw new Error('[GENERATION_RESULT_UNAVAILABLE]');
  const jobId = schedule.last_job_id;
  if (argv.outcome && (!jobId || argv.jobId !== jobId))
    throw new Error('[GENERATION_RESULT_CHANGED] Reload the schedule result');
  return {
    schedule_id: schedule.schedule_id,
    job_id: jobId,
    status: schedule.last_job_status ?? 'unrecorded',
    ...(jobId
      ? scopedCompletionFeedback({
          terminal: schedule.last_job_status === 'succeeded' && Boolean(schedule.last_completed_at),
          kind: 'generation',
          id: schedule.schedule_id,
          revision: jobId,
          scope: selected,
          argv: [
            'pnpm',
            'generation:schedule',
            '--action',
            'result',
            '--schedule',
            schedule.schedule_id,
            '--job-id',
            jobId,
          ],
          outcome: argv.outcome,
        })
      : {}),
  };
}

export async function main(args: string[] = [], print: (value: unknown) => void = () => undefined) {
  const argv = await createStandardYargs(['node', 'run_generation_schedule', ...args])
    .option('action', {
      type: 'string',
      choices: ['register', 'list', 'tick', 'result'],
      demandOption: true,
    })
    .option('input', { alias: 'i', type: 'string' })
    .option('schedule', { type: 'string' })
    .option('job-id', { type: 'string' })
    .option('outcome', { type: 'string', choices: ['helpful', 'missed'] as const })
    .option('scope-kind', { type: 'string' })
    .option('tier', { type: 'string' })
    .option('tenant-slug', { type: 'string' })
    .option('organization-id', { type: 'string' })
    .option('project-id', { type: 'string' })
    .option('mission-id', { type: 'string' })
    .option('task-id', { type: 'string' })
    .option('session-id', { type: 'string' })
    .parseSync();
  const scopeValues: EventScopeInput = {
    ...(argv.scopeKind
      ? { scope_kind: String(argv.scopeKind) as EventScopeInput['scope_kind'] }
      : {}),
    ...(argv.tier ? { tier: String(argv.tier) as EventScopeInput['tier'] } : {}),
    ...(argv.tenantSlug ? { tenant_slug: String(argv.tenantSlug) } : {}),
    ...(argv.organizationId ? { organization_id: String(argv.organizationId) } : {}),
    ...(argv.projectId ? { project_id: String(argv.projectId) } : {}),
    ...(argv.missionId ? { mission_id: String(argv.missionId) } : {}),
    ...(argv.taskId ? { task_id: String(argv.taskId) } : {}),
    ...(argv.sessionId ? { session_id: String(argv.sessionId) } : {}),
  };
  const scope = Object.keys(scopeValues).length > 0 ? normalizeEventScope(scopeValues) : undefined;
  if (argv.action === 'result') {
    print(
      readGenerationScheduleResult({
        schedule: argv.schedule,
        scope,
        outcome: argv.outcome,
        jobId: argv['job-id'],
      })
    );
    return;
  }
  const result = await runGenerationScheduleAction({
    action: String(argv.action),
    input: argv.input ? String(argv.input) : undefined,
    schedule: argv.schedule ? String(argv.schedule) : undefined,
    ...(scope ? { scope } : {}),
  });

  print(result);
}

if (
  isDirectScript(import.meta.url, 'run_generation_schedule.ts') ||
  isDirectScript(import.meta.url, 'run_generation_schedule.js')
)
  void defineScript({
    name: 'generation-schedule',
    flags: ['json', 'quiet'],
    run({ argv, print }) {
      return main(stripSharedScriptFlags(argv), print);
    },
  })();
