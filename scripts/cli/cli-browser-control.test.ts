import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashControlStep } from '@agent/shared-vision/browser-control-sessions';
import { runBrowserControlCommand } from './cli-browser-control.js';

// The service/recording modules are mocked at the boundary — these tests pin
// the CLI's argument parsing, approval-resume wiring, review gating and the
// promote wrapper's argument assembly.
const service = vi.hoisted(() => ({
  approvalStatus: vi.fn(),
  awaitStepResult: vi.fn(),
  completeStepApproval: vi.fn(),
  drainStepSecrets: vi.fn(() => null),
  endBrowserControlSession: vi.fn(),
  enqueueSessionStep: vi.fn(
    (_input?: unknown): { status: string; request_id?: string; approval_request_id?: string } => ({
      status: 'queued',
      request_id: 'req-1',
    })
  ),
  loadPendingStep: vi.fn(),
  mintSessionIfApproved: vi.fn(),
  requestBrowserControlSession: vi.fn(),
}));
vi.mock('@agent/shared-vision/browser-control-service', () => service);

const sessions = vi.hoisted(() => ({
  listBrowserControlSessions: vi.fn(() => []),
}));
vi.mock('@agent/shared-vision/browser-control-sessions', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent/shared-vision/browser-control-sessions')>();
  return { ...actual, ...sessions };
});

const mandates = vi.hoisted(() => ({
  requestBrowserTaskMandate: vi.fn(),
  getBrowserTaskMandate: vi.fn(),
  listActiveBrowserTaskMandates: vi.fn((): unknown[] => []),
  mintSessionForMandate: vi.fn(),
  revokeBrowserTaskMandate: vi.fn(),
}));
vi.mock('@agent/shared-vision/browser-task-mandate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/shared-vision/browser-task-mandate')>();
  return { ...actual, ...mandates };
});

// Real confirm-gap logic (hash binding, expiry, role) — only job discovery is stubbed.
const delegation = vi.hoisted(() => ({
  findActiveBrowserOperatorJobForSession: vi.fn((): unknown => null),
}));
vi.mock('@agent/shared-vision/browser-operator-delegation', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent/shared-vision/browser-operator-delegation')>();
  return { ...actual, ...delegation };
});

const recording = vi.hoisted(() => ({
  exportBrowserControlRecording: vi.fn(),
  listExportedRecordings: vi.fn(() => []),
  loadExportedRecording: vi.fn(),
  reviewExportedRecording: vi.fn(),
}));
vi.mock('@agent/shared-vision/browser-control-recording', () => recording);

const execCalls = vi.hoisted(() => ({ args: [] as string[][] }));
vi.mock('@agent/core/secure-io', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/secure-io')>();
  return {
    ...actual,
    safeExec: vi.fn((_cmd: string, args: string[]) => {
      execCalls.args.push(args);
      return 'promoted ok';
    }),
  };
});

vi.mock('@agent/core/authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/authority')>();
  return {
    ...actual,
    withExecutionContext: vi.fn((_c: string, fn: () => unknown) => fn()),
    withExecutionContextAsync: vi.fn(async (_c: string, fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('./cli-browser-bridge.js', () => ({
  resolveBrowserBridgeActor: () => 'agent:test',
}));

const readiness = vi.hoisted(() => ({
  diagnoseBrowserBridgeReadiness: vi.fn(() => ({
    status: 'fail',
    checkout_root: '/repo',
    host_js_present: true,
    heartbeat: null,
    checks: [
      {
        id: 'heartbeat',
        severity: 'fail',
        summary: 'No extension poll heartbeat in this checkout',
        next: 'Open the Side Panel',
      },
    ],
    next_steps: ['Open the Side Panel'],
  })),
  formatBrowserBridgeReadinessHint: vi.fn(
    () => '[browser-bridge] readiness=fail\n- heartbeat: No extension poll heartbeat'
  ),
}));
vi.mock('@agent/shared-vision/browser-bridge-readiness', () => readiness);

function capture() {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

const mintedSession = {
  session_id: 'BCS-11111111-2222-3333-4444-555555555555',
  origin: 'https://example.com',
};

beforeEach(() => {
  vi.clearAllMocks();
  execCalls.args.length = 0;
  service.drainStepSecrets.mockReturnValue(null);
  delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(null);
  service.enqueueSessionStep.mockReturnValue({ status: 'queued', request_id: 'req-1' });
  service.awaitStepResult.mockResolvedValue({
    status: 'completed',
    response: { result: { ok: true } },
  });
});

describe('browser control open --approval resume', () => {
  it('mints from an existing approval instead of creating a new request', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: {
        justification: {
          requestedEffects: ['browser-control:https://example.com', 'browser-control-ceiling:low'],
        },
      },
    });
    service.mintSessionIfApproved.mockReturnValue({
      status: 'minted',
      session: mintedSession,
    });

    const out = capture();
    await runBrowserControlCommand(
      ['open', 'https://example.com/inbox', '--approval', 'APR-1'],
      out.print
    );

    expect(service.requestBrowserControlSession).not.toHaveBeenCalled();
    expect(service.mintSessionIfApproved).toHaveBeenCalledWith(
      'APR-1',
      expect.objectContaining({ origin: 'https://example.com' })
    );
    expect(service.enqueueSessionStep).toHaveBeenCalledWith(
      expect.objectContaining({
        step: expect.objectContaining({ op: 'open_tab', url: 'https://example.com/inbox' }),
      })
    );
  });

  it('defaults the opened tab to the approved origin when no url is given', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: {
        justification: {
          requestedEffects: ['browser-control:https://example.com', 'browser-control-ceiling:low'],
        },
      },
    });
    service.mintSessionIfApproved.mockReturnValue({
      status: 'minted',
      session: mintedSession,
    });

    await runBrowserControlCommand(['open', '--approval', 'APR-1'], capture().print);
    expect(service.enqueueSessionStep).toHaveBeenCalledWith(
      expect.objectContaining({
        step: expect.objectContaining({ op: 'open_tab', url: 'https://example.com' }),
      })
    );
  });

  it('refuses a url whose origin the approval was not granted for', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: {
        justification: {
          requestedEffects: ['browser-control:https://example.com', 'browser-control-ceiling:low'],
        },
      },
    });
    await expect(
      runBrowserControlCommand(
        ['open', 'https://evil.example.net/', '--approval', 'APR-1'],
        () => {}
      )
    ).rejects.toThrow(/url origin does not match approval/);
    expect(service.mintSessionIfApproved).not.toHaveBeenCalled();
  });

  it('recovers the approved ceiling instead of minting a wider lease', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: {
        justification: {
          requestedEffects: [
            'browser-control:https://example.com',
            'browser-control-ceiling:observe',
          ],
        },
      },
    });
    service.mintSessionIfApproved.mockReturnValue({
      status: 'minted',
      session: { ...mintedSession },
    });
    await runBrowserControlCommand(['open', '--approval', 'APR-obs'], capture().print);
    expect(service.mintSessionIfApproved).toHaveBeenCalledWith(
      'APR-obs',
      expect.objectContaining({ risk_ceiling: 'observe' })
    );
  });

  it('refuses a --ceiling wider than the approval granted', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: {
        justification: {
          requestedEffects: [
            'browser-control:https://example.com',
            'browser-control-ceiling:observe',
          ],
        },
      },
    });
    await expect(
      runBrowserControlCommand(['open', '--approval', 'APR-obs', '--ceiling', 'low'], () => {})
    ).rejects.toThrow(/exceeds the approved ceiling observe/);
    expect(service.mintSessionIfApproved).not.toHaveBeenCalled();
  });

  it('falls back to the draft text for approvals created before the marker', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: {
        details: 'Origin: https://example.com\nRisk ceiling: observe',
        justification: { requestedEffects: ['browser-control:https://example.com'] },
      },
    });
    service.mintSessionIfApproved.mockReturnValue({
      status: 'minted',
      session: { ...mintedSession },
    });
    await runBrowserControlCommand(['open', '--approval', 'APR-old'], capture().print);
    expect(service.mintSessionIfApproved).toHaveBeenCalledWith(
      'APR-old',
      expect.objectContaining({ risk_ceiling: 'observe' })
    );
  });

  it('refuses a non-browser-control approval id', async () => {
    service.approvalStatus.mockReturnValue({
      status: 'approved',
      record: { justification: { requestedEffects: ['something-else:x'] } },
    });
    await expect(
      runBrowserControlCommand(['open', '--approval', 'APR-9'], () => {})
    ).rejects.toThrow(/not a browser-control session request/);
  });

  it('requests a fresh approval on the normal open path', async () => {
    service.requestBrowserControlSession.mockReturnValue({
      approval_request_id: 'APR-new',
      origin: 'https://example.com',
    });
    const out = capture();
    await runBrowserControlCommand(
      ['open', 'https://example.com', '--no-wait', '--json'],
      out.print
    );
    const printed = JSON.parse(out.lines.join('\n')) as Record<string, string>;
    expect(printed.status).toBe('approval_pending');
    expect(printed.human_action).toContain('--approve APR-new');
    expect(printed.human_action).toContain('--new-window');
    expect(printed.agent_resume).toContain('--approval APR-new');
    expect(printed.then).toContain('--approval APR-new');
    expect(service.mintSessionIfApproved).not.toHaveBeenCalled();
  });

  it('prints Human/Agent lines in non-JSON pending mode', async () => {
    service.requestBrowserControlSession.mockReturnValue({
      approval_request_id: 'APR-human',
      origin: 'https://example.com',
    });
    const out = capture();
    await runBrowserControlCommand(['open', 'https://example.com', '--no-wait'], out.print);
    expect(out.lines[0]).toMatch(/^Human: .*--approve APR-human --new-window/);
    expect(out.lines[1]).toMatch(/^Agent: .*--approval APR-human/);
  });
});

describe('browser control option validation', () => {
  it.each([
    [['open', 'https://example.com', '--ceiling', 'bogus'], /--ceiling must be low\|observe/],
    [
      ['snapshot', '--session', 'BCS-x', '--timeout-sec', 'abc'],
      /--timeout-sec must be a positive number/,
    ],
    [
      ['snapshot', '--session', 'BCS-x', '--timeout-sec', '0'],
      /--timeout-sec must be a positive number/,
    ],
  ])('rejects %j', async (args, pattern) => {
    await expect(runBrowserControlCommand(args, () => {})).rejects.toThrow(pattern);
  });
});

describe('browser control promote', () => {
  const approvedRecording = {
    recording_id: 'BCR-1',
    schema_version: 'browser-recording.v1',
    tab: { origin: 'https://slack.example.com', title: 'Slack admin flow' },
    review: { status: 'approved' },
  };

  it('refuses to promote a recording whose review is not approved', async () => {
    recording.loadExportedRecording.mockReturnValue({
      ...approvedRecording,
      review: { status: 'pending' },
    });
    await expect(
      runBrowserControlCommand(['promote', '--recording', 'BCR-1'], () => {})
    ).rejects.toThrow(/review is "pending"/);
    expect(execCalls.args).toHaveLength(0);
  });

  it('assembles promote-procedure arguments from recording metadata', async () => {
    recording.loadExportedRecording.mockReturnValue(approvedRecording);
    const out = capture();
    await runBrowserControlCommand(
      ['promote', '--recording', 'BCR-1', '--intent', 'open settings, create app'],
      out.print
    );
    expect(execCalls.args).toHaveLength(1);
    const args = execCalls.args[0];
    expect(args).toContain('scripts/promote/promote_procedure.ts');
    expect(args).toContain('--recording');
    expect(args).toContain('--procedure-id');
    expect(args).toContain('slack-example-com');
    expect(args).toContain(JSON.stringify(['open settings', 'create app']));
    expect(out.lines.join('\n')).toContain('promoted');
  });

  it('forwards an explicit --id and --mission', async () => {
    recording.loadExportedRecording.mockReturnValue(approvedRecording);
    await runBrowserControlCommand(
      ['promote', '--recording', 'BCR-1', '--id', 'my-proc', '--mission', 'MSN-X'],
      () => {}
    );
    const args = execCalls.args[0];
    expect(args).toContain('my-proc');
    expect(args).toContain('--mission-id');
    expect(args).toContain('MSN-X');
  });
});

describe('browser control doctor / pending diagnostics', () => {
  it('prints readiness and exits non-zero when doctor finds a fail', async () => {
    const out = capture();
    await expect(runBrowserControlCommand(['doctor', '--json'], out.print)).rejects.toThrow(
      /browser bridge not ready/
    );
    const printed = JSON.parse(out.lines.join('\n')) as { status: string };
    expect(printed.status).toBe('fail');
    expect(readiness.diagnoseBrowserBridgeReadiness).toHaveBeenCalled();
  });

  it('attaches readiness when a step stays pending', async () => {
    sessions.listBrowserControlSessions.mockReturnValue([
      {
        session_id: 'BCS-11111111-2222-3333-4444-555555555555',
        status: 'active',
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ]);
    service.awaitStepResult.mockResolvedValue({ status: 'pending' });
    const out = capture();
    await expect(
      runBrowserControlCommand(
        ['tabs', '--session', 'BCS-11111111-2222-3333-4444-555555555555', '--json'],
        out.print
      )
    ).rejects.toThrow(/readiness=fail/);
    const printed = JSON.parse(out.lines.join('\n')) as {
      status: string;
      readiness?: { status: string };
    };
    expect(printed.status).toBe('pending');
    expect(printed.readiness?.status).toBe('fail');
  });

  it('rejects host-retarget without a valid extension id', async () => {
    await expect(runBrowserControlCommand(['host-retarget'], () => {})).rejects.toThrow(
      /--extension-id/
    );
  });
});

describe('browser control step verbs bound to a browser-operator job', () => {
  const sessionId = 'BCS-11111111-2222-3333-4444-555555555555';
  const stepArgs = ['submit', 'ref-1', '--session', sessionId, '--step-id', 'step-submit-1'];
  const boundStep = { step_id: 'step-submit-1', op: 'submit_form', ref: 'ref-1' };

  function jobWithConfirm(
    overrides: { step?: Record<string, unknown>; applied?: boolean; expiresAt?: string } = {}
  ) {
    return {
      job_id: 'BOD-1',
      session_id: sessionId,
      status: 'running',
      active_role: 'checkout',
      pending_confirm: {
        approval_request_id: 'APR-1',
        content: { step_hash: hashControlStep(overrides.step ?? boundStep) },
        ...(overrides.applied === false ? {} : { applied_at: '2026-12-03T00:00:00.000Z' }),
        expires_at: overrides.expiresAt ?? '2999-01-01T00:00:00.000Z',
      },
    };
  }

  it('passes job_id when an applied confirm covers the exact step', async () => {
    delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(jobWithConfirm());
    await runBrowserControlCommand(stepArgs, capture().print);
    expect(service.enqueueSessionStep).toHaveBeenCalledWith(
      expect.objectContaining({ session_id: sessionId, job_id: 'BOD-1', step: boundStep })
    );
  });

  it('keeps the per-step approval when the session has no confirm', async () => {
    delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(null);
    service.enqueueSessionStep.mockReturnValue({
      status: 'approval_required',
      approval_request_id: 'APR-9',
    });
    const out = capture();
    await runBrowserControlCommand([...stepArgs, '--json'], out.print);
    expect(service.enqueueSessionStep.mock.calls[0]?.[0]).not.toHaveProperty('job_id');
    expect(out.lines.join('\n')).toContain('approval_required');
  });

  it('does not bypass approval for a job without a pending confirm', async () => {
    const job = { ...jobWithConfirm(), pending_confirm: undefined };
    delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(job);
    await runBrowserControlCommand(stepArgs, capture().print);
    expect(service.enqueueSessionStep.mock.calls[0]?.[0]).not.toHaveProperty('job_id');
  });

  it('does not bypass approval when the confirm covers a different step', async () => {
    delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(
      jobWithConfirm({ step: { step_id: 'other', op: 'submit_form', ref: 'ref-2' } })
    );
    await runBrowserControlCommand(stepArgs, capture().print);
    expect(service.enqueueSessionStep.mock.calls[0]?.[0]).not.toHaveProperty('job_id');
  });

  it('does not bypass approval for an unapplied or expired confirm', async () => {
    delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(
      jobWithConfirm({ applied: false })
    );
    await runBrowserControlCommand(stepArgs, capture().print);
    delegation.findActiveBrowserOperatorJobForSession.mockReturnValue(
      jobWithConfirm({ expiresAt: '2000-01-01T00:00:00.000Z' })
    );
    await runBrowserControlCommand(stepArgs, capture().print);
    for (const call of service.enqueueSessionStep.mock.calls) {
      expect(call[0]).not.toHaveProperty('job_id');
    }
  });
});

describe('browser control mandate', () => {
  it('rejects a non-http(s) origin before requesting any approval', async () => {
    await expect(
      runBrowserControlCommand(
        ['mandate', 'request', '--origins', 'https://a.example.com,not-an-origin'],
        capture().print
      )
    ).rejects.toThrow(/not a canonical http\(s\) origin/);
    expect(mandates.requestBrowserTaskMandate).not.toHaveBeenCalled();
  });

  it('rejects a bad --profile and a non-numeric --max-amount', async () => {
    await expect(
      runBrowserControlCommand(
        ['mandate', 'request', '--origins', 'https://a.example.com', '--profile', 'yolo'],
        capture().print
      )
    ).rejects.toThrow(/--profile/);
    await expect(
      runBrowserControlCommand(
        ['mandate', 'request', '--origins', 'https://a.example.com', '--max-amount', '12.5'],
        capture().print
      )
    ).rejects.toThrow(/--max-amount/);
    expect(mandates.requestBrowserTaskMandate).not.toHaveBeenCalled();
  });

  it('requests one approval for all origins and prints the human command', async () => {
    mandates.requestBrowserTaskMandate.mockReturnValue({
      mandate_id: 'MND-11111111-2222-3333-4444-555555555555',
      approval_request_id: 'APR-9',
      origins: ['https://a.example.com', 'https://b.example.com'],
      expires_at: '2026-12-03T10:00:00.000Z',
    });
    const out = capture();
    await runBrowserControlCommand(
      [
        'mandate',
        'request',
        '--origins',
        'https://a.example.com/x,https://b.example.com',
        '--payees',
        'Acme, Beta',
        '--max-amount',
        '5000',
      ],
      out.print
    );
    expect(mandates.requestBrowserTaskMandate).toHaveBeenCalledWith(
      expect.objectContaining({
        origins: ['https://a.example.com', 'https://b.example.com'],
        payees: ['Acme', 'Beta'],
        max_amount_jpy: 5000,
        risk_profile: 'convenience',
      })
    );
    const text = out.lines.join('\n');
    expect(text).toContain('pnpm kyberion approvals --approve APR-9 --new-window');
    expect(text).toContain('委任サイトを一括許可');
  });

  it('open mints a session for an in-mandate origin and queues open_tab without a new approval', async () => {
    const mandate = {
      mandate_id: 'MND-11111111-2222-3333-4444-555555555555',
      status: 'active',
      origins: ['https://a.example.com'],
      expires_at: '2999-01-01T00:00:00.000Z',
      approval_request_id: 'APR-9',
    };
    mandates.getBrowserTaskMandate.mockReturnValue(mandate);
    mandates.mintSessionForMandate.mockReturnValue(mintedSession);
    await runBrowserControlCommand(
      ['mandate', 'open', mandate.mandate_id, 'https://a.example.com/home'],
      capture().print
    );
    expect(mandates.mintSessionForMandate).toHaveBeenCalledWith(
      expect.objectContaining({ mandate_id: mandate.mandate_id, origin: 'https://a.example.com' })
    );
    expect(service.requestBrowserControlSession).not.toHaveBeenCalled();
    expect(service.enqueueSessionStep).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: mintedSession.session_id,
        step: expect.objectContaining({ op: 'open_tab', url: 'https://a.example.com/home' }),
      })
    );
  });

  it('open refuses an origin outside the mandate', async () => {
    mandates.getBrowserTaskMandate.mockReturnValue({
      mandate_id: 'MND-11111111-2222-3333-4444-555555555555',
      status: 'active',
      origins: ['https://a.example.com'],
      expires_at: '2999-01-01T00:00:00.000Z',
      approval_request_id: 'APR-9',
    });
    await expect(
      runBrowserControlCommand(
        ['mandate', 'open', 'MND-11111111-2222-3333-4444-555555555555', 'https://evil.example.com'],
        capture().print
      )
    ).rejects.toThrow(/not in mandate/);
    expect(mandates.mintSessionForMandate).not.toHaveBeenCalled();
  });
});
