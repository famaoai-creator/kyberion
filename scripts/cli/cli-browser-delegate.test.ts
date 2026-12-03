import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_DELEGATE_USAGE, runBrowserDelegateCommand } from './cli-browser-delegate.js';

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
  readDriveSnapshot: vi.fn(),
  compareBrowserOperatorRecheck: vi.fn(),
  verifyBrowserOperatorResumeSnapshot: vi.fn(),
  spawnBrowserOperatorRole: vi.fn(),
  submitBrowserOperatorJob: vi.fn(),
  useBrowserOperatorLoginCredential: vi.fn(),
  submitBrowserOperatorRecheck: vi.fn(),
  waitForBrowserOperatorJob: vi.fn(),
  withdrawBrowserOperatorConfirm: vi.fn(),
  validateBrowserOperatorBrief: vi.fn((brief: unknown) => brief),
  assertBrowserOperatorRecheckStep: vi.fn((step: { op: string }) => {
    if (!['snapshot', 'screenshot', 'extract_text_ref', 'list_tabs'].includes(step.op)) {
      throw new Error(`[BROWSER_OPERATOR_RECHECK_REFUSED] ${step.op}`);
    }
  }),
  buildBrowserOperatorHandoffNotify: vi.fn(
    (job: {
      status: string;
      job_id: string;
      human_actuation?: { reason: string; resume_command?: string };
    }) =>
      job.status === 'awaiting_human_actuation' && job.human_actuation
        ? {
            title: 'notice',
            body: job.human_actuation.reason,
            resume_command:
              job.human_actuation.resume_command ??
              `pnpm kyberion browser delegate handoff resume ${job.job_id} --observation "x"`,
          }
        : null
  ),
  createObserveDrivePolicy: vi.fn(() => vi.fn()),
  createLoginAwareDrivePolicy: vi.fn(() => vi.fn()),
  runBrowserOperatorDrive: vi.fn(),
  runBrowserOperatorLogin: vi.fn(),
  verifyBrowserOperatorConfirmSnapshot: vi.fn(),
  BROWSER_OPERATOR_MFA_RESUME_CHECK: 'passkey or MFA completed',
  buildBrowserOperatorHandoffResumeCommand: vi.fn(
    (jobId: string, observation = 'passkey or MFA completed') =>
      `pnpm kyberion browser delegate handoff resume ${jobId} --observation "${observation}"`
  ),
}));
vi.mock('@agent/shared-vision/browser-operator-delegation', () => delegation);
const siteCredentials = vi.hoisted(() => ({
  allowBrowserSiteCredentialForJob: vi.fn(),
  registerBrowserSiteCredential: vi.fn(),
  listBrowserSiteCredentials: vi.fn((): unknown[] => []),
  revokeBrowserSiteCredential: vi.fn((): boolean => true),
}));
vi.mock('@agent/shared-vision/browser-site-credentials', () => siteCredentials);
const mailbox = vi.hoisted(() => ({
  requestBrowserBridgeCredentialCapture: vi.fn(),
  requestBrowserBridgeHandoffNotify: vi.fn(),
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

  const JOB = 'BOD-11111111-1111-4111-8111-111111111111';
  const SESSION = 'BCS-22222222-2222-4222-8222-222222222222';

  function pausedDrive(kind: string, resumeCommand?: string) {
    return {
      job: {
        job_id: JOB,
        status: 'awaiting_human_actuation',
        goal: 'Report the example.com title',
        session_id: SESSION,
        human_actuation: {
          kind,
          reason: `gate ${kind}`,
          resume_check: 'cleared',
          ...(resumeCommand ? { resume_command: resumeCommand } : {}),
        },
      },
      status: 'awaiting_human_actuation',
      steps_run: 1,
      paused: { mode: 'awaiting_human_actuation', detail: `gate ${kind}`, pause_kind: kind },
    };
  }

  it.each(['captcha', 'approval', 'other', 'mfa', 'host_permission'])(
    'run notifies the Side Panel for every human pause kind (%s)',
    async (kind) => {
      delegation.runBrowserOperatorDrive.mockResolvedValue(pausedDrive(kind));
      const out = capture();
      await runBrowserDelegateCommand(['run', JOB, '--json'], out.print);
      expect(mailbox.requestBrowserBridgeHandoffNotify).toHaveBeenCalledOnce();
      expect(mailbox.requestBrowserBridgeHandoffNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          body: `gate ${kind}`,
          resume_command: expect.stringMatching(/^pnpm kyberion browser delegate handoff resume /),
          requested_by: { actor_id: 'agent:test' },
        })
      );
      expect(JSON.parse(out.lines.join('')).drive.side_panel_notified).toBe(true);
    }
  );

  it('run does not notify for question / confirm pauses and tolerates a notify failure', async () => {
    delegation.runBrowserOperatorDrive.mockResolvedValue({
      job: { job_id: JOB, status: 'question', goal: 'g', session_id: SESSION },
      status: 'question',
      steps_run: 0,
      paused: { mode: 'question', detail: 'which one?' },
    });
    await runBrowserDelegateCommand(['run', JOB, '--json'], () => {});
    expect(mailbox.requestBrowserBridgeHandoffNotify).not.toHaveBeenCalled();

    delegation.runBrowserOperatorDrive.mockResolvedValue(pausedDrive('captcha'));
    mailbox.requestBrowserBridgeHandoffNotify.mockImplementationOnce(() => {
      throw new Error('mailbox down');
    });
    const out = capture();
    await runBrowserDelegateCommand(['run', JOB, '--json'], out.print);
    const payload = JSON.parse(out.lines.join(''));
    expect(payload.status).toBe('awaiting_human_actuation');
    expect(payload.drive.side_panel_notified).toBe(false);
    expect(payload.drive.agent_resume).toMatch(/handoff resume/);
  });

  it('run forwards --pause-ttl-sec as human_actuation_ttl_ms', async () => {
    delegation.runBrowserOperatorDrive.mockResolvedValue(pausedDrive('captcha'));
    await runBrowserDelegateCommand(['run', JOB, '--pause-ttl-sec', '90', '--json'], () => {});
    expect(delegation.runBrowserOperatorDrive).toHaveBeenCalledWith(
      expect.objectContaining({ human_actuation_ttl_ms: 90_000 })
    );
  });

  it('handoff request takes --kind/--ttl-sec and notifies the Side Panel', async () => {
    delegation.requestBrowserOperatorHumanActuation.mockReturnValue(pausedDrive('captcha').job);
    const out = capture();
    await runBrowserDelegateCommand(
      [
        'handoff',
        'request',
        JOB,
        '--reason',
        'CAPTCHA',
        '--resume-check',
        'captcha solved',
        '--kind',
        'captcha',
        '--ttl-sec',
        '600',
        '--json',
      ],
      out.print
    );
    expect(delegation.requestBrowserOperatorHumanActuation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'captcha', ttl_ms: 600_000 })
    );
    expect(mailbox.requestBrowserBridgeHandoffNotify).toHaveBeenCalledOnce();
    expect(JSON.parse(out.lines.join('')).side_panel_notified).toBe(true);
    await expect(
      runBrowserDelegateCommand(
        ['handoff', 'request', JOB, '--reason', 'r', '--resume-check', 'c', '--kind', 'bogus'],
        () => {}
      )
    ).rejects.toThrow(/--kind must be/);
  });

  describe('handoff resume --verify (BR-P4-06)', () => {
    const gate = (kind: string) => ({
      ...pausedDrive('captcha').job,
      session_id: SESSION,
      human_actuation: { kind, reason: 'r', resume_check: 'c' },
    });

    it('refuses the resume while the snapshot still shows the gate', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(gate('captcha'));
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'REQ-1' });
      controlService.awaitStepResult.mockResolvedValue({
        status: 'completed',
        response: { result: { snapshot: { title: 'challenge' } } },
      });
      delegation.readDriveSnapshot.mockReturnValue({ title: 'challenge' });
      delegation.verifyBrowserOperatorResumeSnapshot.mockReturnValue({
        ok: false,
        checked: true,
        detail: 'CAPTCHA still on screen (iframe)',
      });
      await expect(
        runBrowserDelegateCommand(
          ['handoff', 'resume', JOB, '--observation', 'solved', '--verify', '--json'],
          () => {}
        )
      ).rejects.toThrow(/refused: CAPTCHA still on screen/);
      expect(controlService.enqueueSessionStep).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: SESSION,
          job_id: JOB,
          step: expect.objectContaining({ op: 'snapshot' }),
        })
      );
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
    });

    it('resumes and reports the verification when the gate is cleared', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(gate('mfa'));
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'REQ-2' });
      controlService.awaitStepResult.mockResolvedValue({ status: 'completed', response: {} });
      const ok = { ok: true, checked: true, detail: 'no passkey / MFA prompt on the page' };
      delegation.verifyBrowserOperatorResumeSnapshot.mockReturnValue(ok);
      delegation.resumeBrowserOperatorHumanActuation.mockReturnValue(gate('mfa'));
      const out = capture();
      await runBrowserDelegateCommand(
        ['handoff', 'resume', JOB, '--observation', 'done', '--verify', '--json'],
        out.print
      );
      expect(delegation.resumeBrowserOperatorHumanActuation).toHaveBeenCalledOnce();
      expect(JSON.parse(out.lines.join('')).verify).toEqual(ok);
    });

    it('skips the snapshot for gates it cannot speak to and does not block the resume', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(gate('other'));
      delegation.verifyBrowserOperatorResumeSnapshot.mockReturnValue({
        ok: true,
        checked: false,
        detail: 'no snapshot check exists for kind "other"',
      });
      delegation.resumeBrowserOperatorHumanActuation.mockReturnValue(gate('other'));
      await runBrowserDelegateCommand(
        ['handoff', 'resume', JOB, '--observation', 'done', '--verify', '--json'],
        () => {}
      );
      expect(controlService.enqueueSessionStep).not.toHaveBeenCalled();
      expect(delegation.resumeBrowserOperatorHumanActuation).toHaveBeenCalledOnce();
    });

    it('refuses when the verify snapshot is denied, and plain resume never snapshots', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(gate('captcha'));
      controlService.enqueueSessionStep.mockReturnValue({ status: 'denied', reason: 'revoked' });
      await expect(
        runBrowserDelegateCommand(
          ['handoff', 'resume', JOB, '--observation', 'x', '--verify', '--json'],
          () => {}
        )
      ).rejects.toThrow(/not queued \(denied: revoked\)/);
      controlService.enqueueSessionStep.mockClear();
      delegation.resumeBrowserOperatorHumanActuation.mockReturnValue(gate('captcha'));
      await runBrowserDelegateCommand(
        ['handoff', 'resume', JOB, '--observation', 'x', '--json'],
        () => {}
      );
      expect(controlService.enqueueSessionStep).not.toHaveBeenCalled();
    });
  });

  describe('handoff await (R9 observe-only watcher)', () => {
    const paused = (kind: string, extra: Record<string, unknown> = {}) => ({
      ...pausedDrive(kind).job,
      session_id: SESSION,
      human_actuation: { kind, reason: 'r', resume_check: 'c', ...extra },
    });
    const awaitArgs = (...more: string[]) => [
      'handoff',
      'await',
      JOB,
      '--until-text',
      'Thank you, ご注文完了',
      '--poll-sec',
      '0.001',
      '--json',
      ...more,
    ];

    beforeEach(() => {
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'REQ-A' });
      controlService.awaitStepResult.mockResolvedValue({ status: 'completed', response: {} });
    });

    it('reports a later matching snapshot without clearing the pause', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(paused('other'));
      delegation.readDriveSnapshot
        .mockReturnValueOnce({ title: 'checkout', text: 'card form' })
        .mockReturnValueOnce({
          title: 'done',
          url: 'https://example.com/ok',
          elements: [{ role: 'heading', name: 'THANK YOU' }],
        });
      // all comma-separated texts must be present
      const out = capture();
      await expect(
        runBrowserDelegateCommand(
          ['handoff', 'await', JOB, '--until-text', 'thank you', '--poll-sec', '0.001', '--json'],
          out.print
        )
      ).resolves.toBeUndefined();
      expect(controlService.enqueueSessionStep).toHaveBeenCalledTimes(2);
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
      expect(controlService.enqueueSessionStep.mock.calls).toEqual(
        expect.arrayContaining([
          [expect.objectContaining({ step: expect.objectContaining({ op: 'snapshot' }) })],
        ])
      );
      const payload = JSON.parse(out.lines.join(''));
      expect(payload.await).toMatchObject({ matched: true, polls: 2, resumed: false });
      expect(payload.status).toBe('awaiting_human_actuation');
      expect(payload.human_action).toMatch(/resume explicitly/);
    });

    it('requires every text and the url substring to match', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(paused('other'));
      delegation.readDriveSnapshot.mockReturnValue({ text: 'thank you', url: 'https://x/cart' });
      await expect(
        runBrowserDelegateCommand(
          [
            'handoff',
            'await',
            JOB,
            '--until-text',
            'thank you',
            '--until-url',
            '/complete',
            '--timeout-sec',
            '0.05',
            '--poll-sec',
            '0.001',
          ],
          () => {}
        )
      ).rejects.toThrow(/timed out/);
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
    });

    it('exits non-zero without resuming when nothing matches before the timeout', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(paused('other'));
      delegation.readDriveSnapshot.mockReturnValue({ title: 'still typing' });
      const out = capture();
      await expect(
        runBrowserDelegateCommand(awaitArgs('--timeout-sec', '0.05'), out.print)
      ).rejects.toThrow(/timed out.*not resumed/);
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
      const payload = JSON.parse(out.lines.join(''));
      expect(payload.status).toBe('awaiting_human_actuation');
      expect(payload.await).toMatchObject({ matched: false, timed_out: true });
    });

    it('refuses without a condition, when not paused, and when the pause is stale', async () => {
      await expect(
        runBrowserDelegateCommand(['handoff', 'await', JOB, '--json'], () => {})
      ).rejects.toThrow(/requires --until-text and\/or --until-url/);
      delegation.loadBrowserOperatorJob.mockReturnValue({
        ...paused('other'),
        status: 'running',
      });
      await expect(runBrowserDelegateCommand(awaitArgs(), () => {})).rejects.toThrow(
        /not awaiting a human actuation/
      );
      delegation.loadBrowserOperatorJob.mockReturnValue(
        paused('other', { expires_at: '2020-01-01T00:00:00.000Z' })
      );
      await expect(runBrowserDelegateCommand(awaitArgs(), () => {})).rejects.toThrow(/stale/);
      expect(controlService.enqueueSessionStep).not.toHaveBeenCalled();
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
    });

    it.each(['mfa', 'captcha'])('does not poll or resume a %s gate', async (kind) => {
      delegation.loadBrowserOperatorJob.mockReturnValue(paused(kind));
      await expect(runBrowserDelegateCommand(awaitArgs(), () => {})).rejects.toThrow(
        /requires the explicit human handoff/
      );
      await expect(runBrowserDelegateCommand(awaitArgs('--allow-mfa'), () => {})).rejects.toThrow(
        /does not support --allow-mfa/
      );
      expect(controlService.enqueueSessionStep).not.toHaveBeenCalled();
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
    });

    it('ignores a match when the pause changed while the observation was in flight', async () => {
      delegation.loadBrowserOperatorJob
        .mockReturnValueOnce(paused('other'))
        .mockReturnValueOnce(paused('other'))
        .mockReturnValueOnce(paused('other'))
        .mockReturnValue(paused('other', { reason: 'different pause' }));
      delegation.readDriveSnapshot.mockReturnValue({ text: 'thank you, ご注文完了' });
      await expect(runBrowserDelegateCommand(awaitArgs(), () => {})).rejects.toThrow(
        /the pause changed/
      );
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
    });
  });

  it('wait --until reports the wait result and exits non-zero on timeout', async () => {
    delegation.waitForBrowserOperatorJob.mockResolvedValue({
      until: 'paused',
      reached: true,
      timed_out: false,
      reason: 'paused',
      job: pausedDrive('captcha').job,
    });
    const out = capture();
    await runBrowserDelegateCommand(
      ['wait', JOB, '--until', 'paused', '--timeout-sec', '5', '--json'],
      out.print
    );
    expect(delegation.waitForBrowserOperatorJob).toHaveBeenCalledWith(
      expect.objectContaining({ job_id: JOB, until: 'paused', timeout_ms: 5000 })
    );
    expect(JSON.parse(out.lines.join('')).wait).toMatchObject({ reached: true, reason: 'paused' });

    delegation.waitForBrowserOperatorJob.mockResolvedValue({
      until: 'done',
      reached: false,
      timed_out: true,
      reason: 'timeout',
      job: { job_id: JOB, status: 'running', goal: 'g' },
    });
    await expect(
      runBrowserDelegateCommand(['wait', JOB, '--until', 'done', '--json'], () => {})
    ).rejects.toThrow(/timed out/);
    await expect(runBrowserDelegateCommand(['wait', JOB, '--json'], () => {})).rejects.toThrow(
      /--until paused\|done/
    );
  });

  it('brief validate validates without submitting and fails on an invalid brief', async () => {
    const out = capture();
    await runBrowserDelegateCommand(['brief', 'validate', 'some/brief.json', '--json'], out.print);
    expect(JSON.parse(out.lines.join('')).valid).toBe(true);
    expect(delegation.submitBrowserOperatorJob).not.toHaveBeenCalled();

    delegation.validateBrowserOperatorBrief.mockImplementationOnce(() => {
      throw new Error('[BROWSER_OPERATOR_INVALID] brief.goal is required');
    });
    const bad = capture();
    await expect(
      runBrowserDelegateCommand(['brief', 'validate', '--brief', 'x.json', '--json'], bad.print)
    ).rejects.toThrow(/brief invalid: .*goal is required/);
    expect(JSON.parse(bad.lines.join(''))).toMatchObject({ valid: false });
    await expect(runBrowserDelegateCommand(['brief', 'validate'], () => {})).rejects.toThrow(
      /requires <file.json>/
    );
  });

  it('recheck drives an observe policy with a hard read-only enqueue guard', async () => {
    const RECHECK = 'BOD-33333333-3333-4333-8333-333333333333';
    delegation.submitBrowserOperatorRecheck.mockReturnValue({
      job_id: RECHECK,
      status: 'queued',
      goal: 'g',
    });
    delegation.runBrowserOperatorDrive.mockResolvedValue({
      job: { job_id: RECHECK, status: 'done', goal: 'g', session_id: SESSION, recheck_of: JOB },
      status: 'done',
      steps_run: 1,
      summary: 'observed',
    });
    const change = {
      source_job_id: JOB,
      comparable: true,
      changed: true,
      changes: [{ field: 'page_title', before: 'Old', after: 'New' }],
    };
    delegation.compareBrowserOperatorRecheck.mockReturnValue(change);
    const out = capture();
    await runBrowserDelegateCommand(['recheck', JOB, '--session', SESSION, '--json'], out.print);
    expect(JSON.parse(out.lines.join('')).recheck_change).toEqual(change);
    expect(delegation.submitBrowserOperatorRecheck).toHaveBeenCalledWith(
      expect.objectContaining({ source_job_id: JOB })
    );
    expect(delegation.bindBrowserOperatorSession).toHaveBeenCalledWith({
      job_id: RECHECK,
      session_id: SESSION,
    });
    expect(delegation.createObserveDrivePolicy).toHaveBeenCalled();
    expect(delegation.createLoginAwareDrivePolicy).not.toHaveBeenCalled();
    expect(JSON.parse(out.lines.join('')).recheck_of).toBe(JOB);

    const adapters = delegation.runBrowserOperatorDrive.mock.calls[0]![0].adapters;
    controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'BBR-1' });
    await expect(
      adapters.enqueueStep({ session_id: SESSION, step: { step_id: 's1', op: 'snapshot' } })
    ).resolves.toMatchObject({ status: 'queued' });
    for (const op of ['click_ref', 'fill_ref', 'credential_submit', 'purchase']) {
      controlService.enqueueSessionStep.mockClear();
      await expect(
        adapters.enqueueStep({ session_id: SESSION, step: { step_id: 's2', op } })
      ).resolves.toMatchObject({ status: 'denied', reason: expect.stringMatching(/REFUSED/) });
      expect(controlService.enqueueSessionStep).not.toHaveBeenCalled();
    }
  });

  it('recheck hard-refuses a source before binding a session or driving', async () => {
    delegation.submitBrowserOperatorRecheck.mockImplementation(() => {
      throw new Error('[BROWSER_OPERATOR_RECHECK_REFUSED] source job used credentials');
    });
    await expect(
      runBrowserDelegateCommand(['recheck', JOB, '--session', SESSION, '--json'], () => {})
    ).rejects.toThrow(/RECHECK_REFUSED/);
    expect(delegation.bindBrowserOperatorSession).not.toHaveBeenCalled();
    expect(delegation.runBrowserOperatorDrive).not.toHaveBeenCalled();
    await expect(runBrowserDelegateCommand(['recheck', JOB], () => {})).rejects.toThrow(
      /requires --session/
    );
  });

  describe('confirm and credential verbs (BR-P2-06, BR-P3-03)', () => {
    const CONFIRM_JOB = 'BOD-44444444-4444-4444-8444-444444444444';
    const STEP = { step_id: 'buy-1', op: 'purchase', ref: '@buy' };

    function job(status: string) {
      return { job_id: CONFIRM_JOB, status, goal: 'Buy' };
    }

    it('confirm propose forwards the content, the gated step and the ttl', async () => {
      delegation.proposeBrowserOperatorConfirm.mockReturnValue({
        job: job('awaiting_confirm'),
        content_hash: 'hash-1',
        approval_request_id: 'APR-1',
      });
      const out = capture();
      await runBrowserDelegateCommand(
        [
          'confirm',
          'propose',
          CONFIRM_JOB,
          '--content-json',
          '{"item":"rice"}',
          '--step-json',
          JSON.stringify(STEP),
          '--ttl-sec',
          '120',
          '--json',
        ],
        out.print
      );
      expect(delegation.proposeBrowserOperatorConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          job_id: CONFIRM_JOB,
          content: { item: 'rice' },
          step: STEP,
          ttl_ms: 120_000,
        })
      );
      const payload = JSON.parse(out.lines.join(''));
      expect(payload).toMatchObject({ content_hash: 'hash-1', approval_request_id: 'APR-1' });
    });

    it('confirm propose rejects a missing id, invalid JSON, a non-object step and a bad ttl', async () => {
      const run = (args: string[]) => runBrowserDelegateCommand(args, () => {});
      await expect(run(['confirm', 'propose'])).rejects.toThrow(/requires <job_id>/);
      await expect(
        run(['confirm', 'propose', CONFIRM_JOB, '--content-json', '{nope'])
      ).rejects.toThrow(/not valid JSON/);
      await expect(
        run(['confirm', 'propose', CONFIRM_JOB, '--content-json', '{}', '--step-json', '[1]'])
      ).rejects.toThrow(/must be a JSON object/);
      await expect(
        run(['confirm', 'propose', CONFIRM_JOB, '--content-json', '{}', '--ttl-sec', '0'])
      ).rejects.toThrow(/positive number/);
      expect(delegation.proposeBrowserOperatorConfirm).not.toHaveBeenCalled();
    });

    it('confirm propose surfaces a refusal from the delegation contract', async () => {
      delegation.proposeBrowserOperatorConfirm.mockImplementation(() => {
        throw new Error('[BROWSER_OPERATOR_CONFIRM] only the checkout role may propose confirm');
      });
      await expect(
        runBrowserDelegateCommand(
          ['confirm', 'propose', CONFIRM_JOB, '--content-json', '{}'],
          () => {}
        )
      ).rejects.toThrow(/checkout role/);
    });

    it('confirm apply passes the approval id and requires it', async () => {
      delegation.applyBrowserOperatorConfirm.mockReturnValue(job('running'));
      const out = capture();
      await runBrowserDelegateCommand(
        ['confirm', 'apply', CONFIRM_JOB, '--approval', 'APR-1', '--json'],
        out.print
      );
      expect(delegation.applyBrowserOperatorConfirm).toHaveBeenCalledWith({
        job_id: CONFIRM_JOB,
        approval_request_id: 'APR-1',
      });
      expect(JSON.parse(out.lines.join('')).status).toBe('running');
      await expect(
        runBrowserDelegateCommand(['confirm', 'apply', CONFIRM_JOB], () => {})
      ).rejects.toThrow(/requires --approval/);
    });

    it('confirm apply reports expiry and withdrawal as errors, not success', async () => {
      delegation.applyBrowserOperatorConfirm.mockImplementation(() => {
        throw new Error('[BROWSER_OPERATOR_CONFIRM_EXPIRED] confirm expired');
      });
      await expect(
        runBrowserDelegateCommand(
          ['confirm', 'apply', CONFIRM_JOB, '--approval', 'APR-1'],
          () => {}
        )
      ).rejects.toThrow(/CONFIRM_EXPIRED/);
    });

    it('confirm withdraw calls the contract and rejects unknown actions', async () => {
      delegation.withdrawBrowserOperatorConfirm.mockReturnValue(job('running'));
      const out = capture();
      await runBrowserDelegateCommand(['confirm', 'withdraw', CONFIRM_JOB, '--json'], out.print);
      expect(delegation.withdrawBrowserOperatorConfirm).toHaveBeenCalledWith({
        job_id: CONFIRM_JOB,
      });
      expect(JSON.parse(out.lines.join('')).status).toBe('running');
      await expect(
        runBrowserDelegateCommand(['confirm', 'bogus', CONFIRM_JOB], () => {})
      ).rejects.toThrow(/unknown confirm action/);
    });

    it('human confirm output shows expiry, consumed and withdrawn state', async () => {
      delegation.projectBrowserOperatorStatus.mockReturnValueOnce({
        job_id: CONFIRM_JOB,
        status: 'running',
        goal: 'Buy',
        pending_confirm: {
          content_hash: 'h',
          approval_request_id: 'APR-1',
          applied: true,
          expires_at: '2026-12-01T00:15:00.000Z',
          expired: false,
          consumed: true,
          withdrawn: false,
        },
      } as never);
      delegation.withdrawBrowserOperatorConfirm.mockReturnValue(job('running'));
      const out = capture();
      await runBrowserDelegateCommand(['confirm', 'withdraw', CONFIRM_JOB], out.print);
      const text = out.lines.join('');
      expect(text).toContain('expires=2026-12-01T00:15:00.000Z');
      expect(text).toContain('CONSUMED');
      expect(text).not.toContain('WITHDRAWN');
    });

    it('run threads the job id into every enqueued step (job confirm gate)', async () => {
      delegation.runBrowserOperatorDrive.mockResolvedValue({
        job: { ...job('done'), session_id: 'BCS-22222222-2222-4222-8222-222222222222' },
        status: 'done',
        steps_run: 0,
        summary: 'ok',
      });
      await runBrowserDelegateCommand(['run', CONFIRM_JOB, '--json'], () => {});
      const adapters = delegation.runBrowserOperatorDrive.mock.calls[0]![0].adapters;
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'BBR-9' });
      await adapters.enqueueStep({
        session_id: 'BCS-22222222-2222-4222-8222-222222222222',
        step: STEP,
      });
      expect(controlService.enqueueSessionStep).toHaveBeenCalledWith(
        expect.objectContaining({ job_id: CONFIRM_JOB, step: STEP })
      );
    });

    it('credential list prints public cards only', async () => {
      siteCredentials.listBrowserSiteCredentials.mockReturnValue([
        {
          handle_id: 'BCRD-33333333-3333-4333-8333-333333333333',
          origin: 'https://example.com',
          username: 'alice',
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ]);
      const json = capture();
      await runBrowserDelegateCommand(['credential', 'list', '--json'], json.print);
      expect(JSON.parse(json.lines.join('')).credentials).toHaveLength(1);
      const human = capture();
      await runBrowserDelegateCommand(['credential', 'list'], human.print);
      expect(human.lines.join('')).toContain('user=alice');
      siteCredentials.listBrowserSiteCredentials.mockReturnValue([]);
      const empty = capture();
      await runBrowserDelegateCommand(['credential', 'list'], empty.print);
      expect(empty.lines.join('')).toContain('no site credentials');
    });

    it('credential revoke removes the card and fails on an unknown handle', async () => {
      const handle = 'BCRD-33333333-3333-4333-8333-333333333333';
      siteCredentials.revokeBrowserSiteCredential.mockReturnValueOnce(true);
      const out = capture();
      await runBrowserDelegateCommand(['credential', 'revoke', handle, '--json'], out.print);
      expect(siteCredentials.revokeBrowserSiteCredential).toHaveBeenCalledWith(handle);
      expect(JSON.parse(out.lines.join(''))).toEqual({ handle_id: handle, revoked: true });
      siteCredentials.revokeBrowserSiteCredential.mockReturnValueOnce(false);
      await expect(
        runBrowserDelegateCommand(['credential', 'revoke', handle], () => {})
      ).rejects.toThrow(/not found/);
      await expect(runBrowserDelegateCommand(['credential', 'revoke'], () => {})).rejects.toThrow(
        /requires <BCRD/
      );
    });
  });

  describe('BR-P2-03 confirm apply --verify-snapshot', () => {
    const CONFIRM_JOB = 'BOD-44444444-4444-4444-8444-444444444444';
    const withConfirm = {
      job_id: CONFIRM_JOB,
      status: 'awaiting_confirm',
      goal: 'Buy',
      session_id: SESSION,
      pending_confirm: { content: { item: 'rice', amount: 1000 } },
    };

    it('re-reads the page and hands the verdict to apply', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(withConfirm);
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'REQ-V' });
      controlService.awaitStepResult.mockResolvedValue({
        status: 'completed',
        response: { result: { snapshot: { title: 'Cart' } } },
      });
      delegation.readDriveSnapshot.mockReturnValue({ title: 'Cart' });
      const verdict = { ok: true, checked: true, detail: 'page still shows 2 confirmed field(s)' };
      delegation.verifyBrowserOperatorConfirmSnapshot.mockReturnValue(verdict);
      delegation.applyBrowserOperatorConfirm.mockReturnValue({
        job_id: CONFIRM_JOB,
        status: 'running',
        goal: 'Buy',
      });
      const out = capture();
      await runBrowserDelegateCommand(
        ['confirm', 'apply', CONFIRM_JOB, '--approval', 'APR-1', '--verify-snapshot', '--json'],
        out.print
      );
      expect(delegation.verifyBrowserOperatorConfirmSnapshot).toHaveBeenCalledWith(
        withConfirm.pending_confirm.content,
        { title: 'Cart' }
      );
      const call = delegation.applyBrowserOperatorConfirm.mock.calls[0]![0];
      expect(call).toMatchObject({ job_id: CONFIRM_JOB, approval_request_id: 'APR-1' });
      expect(call.verifyConfirm()).toEqual(verdict);
      expect(JSON.parse(out.lines.join('')).verify).toEqual(verdict);
    });

    it('surfaces a mismatch from apply as an error and skips the snapshot without the flag', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue(withConfirm);
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'REQ-V' });
      controlService.awaitStepResult.mockResolvedValue({ status: 'completed', response: {} });
      delegation.verifyBrowserOperatorConfirmSnapshot.mockReturnValue({
        ok: false,
        checked: true,
        detail: 'page no longer shows confirmed field(s): amount',
      });
      delegation.applyBrowserOperatorConfirm.mockImplementation(
        (input: { verifyConfirm: () => { ok: boolean; detail: string } }) => {
          const verdict = input.verifyConfirm();
          if (!verdict.ok) throw new Error(`[BROWSER_OPERATOR_CONFIRM_MISMATCH] ${verdict.detail}`);
          return withConfirm;
        }
      );
      await expect(
        runBrowserDelegateCommand(
          ['confirm', 'apply', CONFIRM_JOB, '--approval', 'APR-1', '--verify-snapshot'],
          () => {}
        )
      ).rejects.toThrow(/CONFIRM_MISMATCH.*amount/);

      controlService.enqueueSessionStep.mockClear();
      delegation.applyBrowserOperatorConfirm.mockReset();
      delegation.applyBrowserOperatorConfirm.mockReturnValue(withConfirm);
      await runBrowserDelegateCommand(
        ['confirm', 'apply', CONFIRM_JOB, '--approval', 'APR-1', '--json'],
        () => {}
      );
      expect(controlService.enqueueSessionStep).not.toHaveBeenCalled();
    });
  });

  describe('BR-P5-05 recheck --automatic authority', () => {
    it('passes interactivity and tenant to the delegation contract; manual rechecks pass none', async () => {
      delegation.submitBrowserOperatorRecheck.mockReturnValue({
        job_id: 'BOD-33333333-3333-4333-8333-333333333333',
        status: 'queued',
        goal: 'g',
      });
      delegation.runBrowserOperatorDrive.mockResolvedValue({
        job: { job_id: 'BOD-33333333-3333-4333-8333-333333333333', status: 'done', goal: 'g' },
        status: 'done',
        steps_run: 1,
        summary: 's',
      });
      delegation.compareBrowserOperatorRecheck.mockReturnValue({
        source_job_id: JOB,
        comparable: false,
        changed: false,
        changes: [],
      });
      await runBrowserDelegateCommand(
        ['recheck', JOB, '--session', SESSION, '--automatic', '--json'],
        () => {},
        { isInteractive: () => false, tenantSlug: () => 'acme' }
      );
      expect(delegation.submitBrowserOperatorRecheck).toHaveBeenLastCalledWith(
        expect.objectContaining({
          trigger: 'automatic',
          automatic_authority: { interactive: false, tenant_slug: 'acme' },
        })
      );
      await runBrowserDelegateCommand(['recheck', JOB, '--session', SESSION, '--json'], () => {});
      const manual = delegation.submitBrowserOperatorRecheck.mock.calls.at(-1)![0];
      expect(manual.trigger).toBe('manual');
      expect(manual).not.toHaveProperty('automatic_authority');
    });

    it('surfaces a refused automatic recheck as an error before binding a session', async () => {
      delegation.submitBrowserOperatorRecheck.mockImplementation(() => {
        throw new Error('[BROWSER_OPERATOR_RECHECK_REFUSED] needs a browser.control.observe grant');
      });
      await expect(
        runBrowserDelegateCommand(['recheck', JOB, '--session', SESSION, '--automatic'], () => {}, {
          isInteractive: () => false,
          tenantSlug: () => 'acme',
        })
      ).rejects.toThrow(/browser\.control\.observe/);
      expect(delegation.bindBrowserOperatorSession).not.toHaveBeenCalled();
    });
  });

  describe('BR-P3-05/08 credential allow, register --job, login run', () => {
    const HANDLE = 'BCRD-33333333-3333-4333-8333-333333333333';

    it('credential register --job binds the card; credential allow adds another job', async () => {
      process.env.KYB_TEST_CRED_PW = 'pw-from-env';
      try {
        siteCredentials.registerBrowserSiteCredential.mockReturnValue({
          handle_id: HANDLE,
          origin: 'https://example.com',
          username: 'alice',
          created_at: '2026-12-01T00:00:00.000Z',
          bound_job_id: JOB,
        });
        await runBrowserDelegateCommand(
          [
            'credential',
            'register',
            '--origin',
            'https://example.com',
            '--username',
            'alice',
            '--password-env',
            'KYB_TEST_CRED_PW',
            '--job',
            JOB,
            '--json',
          ],
          () => {}
        );
        expect(siteCredentials.registerBrowserSiteCredential).toHaveBeenCalledWith(
          expect.objectContaining({ bound_job_id: JOB })
        );
      } finally {
        delete process.env.KYB_TEST_CRED_PW;
      }
      siteCredentials.allowBrowserSiteCredentialForJob.mockReturnValue({
        handle_id: HANDLE,
        allowed_job_ids: ['BOD-55555555-5555-4555-8555-555555555555'],
      });
      const out = capture();
      await runBrowserDelegateCommand(
        [
          'credential',
          'allow',
          HANDLE,
          '--job',
          'BOD-55555555-5555-4555-8555-555555555555',
          '--json',
        ],
        out.print
      );
      expect(siteCredentials.allowBrowserSiteCredentialForJob).toHaveBeenCalledWith(
        HANDLE,
        'BOD-55555555-5555-4555-8555-555555555555',
        'agent:test',
        {}
      );
      await expect(
        runBrowserDelegateCommand(['credential', 'allow', HANDLE], () => {})
      ).rejects.toThrow(/requires --job/);
      await expect(runBrowserDelegateCommand(['credential', 'allow'], () => {})).rejects.toThrow(
        /requires <BCRD/
      );
    });

    it('BR-P3-02/06 passes the tenant to register, allow, use, login and list; a refused allow is an error', async () => {
      process.env.KYB_TEST_CRED_PW = 'pw-from-env';
      try {
        siteCredentials.registerBrowserSiteCredential.mockReturnValue({ handle_id: HANDLE });
        await runBrowserDelegateCommand(
          [
            'credential',
            'register',
            '--origin',
            'https://example.com',
            '--username',
            'alice',
            '--password-env',
            'KYB_TEST_CRED_PW',
            '--tenant',
            'acme',
            '--json',
          ],
          () => {}
        );
        expect(siteCredentials.registerBrowserSiteCredential).toHaveBeenCalledWith(
          expect.objectContaining({ tenant_slug: 'acme' })
        );
        // No flag: the identity tenant (injected here) is the default partition.
        await runBrowserDelegateCommand(
          [
            'credential',
            'register',
            '--origin',
            'https://example.com',
            '--username',
            'alice',
            '--password-env',
            'KYB_TEST_CRED_PW',
            '--json',
          ],
          () => {},
          { tenantSlug: () => 'globex' }
        );
        expect(siteCredentials.registerBrowserSiteCredential).toHaveBeenLastCalledWith(
          expect.objectContaining({ tenant_slug: 'globex' })
        );
      } finally {
        delete process.env.KYB_TEST_CRED_PW;
      }
      const jobTwo = 'BOD-55555555-5555-4555-8555-555555555555';
      siteCredentials.allowBrowserSiteCredentialForJob.mockReturnValue({ handle_id: HANDLE });
      await runBrowserDelegateCommand(
        ['credential', 'allow', HANDLE, '--job', jobTwo, '--tenant', 'acme', '--json'],
        () => {}
      );
      expect(siteCredentials.allowBrowserSiteCredentialForJob).toHaveBeenLastCalledWith(
        HANDLE,
        jobTwo,
        'agent:test',
        { tenant_slug: 'acme' }
      );
      // The missing standing grant surfaces as the command's error, not as success.
      siteCredentials.allowBrowserSiteCredentialForJob.mockImplementationOnce(() => {
        throw new Error('[BROWSER_CREDENTIAL_GRANT_REQUIRED] browser.credential.cross_job');
      });
      await expect(
        runBrowserDelegateCommand(['credential', 'allow', HANDLE, '--job', jobTwo], () => {})
      ).rejects.toThrow(/BROWSER_CREDENTIAL_GRANT_REQUIRED/);

      await runBrowserDelegateCommand(
        ['credential', 'list', '--tenant', 'acme', '--json'],
        () => {}
      );
      expect(siteCredentials.listBrowserSiteCredentials).toHaveBeenLastCalledWith({
        tenant_slug: 'acme',
      });
      await runBrowserDelegateCommand(['credential', 'list', '--json'], () => {});
      expect(siteCredentials.listBrowserSiteCredentials).toHaveBeenLastCalledWith({});
    });

    it('login run requires every ref and a bound session', async () => {
      const base = ['login', 'run', JOB, '--handle', HANDLE];
      await expect(runBrowserDelegateCommand(['login', 'bogus'], () => {})).rejects.toThrow(
        /unknown login action/
      );
      await expect(runBrowserDelegateCommand(base, () => {})).rejects.toThrow(/username-ref/);
      await expect(
        runBrowserDelegateCommand(
          [...base, '--username-ref', '@u', '--password-ref', '@p'],
          () => {}
        )
      ).rejects.toThrow(/submit-ref/);
      delegation.loadBrowserOperatorJob.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
      });
      await expect(
        runBrowserDelegateCommand(
          [...base, '--username-ref', '@u', '--password-ref', '@p', '--submit-ref', '@s'],
          () => {}
        )
      ).rejects.toThrow(/bound to a BCS session/);
      expect(delegation.runBrowserOperatorLogin).not.toHaveBeenCalled();
    });

    it('login run drives the library with injected adapters and reports the outcome', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
        session_id: SESSION,
      });
      const adapters = { fill: vi.fn(), click: vi.fn(), snapshot: vi.fn() };
      const loginAdapters = vi.fn(() => adapters);
      delegation.runBrowserOperatorLogin.mockResolvedValue({
        job: { job_id: JOB, status: 'running', goal: 'g', session_id: SESSION },
        username: 'alice',
        origin: 'https://example.com',
        filled: true,
        submitted: true,
        logged_in: false,
        outcome: 'captcha',
        detail: 'a CAPTCHA is on screen; hand off to the human, then resume',
      });
      const args = [
        'login',
        'run',
        JOB,
        '--handle',
        HANDLE,
        '--username-ref',
        '@u',
        '--password-ref',
        '@p',
        '--submit-ref',
        '@s',
        '--timeout-sec',
        '10',
      ];
      const out = capture();
      await runBrowserDelegateCommand([...args, '--json'], out.print, { loginAdapters });
      expect(loginAdapters).toHaveBeenCalledWith(JOB, 10_000);
      expect(delegation.runBrowserOperatorLogin).toHaveBeenCalledWith({
        job_id: JOB,
        handle_id: HANDLE,
        username_ref: '@u',
        password_ref: '@p',
        submit_ref: '@s',
        adapters,
      });
      const payload = JSON.parse(out.lines.join(''));
      expect(payload).toMatchObject({ logged_in: false, outcome: 'captcha', submitted: true });
      expect(payload.next_action).toMatch(/handoff request .* --kind captcha/);
      expect(JSON.stringify(payload)).not.toMatch(/password"/);

      const human = capture();
      await runBrowserDelegateCommand(args, human.print, { loginAdapters });
      expect(human.lines.join('')).toContain('login: captcha (logged_in=false)');
    });

    it('login run default adapters fill via the side channel, click submit, then snapshot', async () => {
      delegation.loadBrowserOperatorJob.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
        session_id: SESSION,
      });
      controlService.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'REQ-L' });
      controlService.awaitStepResult.mockResolvedValue({
        status: 'completed',
        response: { result: { snapshot: { title: 'Home' } } },
      });
      delegation.readDriveSnapshot.mockReturnValue({ title: 'Home' });
      delegation.runBrowserOperatorLogin.mockImplementation(
        async (input: {
          adapters: {
            fill: (f: { ref: string; label: string; value: string }) => Promise<void>;
            click: (ref: string) => Promise<void>;
            snapshot: () => Promise<unknown>;
          };
        }) => {
          await input.adapters.fill({ ref: '@u', label: 'username', value: 'alice' });
          await input.adapters.fill({ ref: '@p', label: 'password', value: 'secret-pw' });
          await input.adapters.click('@s');
          expect(await input.adapters.snapshot()).toEqual({ title: 'Home' });
          return {
            job: { job_id: JOB, status: 'running', goal: 'g', session_id: SESSION },
            username: 'alice',
            origin: 'https://example.com',
            filled: true,
            submitted: true,
            logged_in: true,
            outcome: 'logged_in',
            detail: 'logout affordance visible after submit',
          };
        }
      );
      await runBrowserDelegateCommand(
        [
          'login',
          'run',
          JOB,
          '--handle',
          HANDLE,
          '--username-ref',
          '@u',
          '--password-ref',
          '@p',
          '--submit-ref',
          '@s',
          '--json',
        ],
        () => {}
      );
      const calls = controlService.enqueueSessionStep.mock.calls.map((c) => c[0]);
      expect(calls.map((c) => c.step.op)).toEqual([
        'fill_ref',
        'fill_ref',
        'click_ref',
        'snapshot',
      ]);
      expect(calls[1].fill_secret).toBe('secret-pw');
      expect(JSON.stringify(calls.map((c) => c.step))).not.toContain('secret-pw');
    });
  });

  describe('BR-P4-10 role, status and handoff verbs', () => {
    it('role spawn / release call the contract and validate their arguments', async () => {
      delegation.spawnBrowserOperatorRole.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
      });
      delegation.releaseBrowserOperatorRole.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
      });
      const spawned = capture();
      await runBrowserDelegateCommand(
        ['role', 'spawn', JOB, '--as', 'login', '--json'],
        spawned.print
      );
      expect(delegation.spawnBrowserOperatorRole).toHaveBeenCalledWith({
        job_id: JOB,
        role: 'login',
      });
      expect(JSON.parse(spawned.lines.join('')).job_id).toBe(JOB);
      await runBrowserDelegateCommand(['role', 'spawn', JOB, '--as', 'checkout'], () => {});
      expect(delegation.spawnBrowserOperatorRole).toHaveBeenLastCalledWith({
        job_id: JOB,
        role: 'checkout',
      });
      await expect(
        runBrowserDelegateCommand(['role', 'spawn', JOB, '--as', 'admin'], () => {})
      ).rejects.toThrow(/--as must be login\|checkout/);
      await expect(runBrowserDelegateCommand(['role', 'spawn'], () => {})).rejects.toThrow(
        /role requires <job_id>/
      );
      await runBrowserDelegateCommand(['role', 'release', JOB, '--json'], () => {});
      expect(delegation.releaseBrowserOperatorRole).toHaveBeenCalledWith({ job_id: JOB });
      await expect(runBrowserDelegateCommand(['role', 'bogus', JOB], () => {})).rejects.toThrow(
        /unknown role action/
      );
    });

    it('role spawn surfaces a contract refusal', async () => {
      delegation.spawnBrowserOperatorRole.mockImplementation(() => {
        throw new Error('[BROWSER_OPERATOR_ROLE] a role is already active');
      });
      await expect(
        runBrowserDelegateCommand(['role', 'spawn', JOB, '--as', 'login'], () => {})
      ).rejects.toThrow(/already active/);
    });

    it('status lists every job (also with --list) or shows one, and fails on an unknown id', async () => {
      const jobs = [
        { job_id: JOB, status: 'running', goal: 'one' },
        { job_id: 'BOD-66666666-6666-4666-8666-666666666666', status: 'done', goal: 'two' },
      ];
      delegation.listBrowserOperatorJobs.mockReturnValue(jobs as never);
      for (const args of [
        ['status', '--list', '--json'],
        ['status', '--json'],
      ]) {
        const out = capture();
        await runBrowserDelegateCommand(args, out.print);
        const payload = JSON.parse(out.lines.join(''));
        expect(payload.jobs.map((j: { job_id: string }) => j.job_id)).toEqual(
          jobs.map((j) => j.job_id)
        );
      }
      delegation.loadBrowserOperatorJob.mockReturnValueOnce(jobs[0]);
      const one = capture();
      await runBrowserDelegateCommand(['status', JOB, '--json'], one.print);
      expect(JSON.parse(one.lines.join('')).job_id).toBe(JOB);
      delegation.loadBrowserOperatorJob.mockReturnValueOnce(undefined);
      await expect(runBrowserDelegateCommand(['status', JOB], () => {})).rejects.toThrow(
        /not found/
      );
    });

    it('handoff request and resume require their arguments and reject unknown actions', async () => {
      await expect(
        runBrowserDelegateCommand(['handoff', 'request', JOB, '--resume-check', 'c'], () => {})
      ).rejects.toThrow(/--reason/);
      await expect(
        runBrowserDelegateCommand(['handoff', 'request', JOB, '--reason', 'r'], () => {})
      ).rejects.toThrow(/--resume-check/);
      await expect(runBrowserDelegateCommand(['handoff', 'resume', JOB], () => {})).rejects.toThrow(
        /requires --observation/
      );
      await expect(runBrowserDelegateCommand(['handoff', 'bogus', JOB], () => {})).rejects.toThrow(
        /unknown handoff action/
      );
      expect(delegation.requestBrowserOperatorHumanActuation).not.toHaveBeenCalled();
      expect(delegation.resumeBrowserOperatorHumanActuation).not.toHaveBeenCalled();
    });

    it('handoff resume plain-resumes with the observation and points at run', async () => {
      delegation.resumeBrowserOperatorHumanActuation.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
      });
      const out = capture();
      await runBrowserDelegateCommand(
        ['handoff', 'resume', JOB, '--observation', 'solved', '--json'],
        out.print
      );
      expect(delegation.resumeBrowserOperatorHumanActuation).toHaveBeenCalledWith({
        job_id: JOB,
        observation: 'solved',
      });
      expect(JSON.parse(out.lines.join('')).next_action).toMatch(/delegate run/);
    });
  });
  // BR-P4-11 — the remaining CLI gaps, closed by inventory. Every verb the usage
  // text advertises must be named below with the test that exercises it; adding a
  // verb without a row here (or a row for a verb that no longer exists) fails.
  describe('BR-P4-11 verb inventory and the previously untested verbs', () => {
    const COVERED_BY: Record<string, string> = {
      'brief validate': 'brief validate validates without submitting (BR-P0-03)',
      submit: 'submits a brief through the delegation contract / BR-P4-11 submit',
      status: 'BR-P4-10 status [--list]',
      bind: 'binds a session and reports done / BR-P4-11 bind',
      'role spawn': 'BR-P4-10 role spawn / release',
      'role release': 'BR-P4-10 role spawn / release',
      question: 'BR-P4-11 question and answer',
      answer: 'BR-P4-11 question and answer',
      'confirm propose': 'BR-P2-06 confirm propose',
      'confirm apply': 'BR-P2-06 / BR-P2-03 confirm apply',
      'confirm withdraw': 'BR-P2-06 confirm withdraw',
      'handoff request': 'handoff request takes --kind/--ttl-sec / BR-P4-10',
      'handoff resume': 'BR-P4-06 handoff resume --verify / BR-P4-10',
      'handoff await': 'handoff await (R9 observe-only watcher)',
      'credential list': 'BR-P3-03 credential list / BR-P3-02 tenant',
      'credential revoke': 'BR-P3-03 credential revoke',
      'credential register': 'BR-P3-05 register --job / BR-P4-11 credential register',
      'credential allow': 'BR-P3-05 allow / BR-P3-06 grant refusal',
      'credential capture': 'credential capture queues / BR-P4-11 capture --request-id',
      'credential use': 'credential use applies sealed fill',
      'login run': 'BR-P3-08 login run',
      report: 'binds a session and reports done / BR-P4-11 report',
      wait: 'wait --until reports the wait result (BR-P4-09)',
      recheck: 'recheck drives an observe policy (BR-P5-01..03)',
      run: 'run exits 0 on intentional human pause',
      cancel: 'BR-P4-11 cancel',
    };

    /** `verb [action]` heads advertised by the usage text, one per usage entry. */
    function advertisedVerbs(): string[] {
      const heads = new Set<string>();
      // The verb list ends at the first blank line (the prose below it is not a verb).
      const verbBlock = BROWSER_DELEGATE_USAGE.split('\n\n')[1] ?? '';
      for (const line of verbBlock.split('\n')) {
        const match = /^ {2}([a-z]+)(?: ([a-z]+))?(?= |$)/u.exec(line);
        if (!match) continue;
        const [, verb, action] = match;
        const hasAction = ['brief', 'role', 'confirm', 'handoff', 'credential', 'login'].includes(
          verb!
        );
        heads.add(hasAction && action ? `${verb} ${action}` : verb!);
      }
      return [...heads].sort();
    }

    it('every advertised verb is mapped to a covering test, and nothing stale remains', () => {
      expect(advertisedVerbs()).toEqual(Object.keys(COVERED_BY).sort());
    });

    it('every advertised verb dispatches (fails on its own arguments, never as unknown)', async () => {
      for (const head of advertisedVerbs()) {
        const args = head.split(' ');
        const outcome = await runBrowserDelegateCommand(args, () => {}).then(
          () => 'ok',
          (error: Error) => error.message
        );
        expect(outcome, head).not.toMatch(/unknown browser delegate verb/);
      }
      await expect(runBrowserDelegateCommand(['bogus'], () => {})).rejects.toThrow(
        /unknown browser delegate verb 'bogus'/
      );
    });

    it('cancel requires a job id and reports the cancelled job', async () => {
      await expect(runBrowserDelegateCommand(['cancel'], () => {})).rejects.toThrow(
        /cancel requires <job_id>/
      );
      await expect(runBrowserDelegateCommand(['cancel', '--json'], () => {})).rejects.toThrow(
        /cancel requires <job_id>/
      );
      expect(delegation.cancelBrowserOperatorJob).not.toHaveBeenCalled();
      delegation.cancelBrowserOperatorJob.mockReturnValue({
        job_id: JOB,
        status: 'cancelled',
        goal: 'g',
      });
      const out = capture();
      await runBrowserDelegateCommand(['cancel', JOB, '--json'], out.print);
      expect(delegation.cancelBrowserOperatorJob).toHaveBeenCalledWith({ job_id: JOB });
      expect(JSON.parse(out.lines.join(''))).toMatchObject({ job_id: JOB, status: 'cancelled' });
      // A contract refusal (already terminal, unknown job) is the command's error.
      delegation.cancelBrowserOperatorJob.mockImplementationOnce(() => {
        throw new Error('[BROWSER_OPERATOR_STATE] job already done');
      });
      await expect(runBrowserDelegateCommand(['cancel', JOB], () => {})).rejects.toThrow(
        /BROWSER_OPERATOR_STATE/
      );
    });

    it('question and answer validate their arguments and call the contract', async () => {
      await expect(runBrowserDelegateCommand(['question'], () => {})).rejects.toThrow(
        /question requires <job_id>/
      );
      await expect(runBrowserDelegateCommand(['question', JOB], () => {})).rejects.toThrow(
        /question requires --text/
      );
      await expect(runBrowserDelegateCommand(['answer'], () => {})).rejects.toThrow(
        /answer requires <job_id>/
      );
      await expect(
        runBrowserDelegateCommand(['answer', JOB, '--text', 'x'], () => {})
      ).rejects.toThrow(/answer requires --question/);
      await expect(
        runBrowserDelegateCommand(['answer', JOB, '--question', 'BOQ-1'], () => {})
      ).rejects.toThrow(/answer requires --text/);
      expect(delegation.askBrowserOperatorQuestion).not.toHaveBeenCalled();
      expect(delegation.answerBrowserOperatorQuestion).not.toHaveBeenCalled();

      delegation.askBrowserOperatorQuestion.mockReturnValue({
        job_id: JOB,
        status: 'question',
        goal: 'g',
      });
      delegation.answerBrowserOperatorQuestion.mockReturnValue({
        job_id: JOB,
        status: 'running',
        goal: 'g',
      });
      const asked = capture();
      await runBrowserDelegateCommand(
        ['question', JOB, '--text', 'Which region?', '--json'],
        asked.print
      );
      expect(delegation.askBrowserOperatorQuestion).toHaveBeenCalledWith({
        job_id: JOB,
        text: 'Which region?',
      });
      expect(JSON.parse(asked.lines.join('')).status).toBe('question');
      const answered = capture();
      await runBrowserDelegateCommand(
        ['answer', JOB, '--question', 'BOQ-1', '--text', 'EU', '--json'],
        answered.print
      );
      expect(delegation.answerBrowserOperatorQuestion).toHaveBeenCalledWith({
        job_id: JOB,
        question_id: 'BOQ-1',
        answer: 'EU',
      });
      expect(JSON.parse(answered.lines.join('')).status).toBe('running');
    });

    it('credential register validates its arguments and never reads an unset password variable', async () => {
      const base = ['credential', 'register'];
      await expect(runBrowserDelegateCommand(base, () => {})).rejects.toThrow(
        /requires --origin --username --password-env/
      );
      await expect(
        runBrowserDelegateCommand(
          [...base, '--origin', 'https://example.com', '--username', 'a'],
          () => {}
        )
      ).rejects.toThrow(/requires --origin --username --password-env/);
      delete process.env.KYB_TEST_UNSET_PW;
      await expect(
        runBrowserDelegateCommand(
          [
            ...base,
            '--origin',
            'https://example.com',
            '--username',
            'a',
            '--password-env',
            'KYB_TEST_UNSET_PW',
          ],
          () => {}
        )
      ).rejects.toThrow(/KYB_TEST_UNSET_PW is empty or unset/);
      expect(siteCredentials.registerBrowserSiteCredential).not.toHaveBeenCalled();
    });

    it('credential register prints the public card only (no password)', async () => {
      process.env.KYB_TEST_CRED_PW = 'pw-never-printed';
      try {
        siteCredentials.registerBrowserSiteCredential.mockReturnValue({
          handle_id: 'BCRD-33333333-3333-4333-8333-333333333333',
          origin: 'https://example.com',
          username: 'alice',
          created_at: '2026-12-01T00:00:00.000Z',
        });
        const out = capture();
        await runBrowserDelegateCommand(
          [
            'credential',
            'register',
            '--origin',
            'https://example.com',
            '--username',
            'alice',
            '--password-env',
            'KYB_TEST_CRED_PW',
            '--json',
          ],
          out.print
        );
        expect(siteCredentials.registerBrowserSiteCredential).toHaveBeenCalledWith(
          expect.objectContaining({ password: 'pw-never-printed', created_by: 'agent:test' })
        );
        expect(out.lines.join('')).not.toContain('pw-never-printed');
        expect(JSON.parse(out.lines.join('')).handle_id).toMatch(/^BCRD-/);
      } finally {
        delete process.env.KYB_TEST_CRED_PW;
      }
    });

    it('credential capture resumes a queued request with --request-id and rejects a bad id or origin-less call', async () => {
      await expect(runBrowserDelegateCommand(['credential', 'capture'], () => {})).rejects.toThrow(
        /requires --origin/
      );
      await expect(
        runBrowserDelegateCommand(['credential', 'capture', '--request-id', 'nope'], () => {})
      ).rejects.toThrow(/--request-id must be a BBR-/);
      expect(mailbox.requestBrowserBridgeCredentialCapture).not.toHaveBeenCalled();

      const requestId = 'BBR-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      mailbox.awaitBrowserBridgeResponse.mockResolvedValue({
        request_id: requestId,
        status: 'completed',
        response: {
          origin: 'https://example.com',
          result: {
            handle_id: 'BCRD-33333333-3333-4333-8333-333333333333',
            username: 'alice',
            job_id: JOB,
            origin: 'https://example.com',
          },
        },
      });
      const out = capture();
      await runBrowserDelegateCommand(
        ['credential', 'capture', '--request-id', requestId, '--json'],
        out.print
      );
      // Resuming never enqueues a second dialog.
      expect(mailbox.requestBrowserBridgeCredentialCapture).not.toHaveBeenCalled();
      expect(mailbox.awaitBrowserBridgeResponse).toHaveBeenCalledWith(
        requestId,
        expect.objectContaining({ timeoutMs: expect.any(Number) })
      );
      const body = JSON.parse(out.lines.join(''));
      expect(body).toMatchObject({ status: 'captured', job_id: JOB, username: 'alice' });
      expect(body.next_action).toMatch(/role spawn .* --as login/);
      expect(out.lines.join('')).not.toMatch(/"password"/);

      // A declined / expired capture is an error, not a handle.
      mailbox.awaitBrowserBridgeResponse.mockResolvedValue({
        request_id: requestId,
        status: 'declined',
        response: { error: 'user declined' },
      });
      await expect(
        runBrowserDelegateCommand(['credential', 'capture', '--request-id', requestId], () => {})
      ).rejects.toThrow(/capture ended declined: user declined/);
    });

    it('report, bind and submit validate their arguments', async () => {
      await expect(runBrowserDelegateCommand(['report'], () => {})).rejects.toThrow(
        /report requires/
      );
      await expect(
        runBrowserDelegateCommand(['report', JOB, '--status', 'maybe', '--summary', 's'], () => {})
      ).rejects.toThrow(/--status must be done\|blocked/);
      await expect(
        runBrowserDelegateCommand(['report', JOB, '--status', 'done'], () => {})
      ).rejects.toThrow(/report requires --summary/);
      await expect(runBrowserDelegateCommand(['bind'], () => {})).rejects.toThrow(
        /bind requires <job_id>/
      );
      await expect(runBrowserDelegateCommand(['bind', JOB], () => {})).rejects.toThrow(
        /bind requires --session/
      );
      await expect(runBrowserDelegateCommand(['submit'], () => {})).rejects.toThrow(
        /submit requires --brief/
      );
      expect(delegation.reportBrowserOperatorJob).not.toHaveBeenCalled();
      expect(delegation.bindBrowserOperatorSession).not.toHaveBeenCalled();
      expect(delegation.submitBrowserOperatorJob).not.toHaveBeenCalled();
    });
  });
});
