import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  pathResolver,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core';
import * as secureIo from '@agent/core/secure-io';
import { physicalScopedPath } from '@agent/core/physical-namespace';
import { describeTaskRun, main } from '../scripts/task/task_run.js';

const executeFixture = vi.hoisted(() => vi.fn());
vi.mock('../scripts/run_pipeline.js', () => ({ executePipelineFile: executeFixture }));

const PROFILE_PATH = pathResolver.rootResolve(
  'knowledge/personal/task-profiles/task-run-profile.json'
);
const OUTSIDE_PERSONAL_PROFILE = pathResolver.rootResolve(
  'active/shared/tmp/task-run-profile.json'
);
const OVERRIDE_SCENARIO_DIR = pathResolver.rootResolve('active/shared/tmp/task-run-scenarios');

describe('task run contract', () => {
  const originalPersona = process.env.KYBERION_BASE_ROLE;
  const originalRole = process.env.MISSION_ROLE;

  beforeEach(() => {
    process.env.KYBERION_BASE_ROLE = 'sovereign';
    process.env.MISSION_ROLE = 'sovereign_concierge';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (safeExistsSync(PROFILE_PATH)) safeRmSync(PROFILE_PATH);
    if (safeExistsSync(OUTSIDE_PERSONAL_PROFILE)) safeRmSync(OUTSIDE_PERSONAL_PROFILE);
    if (safeExistsSync(OVERRIDE_SCENARIO_DIR))
      safeRmSync(OVERRIDE_SCENARIO_DIR, { recursive: true, force: true });
    if (originalPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
    else process.env.KYBERION_BASE_ROLE = originalPersona;
    if (originalRole === undefined) delete process.env.MISSION_ROLE;
    else process.env.MISSION_ROLE = originalRole;
  });

  it('runs a reviewed draft with only declared profile parameters and a personal result path', async () => {
    vi.stubEnv('KYBERION_NHI_ID', 'user:task-run-fixture');
    try {
      safeWriteFile(
        PROFILE_PATH,
        JSON.stringify({
          scenario_id: 'email-filter-and-organize',
          answers: {
            provider: 'fixture-provider',
            target_query: 'fixture query',
            classification_rule: 'fixture rule',
            destination_label: 'fixture label',
            output_path: 'active/shared/tmp/not-allowed.md',
          },
        })
      );
      executeFixture.mockResolvedValue({ status: 'succeeded', runId: 'fixture-run' });
      const print = vi.fn();
      await main(['email-filter-and-organize', '--profile', PROFILE_PATH, '--execute'], print);
      const [pipeline, options] = executeFixture.mock.calls.at(-1)!;
      expect(pipeline).toContain('email-filter-and-organize-workflow.json');
      expect(options.context.output_path).toMatch(
        /^active\/shared\/artifacts\/personal\/shared\/owners\//
      );
      expect(options.context.provider).toBe('fixture-provider');
      expect(options.payloadScope).toEqual({ tier: 'personal' });
      expect(() => options.validateLoadedPipeline({}, 'changed draft')).toThrow(
        /TASK_PIPELINE_REVIEW_REQUIRED/
      );
      expect(print).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'succeeded',
          dryRun: false,
          run_id: 'fixture-run',
          artifact_path: options.context.output_path,
        })
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('binds all email triage outputs to one run and refuses unsupported profile options', async () => {
    vi.stubEnv('KYBERION_NHI_ID', 'user:task-run-fixture');
    try {
      const answers = { mailbox: 'inbox', reply_policy: 'draft only' };
      const argv = ['daily-email-triage', '--profile', PROFILE_PATH, '--execute'];
      const save = (values: Record<string, unknown>) =>
        safeWriteFile(
          PROFILE_PATH,
          JSON.stringify({ scenario_id: 'daily-email-triage', answers: values })
        );
      save({ ...answers, ignored_senders: ['private@example.test'] });
      await expect(main(argv)).rejects.toThrow(/ignored_senders is unavailable/);
      save({ ...answers, mailbox: 'another-account' });
      await expect(main(argv)).rejects.toThrow(/Set mailbox to "inbox"/);
      save(answers);
      executeFixture.mockResolvedValue({ status: 'succeeded', runId: 'fixture-run' });
      const print = vi.fn();
      await main(argv, print);
      const [pipeline, { context, validateLoadedPipeline }] = executeFixture.mock.lastCall!;
      expect(() =>
        validateLoadedPipeline({}, safeReadFile(pipeline, { encoding: 'utf8' }))
      ).not.toThrow();
      expect(context.triage_output_path).toMatch(/owners\/.+\/email-triage\.md$/);
      expect(context.reply_drafts_path).toBe(
        context.triage_output_path.replace('email-triage.md', 'reply-drafts.json')
      );
      expect(print).toHaveBeenCalledWith(
        expect.objectContaining({
          artifact_paths: [context.triage_output_path, context.reply_drafts_path],
        })
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects a meeting transcript outside the owner artifact scope before dispatch', async () => {
    const owner = 'user:meeting-task-fixture';
    vi.stubEnv('KYBERION_NHI_ID', owner);
    const directory = physicalScopedPath(
      'active/shared/artifacts',
      { tier: 'personal', scope_kind: 'system', nhi_id: owner },
      'task-run-test'
    );
    try {
      const argv = ['meeting-action-items', '--profile', PROFILE_PATH, '--execute'];
      const save = (transcript_path: string) =>
        safeWriteFile(
          PROFILE_PATH,
          JSON.stringify({ scenario_id: 'meeting-action-items', answers: { transcript_path } })
        );
      save(PROFILE_PATH);
      await expect(main(argv)).rejects.toThrow(
        /must be a regular file in your personal artifact scope/
      );
      safeMkdir(directory, { recursive: true });
      const transcriptPath = directory + '/transcript.txt';
      safeWriteFile(transcriptPath, 'Synthetic note');
      save(transcriptPath);
      executeFixture.mockResolvedValue({ status: 'succeeded', runId: 'fixture-run' });
      await main(argv);
      const [pipeline, options] = executeFixture.mock.lastCall!;
      expect(options.context.transcript_path).toBe(transcriptPath);
      expect(options.context.action_items_path).toContain('/action-items-extracted.json');
      expect(options.context.speaker_fairness_path).toContain('/speaker-fairness.json');
      expect(options.payloadScope).toEqual({ tier: 'personal' });
      expect(() =>
        options.validateLoadedPipeline({}, safeReadFile(pipeline, { encoding: 'utf8' }))
      ).not.toThrow();
    } finally {
      safeRmSync(directory, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it('uses a private per-run evidence directory for the weekly digest', async () => {
    const owner = 'user:weekly-task-fixture';
    vi.stubEnv('KYBERION_NHI_ID', owner);
    const directory = physicalScopedPath(
      'active/shared/artifacts',
      { tier: 'personal', scope_kind: 'system', nhi_id: owner },
      'task-run-test'
    );
    try {
      safeMkdir(directory, { recursive: true });
      const digest_input_path = directory + '/updates.json';
      safeWriteFile(digest_input_path, '{}');
      safeWriteFile(
        PROFILE_PATH,
        JSON.stringify({
          scenario_id: 'weekly-executive-digest',
          answers: {
            digest_input_path,
            target_projects: ['A'],
            metrics_of_interest: ['latency'],
            red_flag_thresholds: {},
            notification_destination: 'operator inbox',
          },
        })
      );
      executeFixture.mockResolvedValue({ status: 'succeeded', runId: 'digest-fixture' });
      const print = vi.fn();
      await main(['weekly-executive-digest', '--profile', PROFILE_PATH, '--execute'], print);
      const [pipeline, options] = executeFixture.mock.lastCall!;
      const root = options.context.mission_evidence_dir;
      expect(root).toMatch(/owners\/.+\/task-scenarios\//);
      expect(options.context.digest_input_path).toBe(digest_input_path);
      expect(options.context.metrics_of_interest).toEqual(['latency']);
      expect(() =>
        options.validateLoadedPipeline({}, safeReadFile(pipeline, { encoding: 'utf8' }))
      ).not.toThrow();
      expect(print).toHaveBeenCalledWith(
        expect.objectContaining({
          artifact_paths: [
            root + '/weekly-executive-digest.md',
            root + '/weekly-executive-risks.json',
          ],
        })
      );
    } finally {
      safeRmSync(directory, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it('refuses proposal drafts whose tenant is outside the selected operator scope', async () => {
    safeWriteFile(
      PROFILE_PATH,
      JSON.stringify({
        scenario_id: 'meeting-to-proposal-pptx',
        answers: {
          tenant_slug: 'other-tenant',
          audience: 'customer',
          meeting_notes_file: PROFILE_PATH,
        },
      })
    );
    await expect(
      main(['meeting-to-proposal-pptx', '--profile', PROFILE_PATH, '--execute'])
    ).rejects.toThrow(/Select the matching tenant with a verified operator membership/);
  });

  it('accepts the harness JSON flag and returns a structured preview without dispatching', async () => {
    const print = vi.fn();
    executeFixture.mockClear();
    await main(['sales-inbound-response', '--dry-run', '--json'], print, true);
    expect(print.mock.calls[0]?.[0]).toMatchObject({
      status: 'ok',
      scenarioId: 'sales-inbound-response',
      dryRun: true,
      plan: expect.any(String),
    });
    expect(executeFixture).not.toHaveBeenCalled();
  });

  it('keeps the public preview reachable when the personal profile cannot be inspected', () => {
    const exists = secureIo.safeExistsSync;
    vi.spyOn(secureIo, 'safeExistsSync').mockImplementation((file) => {
      if (file.endsWith('task-profiles/sales-inbound-response.json'))
        throw new Error('[ROLE_VIOLATION] Personal profile is unavailable');
      return exists(file);
    });
    const plan = describeTaskRun('sales-inbound-response');
    expect(plan).toContain('Profile access: unverified');
    expect(plan).toContain('pnpm kyberion onboarding check --json');
    expect(plan).toContain('Expected result:');
    expect(plan).not.toContain('--execute');
  });

  it('prints a dry-run execution plan for a configured scenario', async () => {
    safeWriteFile(
      PROFILE_PATH,
      `${JSON.stringify({ mailbox: 'inbox', reply_policy: 'draft only' }, null, 2)}\n`
    );
    // main() now routes output through an explicit print sink (SX-05
    // governed-printer pass) rather than calling console.log itself.
    const captured: unknown[] = [];

    await main(['daily-email-triage', '--profile', PROFILE_PATH, '--dry-run'], (value) =>
      captured.push(value)
    );

    const output = captured.map((value) => String(value)).join('\n');
    expect(output).toContain('TaskScenario: daily-email-triage');
    expect(output).toContain('Status: dry-run only; no external side effects');
    expect(output).toContain(
      'Pipeline template: knowledge/product/pipeline-templates/email-triage-workflow.json'
    );
    expect(output).toContain('Inputs:');
    expect(output).toContain('- Sources: gmail');
    expect(output).toContain(`- Profile: ${PROFILE_PATH}`);
    expect(output).toContain('Profile loaded: yes');
    expect(output).toContain('Expected result:');
    expect(output).toContain('- email-triage.md');
    expect(output).toContain('Location: owner-only Artifact directory');
    expect(output).toContain('- reply-drafts.json');
    expect(output).toContain('Approval required before:');
    expect(output).toContain('Next actions:');
    expect(output).toContain('- 1. Review the plan and expected artifacts.');
  });

  it('preserves already-qualified artifact paths as-is', () => {
    safeMkdir(OVERRIDE_SCENARIO_DIR, { recursive: true });
    safeWriteFile(
      pathResolver.rootResolve('active/shared/tmp/task-run-scenarios/qualified-artifacts.json'),
      `${JSON.stringify(
        {
          id: 'qualified-artifacts',
          title: 'Qualified artifact test',
          description: 'Checks that active/... artifact paths stay intact.',
          trigger: { type: 'manual', prompt: 'test' },
          input: { sources: ['gmail'], required_params: [], optional_params: [] },
          first_run: {
            reasoning_required: false,
            questions: ['n/a'],
            profile_output: 'knowledge/personal/task-profiles/task-run-profile.json',
          },
          repeat_run: {
            pipeline_template: 'knowledge/product/pipeline-templates/email-triage-workflow.json',
            params_from_profile: false,
          },
          result: {
            artifacts: ['active/shared/tmp/already-qualified.json'],
            summary_format: 'json',
          },
          approval_boundary: { required_for: [], default_action: 'notify-only' },
        },
        null,
        2
      )}\n`
    );
    const originalEnv = process.env.KYBERION_TASK_SCENARIO_DIR;
    process.env.KYBERION_TASK_SCENARIO_DIR = OVERRIDE_SCENARIO_DIR;

    try {
      const plan = describeTaskRun('qualified-artifacts');

      expect(plan).toContain('Likely path: active/shared/tmp/already-qualified.json');
    } finally {
      if (originalEnv === undefined) delete process.env.KYBERION_TASK_SCENARIO_DIR;
      else process.env.KYBERION_TASK_SCENARIO_DIR = originalEnv;
    }
  });

  it('fails gracefully when the scenario id is unknown', async () => {
    await expect(main(['unknown-scenario', '--dry-run'])).rejects.toThrow(
      'Unknown TaskScenario: unknown-scenario'
    );
  });

  it('previews setup without a profile and requires one for execution', async () => {
    const captured: unknown[] = [];

    await main(['daily-email-triage', '--profile', PROFILE_PATH, '--dry-run'], (value) =>
      captured.push(value)
    );
    await expect(
      main(['daily-email-triage', '--profile', PROFILE_PATH, '--execute'])
    ).rejects.toThrow(
      'Missing profile for daily-email-triage. Run pnpm task:init daily-email-triage first.'
    );

    const output = captured.map((value) => String(value)).join('\n');
    expect(output).toContain('Next actions:');
    expect(output).toContain('Run pnpm task:init daily-email-triage to create the profile.');
  });

  it('rejects profile paths outside the workspace', async () => {
    // secure-io's repository-root boundary (assertSafeRepositoryPath) now
    // fails closed on an escaping path before task_run's own
    // workspace-relative check ever runs, so the observable error is the
    // RESOURCE_PATH_SCOPE contract's message, not the domain-specific one.
    await expect(
      main(['daily-email-triage', '--profile', '../escape.json', '--dry-run'])
    ).rejects.toThrow('[RESOURCE_PATH_SCOPE] resource path is outside the repository root:');
  });

  it('rejects profile overrides outside the personal task-profile directory', async () => {
    safeWriteFile(OUTSIDE_PERSONAL_PROFILE, `${JSON.stringify({ mailbox: 'inbox' }, null, 2)}\n`);

    await expect(
      main(['daily-email-triage', '--profile', OUTSIDE_PERSONAL_PROFILE, '--dry-run'])
    ).rejects.toThrow('Profile path must stay within knowledge/personal/task-profiles/:');
  });

  it('can describe a task run directly for callers that want the rendered plan', () => {
    safeMkdir(pathResolver.rootResolve('active/shared/tmp'), { recursive: true });
    safeWriteFile(PROFILE_PATH, `${JSON.stringify({ mailbox: 'inbox' }, null, 2)}\n`);
    const plan = describeTaskRun('daily-email-triage', PROFILE_PATH);
    expect(plan).toContain('TaskScenario: daily-email-triage');
    expect(plan).toContain('Status: dry-run only; no external side effects');
    expect(plan).toContain('Inputs:');
    expect(plan).toContain('Next actions:');
  });
});
