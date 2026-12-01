import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runBrowserDelegateCommand } from './cli-browser-delegate.js';

const delegation = vi.hoisted(() => ({
  answerBrowserOperatorQuestion: vi.fn(),
  askBrowserOperatorQuestion: vi.fn(),
  applyBrowserOperatorConfirm: vi.fn(),
  bindBrowserOperatorSession: vi.fn(),
  cancelBrowserOperatorJob: vi.fn(),
  listBrowserOperatorJobs: vi.fn(() => []),
  loadBrowserOperatorJob: vi.fn(),
  projectBrowserOperatorStatus: vi.fn(
    (job: { job_id: string; status: string; goal: string; session_id?: string }) => ({
      job_id: job.job_id,
      specialist_id: 'browser-operator',
      status: job.status,
      goal: job.goal,
      allowed_origins: ['https://example.com'],
      session_bound: Boolean(job.session_id),
      active_role: 'browser',
      open_questions: [] as string[],
      credential_use_count: 0,
      updated_at: '2026-12-01T00:00:00.000Z',
    })
  ),
  proposeBrowserOperatorConfirm: vi.fn(),
  releaseBrowserOperatorRole: vi.fn(),
  reportBrowserOperatorJob: vi.fn(),
  requestBrowserOperatorHumanActuation: vi.fn(),
  resumeBrowserOperatorHumanActuation: vi.fn(),
  spawnBrowserOperatorRole: vi.fn(),
  submitBrowserOperatorJob: vi.fn(),
  useBrowserOperatorLoginCredential: vi.fn(),
  createObserveDrivePolicy: vi.fn(() => vi.fn()),
  createLoginAwareDrivePolicy: vi.fn(() => vi.fn()),
  runBrowserOperatorDrive: vi.fn(),
  BROWSER_OPERATOR_MFA_RESUME_CHECK: 'passkey or MFA completed',
  buildBrowserOperatorHandoffResumeCommand: vi.fn(
    (jobId: string, observation = 'passkey or MFA completed') =>
      `pnpm kyberion browser delegate handoff resume ${jobId} --observation "${observation}"`
  ),
}));
vi.mock('@agent/shared-vision/browser-operator-delegation', () => delegation);
vi.mock('@agent/shared-vision/browser-site-credentials', () => ({
  registerBrowserSiteCredential: vi.fn(),
}));
const mailbox = vi.hoisted(() => ({
  requestBrowserBridgeCredentialCapture: vi.fn(),
  awaitBrowserBridgeResponse: vi.fn(),
}));
vi.mock('@agent/shared-vision/browser-bridge-mailbox', () => mailbox);
const controlService = vi.hoisted(() => ({
  enqueueSessionStep: vi.fn(),
  awaitStepResult: vi.fn(),
}));
vi.mock('@agent/shared-vision/browser-control-service', () => controlService);
vi.mock('@agent/core/authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/authority')>();
  return {
    ...actual,
    withExecutionContext: vi.fn((_c: string, fn: () => unknown) => fn()),
    withExecutionContextAsync: vi.fn(async (_c: string, fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('@agent/core/foundation/json', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/foundation/json')>();
  return {
    ...actual,
    readJson: vi.fn(() => ({
      version: 1,
      goal: 'Report the example.com title',
      constraints: ['Stay on example.com'],
      stop_conditions: ['Title captured'],
      allowed_origins: ['https://example.com'],
      report_fields: ['title'],
    })),
  };
});

vi.mock('./cli-browser-bridge.js', () => ({
  resolveBrowserBridgeActor: () => 'agent:test',
}));

function capture() {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

beforeEach(() => {
  vi.clearAllMocks();
  delegation.listBrowserOperatorJobs.mockReturnValue([]);
  delegation.projectBrowserOperatorStatus.mockImplementation(
    (job: { job_id: string; status: string; goal: string; session_id?: string }) => ({
      job_id: job.job_id,
      specialist_id: 'browser-operator',
      status: job.status,
      goal: job.goal,
      allowed_origins: ['https://example.com'],
      session_bound: Boolean(job.session_id),
      active_role: 'browser',
      open_questions: [] as string[],
      credential_use_count: 0,
      updated_at: '2026-12-01T00:00:00.000Z',
      ...(job.status === 'done'
        ? {
            final_report: {
              status: 'done',
              summary: 'Captured title',
              fields: { title: 'Example Domain' },
            },
          }
        : {}),
    })
  );
});

describe('browser delegate CLI', () => {
  it('submits a brief through the delegation contract', async () => {
    delegation.submitBrowserOperatorJob.mockReturnValue({
      job_id: 'BOD-11111111-1111-4111-8111-111111111111',
      status: 'queued',
      goal: 'Report the example.com title',
    });
    const out = capture();
    await runBrowserDelegateCommand(
      ['submit', '--brief', 'active/shared/tmp/brief.json', '--json'],
      out.print
    );
    expect(delegation.submitBrowserOperatorJob).toHaveBeenCalledOnce();
    expect(JSON.parse(out.lines.join('')).job_id).toBe('BOD-11111111-1111-4111-8111-111111111111');
  });

  it('binds a session and reports done', async () => {
    delegation.bindBrowserOperatorSession.mockReturnValue({
      job_id: 'BOD-11111111-1111-4111-8111-111111111111',
      status: 'running',
      goal: 'Report the example.com title',
      session_id: 'BCS-22222222-2222-4222-8222-222222222222',
    });
    delegation.reportBrowserOperatorJob.mockReturnValue({
      job_id: 'BOD-11111111-1111-4111-8111-111111111111',
      status: 'done',
      goal: 'Report the example.com title',
      session_id: 'BCS-22222222-2222-4222-8222-222222222222',
    });

    const bound = capture();
    await runBrowserDelegateCommand(
      [
        'bind',
        'BOD-11111111-1111-4111-8111-111111111111',
        '--session',
        'BCS-22222222-2222-4222-8222-222222222222',
        '--json',
      ],
      bound.print
    );
    expect(JSON.parse(bound.lines.join('')).status).toBe('running');

    const done = capture();
    await runBrowserDelegateCommand(
      [
        'report',
        'BOD-11111111-1111-4111-8111-111111111111',
        '--status',
        'done',
        '--summary',
        'Captured title',
        '--fields-json',
        JSON.stringify({ title: 'Example Domain' }),
        '--json',
      ],
      done.print
    );
    expect(JSON.parse(done.lines.join('')).status).toBe('done');
    expect(delegation.reportBrowserOperatorJob).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'done',
        fields: { title: 'Example Domain' },
      })
    );
  });

  it('run exits 0 on intentional human pause', async () => {
    delegation.runBrowserOperatorDrive.mockResolvedValue({
      job: {
        job_id: 'BOD-11111111-1111-4111-8111-111111111111',
        status: 'awaiting_human_actuation',
        goal: 'Report the example.com title',
        session_id: 'BCS-22222222-2222-4222-8222-222222222222',
      },
      status: 'awaiting_human_actuation',
      steps_run: 1,
      paused: { mode: 'awaiting_human_actuation', detail: 'need_host_permission' },
    });
    const out = capture();
    await runBrowserDelegateCommand(
      ['run', 'BOD-11111111-1111-4111-8111-111111111111', '--json'],
      out.print
    );
    expect(JSON.parse(out.lines.join('')).status).toBe('awaiting_human_actuation');
  });

  it('run exits non-zero when blocked', async () => {
    delegation.runBrowserOperatorDrive.mockResolvedValue({
      job: {
        job_id: 'BOD-11111111-1111-4111-8111-111111111111',
        status: 'blocked',
        goal: 'Report the example.com title',
      },
      status: 'blocked',
      steps_run: 0,
      summary: 'max_steps',
    });
    await expect(
      runBrowserDelegateCommand(
        ['run', 'BOD-11111111-1111-4111-8111-111111111111', '--json'],
        () => {}
      )
    ).rejects.toThrow(/drive ended blocked/);
  });

  it('credential capture queues a Side Panel dialog without waiting by default', async () => {
    mailbox.requestBrowserBridgeCredentialCapture.mockReturnValue({
      request_id: 'BBR-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      payload: { origin: 'https://example.com' },
    });
    const out = capture();
    await runBrowserDelegateCommand(
      ['credential', 'capture', '--origin', 'https://example.com', '--json'],
      out.print
    );
    expect(JSON.parse(out.lines.join('')).status).toBe('capture_pending');
    expect(JSON.parse(out.lines.join('')).human_action).toMatch(/Side Panel/);
  });

  it('credential use requires refs and applies sealed fill via onMaterial', async () => {
    delegation.loadBrowserOperatorJob.mockReturnValue({
      job_id: 'BOD-11111111-1111-4111-8111-111111111111',
      status: 'running',
      goal: 'Login',
      session_id: 'BCS-22222222-2222-4222-8222-222222222222',
      active_role: 'login',
    });
    controlService.enqueueSessionStep
      .mockReturnValueOnce({ status: 'queued', request_id: 'BBR-user' })
      .mockReturnValueOnce({ status: 'queued', request_id: 'BBR-pass' });
    controlService.awaitStepResult.mockResolvedValue({ status: 'completed', response: {} });
    delegation.useBrowserOperatorLoginCredential.mockImplementation(
      async (input: {
        onMaterial: (m: { username: string; password: string; origin: string }) => Promise<void>;
      }) => {
        await input.onMaterial({
          username: 'donor@example.com',
          password: 'secret',
          origin: 'https://example.com',
        });
        return {
          job: {
            job_id: 'BOD-11111111-1111-4111-8111-111111111111',
            status: 'running',
            goal: 'Login',
            session_id: 'BCS-22222222-2222-4222-8222-222222222222',
          },
          username: 'donor@example.com',
          origin: 'https://example.com',
          filled: true,
        };
      }
    );

    await expect(
      runBrowserDelegateCommand(
        [
          'credential',
          'use',
          'BOD-11111111-1111-4111-8111-111111111111',
          '--handle',
          'BCRD-33333333-3333-4333-8333-333333333333',
          '--json',
        ],
        () => {}
      )
    ).rejects.toThrow(/username-ref/);

    const out = capture();
    await runBrowserDelegateCommand(
      [
        'credential',
        'use',
        'BOD-11111111-1111-4111-8111-111111111111',
        '--handle',
        'BCRD-33333333-3333-4333-8333-333333333333',
        '--username-ref',
        '@email',
        '--password-ref',
        '@pass',
        '--json',
      ],
      out.print
    );
    expect(controlService.enqueueSessionStep).toHaveBeenCalledTimes(2);
    expect(JSON.parse(out.lines.join('')).filled).toBe(true);
  });
});
