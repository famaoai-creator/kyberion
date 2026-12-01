import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import {
  answerBrowserOperatorQuestion,
  askBrowserOperatorQuestion,
  applyBrowserOperatorConfirm,
  bindBrowserOperatorSession,
  cancelBrowserOperatorJob,
  createLoginAwareDrivePolicy,
  createObserveDrivePolicy,
  detectMfaInProgress,
  findLoginAffordanceRef,
  hasLoginForm,
  hasPasskeyOrMfaChallenge,
  inferLoggedInFromSnapshot,
  projectBrowserOperatorStatus,
  proposeBrowserOperatorConfirm,
  releaseBrowserOperatorRole,
  reportBrowserOperatorJob,
  requestBrowserOperatorHumanActuation,
  resumeBrowserOperatorHumanActuation,
  runBrowserOperatorDrive,
  spawnBrowserOperatorRole,
  submitBrowserOperatorJob,
  useBrowserOperatorLoginCredential,
  validateBrowserOperatorBrief,
} from './browser-operator-delegation.js';
import {
  overrideBrowserSiteCredentialKeyForTests,
  registerBrowserSiteCredential,
} from './browser-site-credentials.js';

const ROOT = pathResolver.rootResolve(BROWSER_CONTROL_ROOT_PATH);
const SESSIONS = path.join(ROOT, 'sessions');
const DELEGATIONS = path.join(ROOT, 'delegations');
const CREDS = path.join(ROOT, 'site-credentials');
const KEY = path.join(ROOT, '.site-credential-key');

const BRIEF = {
  version: 1,
  goal: 'Open example.com and report the page title',
  constraints: ['Do not leave example.com', 'Do not submit forms'],
  stop_conditions: ['Page title captured', 'Captcha or login wall'],
  allowed_origins: ['https://example.com/path'],
  risk_ceiling: 'observe' as const,
  report_fields: ['title'],
};

function writeActiveSession(origin = 'https://example.com'): string {
  const sessionId = 'BCS-11111111-1111-4111-8111-111111111111';
  safeMkdir(SESSIONS);
  safeWriteFile(
    path.join(SESSIONS, `${sessionId}.json`),
    JSON.stringify({
      session_id: sessionId,
      lease_id: 'LCS-11111111-1111-4111-8111-111111111111',
      origin,
      risk_ceiling: 'observe',
      status: 'active',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      requested_by: { actor_id: 'tester' },
      approval_request_id: 'APR-test',
      approved_step_hashes: [],
    })
  );
  return sessionId;
}

describe('browser-operator-delegation', () => {
  beforeEach(() => {
    overrideBrowserSiteCredentialKeyForTests(randomBytes(32));
    for (const dir of [DELEGATIONS, SESSIONS, CREDS]) {
      safeRmSync(dir, { recursive: true, force: true });
    }
    safeRmSync(KEY, { force: true });
  });

  afterEach(() => {
    for (const dir of [DELEGATIONS, SESSIONS, CREDS]) {
      safeRmSync(dir, { recursive: true, force: true });
    }
    safeRmSync(KEY, { force: true });
    overrideBrowserSiteCredentialKeyForTests(null);
  });

  it('validates a self-contained brief and normalizes origins', () => {
    const brief = validateBrowserOperatorBrief(BRIEF);
    expect(brief.allowed_origins).toEqual(['https://example.com']);
    expect(brief.report_fields).toEqual(['title']);
  });

  it('rejects secret-named keys in the brief', () => {
    expect(() =>
      validateBrowserOperatorBrief({
        ...BRIEF,
        notes: undefined,
        password: 'nope',
      })
    ).toThrow(/SECRET_FORBIDDEN/);
  });

  it('runs planner/executor handoff without exposing session detail in status', () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'planner', mission_id: 'MSN-TEST' },
    });
    expect(job.status).toBe('queued');

    const sessionId = writeActiveSession();
    const bound = bindBrowserOperatorSession({ job_id: job.job_id, session_id: sessionId });
    expect(bound.status).toBe('running');
    expect(bound.session_id).toBe(sessionId);

    const asked = askBrowserOperatorQuestion({
      job_id: job.job_id,
      text: 'Cookie banner — dismiss or leave?',
    });
    expect(asked.status).toBe('question');
    const questionId = asked.questions[0]?.question_id;
    expect(questionId).toBeTruthy();

    answerBrowserOperatorQuestion({
      job_id: job.job_id,
      question_id: questionId!,
      answer: 'Dismiss and continue',
    });

    const done = reportBrowserOperatorJob({
      job_id: job.job_id,
      status: 'done',
      summary: 'Captured the title',
      fields: { title: 'Example Domain' },
    });
    expect(done.status).toBe('done');

    const projection = projectBrowserOperatorStatus(done);
    expect(projection.session_bound).toBe(true);
    expect(projection).not.toHaveProperty('session_id');
    expect(projection.final_report?.fields).toEqual({ title: 'Example Domain' });
    expect(projection.open_questions).toEqual([]);
  });

  it('blocks when the bound session origin is outside the brief', () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'planner' },
    });
    const sessionId = writeActiveSession('https://other.example');
    expect(() => bindBrowserOperatorSession({ job_id: job.job_id, session_id: sessionId })).toThrow(
      /ORIGIN/
    );
  });

  it('requires report_fields on done and blocked_reason on blocked', () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'planner' },
    });
    bindBrowserOperatorSession({
      job_id: job.job_id,
      session_id: writeActiveSession(),
    });
    expect(() =>
      reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'done',
        summary: 'missing field',
        fields: {},
      })
    ).toThrow(/missing required field "title"/);

    expect(() =>
      reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'blocked',
        summary: 'stopped',
      })
    ).toThrow(/blocked_reason/);

    const blocked = reportBrowserOperatorJob({
      job_id: job.job_id,
      status: 'blocked',
      summary: 'Captcha',
      blocked_reason: 'Captcha requires human actuation',
    });
    expect(blocked.status).toBe('blocked');
    expect(() => cancelBrowserOperatorJob({ job_id: job.job_id })).toThrow(/TERMINAL/);
  });

  it('keeps credentials on login and content-hash confirm on checkout (Muse flow)', async () => {
    const museBrief = {
      version: 1,
      goal: 'Apply with points only',
      constraints: ['No external payment apps'],
      stop_conditions: ['Confirm screen', 'CAPTCHA'],
      allowed_origins: ['https://www.satofull.jp'],
      report_fields: ['item', 'amount', 'points'],
    };
    const job = submitBrowserOperatorJob({
      brief: museBrief,
      requested_by: { actor_id: 'mocha' },
    });
    bindBrowserOperatorSession({
      job_id: job.job_id,
      session_id: writeActiveSession('https://www.satofull.jp'),
    });

    const card = registerBrowserSiteCredential({
      origin: 'https://www.satofull.jp',
      username: 'donor@example.com',
      password: 'not-for-chat',
      created_by: 'operator',
    });
    expect(JSON.stringify(card)).not.toContain('not-for-chat');

    await expect(
      useBrowserOperatorLoginCredential({ job_id: job.job_id, handle_id: card.handle_id })
    ).rejects.toThrow(/login role/);

    spawnBrowserOperatorRole({ job_id: job.job_id, role: 'login' });
    let sawPassword = false;
    const used = await useBrowserOperatorLoginCredential({
      job_id: job.job_id,
      handle_id: card.handle_id,
      onMaterial: (material) => {
        sawPassword = material.password === 'not-for-chat';
      },
    });
    expect(sawPassword).toBe(true);
    expect(used).not.toHaveProperty('password');

    releaseBrowserOperatorRole({ job_id: job.job_id });
    spawnBrowserOperatorRole({ job_id: job.job_id, role: 'checkout' });
    await expect(
      useBrowserOperatorLoginCredential({ job_id: job.job_id, handle_id: card.handle_id })
    ).rejects.toThrow(/login role/);

    const content = { item: '米', amount: 10000, points: 10000, payment: 'points_only' };
    const proposed = proposeBrowserOperatorConfirm({
      job_id: job.job_id,
      content,
      createApproval: ({ content_hash }) => ({
        approval_request_id: `APR-confirm-${content_hash.slice(0, 8)}`,
      }),
    });
    expect(proposed.job.status).toBe('awaiting_confirm');
    expect(() =>
      applyBrowserOperatorConfirm({
        job_id: job.job_id,
        approval_request_id: proposed.approval_request_id,
        loadApproval: () =>
          ({
            id: proposed.approval_request_id,
            status: 'approved',
            accountability: { payloadHash: 'deadbeef' },
          }) as never,
      })
    ).toThrow(/payload hash/);

    const applied = applyBrowserOperatorConfirm({
      job_id: job.job_id,
      approval_request_id: proposed.approval_request_id,
      loadApproval: () =>
        ({
          id: proposed.approval_request_id,
          status: 'approved',
          accountability: { payloadHash: proposed.content_hash },
        }) as never,
    });
    const projection = projectBrowserOperatorStatus(applied);
    expect(JSON.stringify(projection)).not.toContain('not-for-chat');
    expect(projection.credential_use_count).toBe(1);
    expect(projection.pending_confirm?.applied).toBe(true);
  });

  it('treats CAPTCHA as awaiting_human_actuation and resumes on observation', () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'mocha' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const handed = requestBrowserOperatorHumanActuation({
      job_id: job.job_id,
      reason: 'CAPTCHA on login page',
      resume_check: 'captcha cleared',
    });
    expect(handed.status).toBe('awaiting_human_actuation');
    expect(() =>
      resumeBrowserOperatorHumanActuation({
        job_id: job.job_id,
        observation: 'still blocked',
      })
    ).toThrow(/resume_check/);
    const resumed = resumeBrowserOperatorHumanActuation({
      job_id: job.job_id,
      observation: 'Operator cleared captcha; captcha cleared',
    });
    expect(resumed.status).toBe('running');
    expect(projectBrowserOperatorStatus(resumed).human_actuation?.resumed).toBe(true);
  });

  it('drive observe policy snapshots once then reports done with required fields', async () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'driver' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const enqueued: string[] = [];
    const drive = await runBrowserOperatorDrive({
      job_id: job.job_id,
      adapters: {
        decideNext: createObserveDrivePolicy({ max_steps: 4 }),
        enqueueStep: async ({ step }) => {
          enqueued.push(step.op);
          return { status: 'queued', request_id: `BBR-${step.step_id}` };
        },
        awaitStep: async () => ({
          status: 'completed',
          response: {
            result: {
              snapshot: {
                title: 'Example Domain',
                url: 'https://example.com/',
                text: 'Page title captured on Example Domain',
              },
            },
          },
        }),
      },
    });
    expect(enqueued).toEqual(['snapshot']);
    expect(drive.status).toBe('done');
    expect(drive.job.final_report?.fields?.title).toBe('Example Domain');
  });

  it('drive with max_steps=1 still analyzes the snapshot instead of discarding it', async () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'driver' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const drive = await runBrowserOperatorDrive({
      job_id: job.job_id,
      max_steps: 1,
      adapters: {
        decideNext: createObserveDrivePolicy({ max_steps: 1 }),
        enqueueStep: async ({ step }) => ({
          status: 'queued',
          request_id: `BBR-${step.step_id}`,
        }),
        awaitStep: async () => ({
          status: 'completed',
          response: {
            result: {
              snapshot: {
                title: 'One Step',
                url: 'https://example.com/',
                text: 'Page title captured',
              },
            },
          },
        }),
      },
    });
    expect(drive.status).toBe('done');
    expect(drive.steps_run).toBe(1);
    expect(drive.job.final_report?.fields?.title).toBe('One Step');
  });

  it('detects passkey/MFA soft hints and mfa_in_progress step errors', () => {
    expect(
      hasPasskeyOrMfaChallenge({
        title: 'Use your passkey',
        text: 'Continue with biometrics',
      })
    ).toBe(true);
    expect(
      hasPasskeyOrMfaChallenge({
        title: 'Sign in',
        elements: [{ role: 'button', name: 'パスキーで続行', ref: '@e1' }],
      })
    ).toBe(true);
    // Marketing body copy alone is not a soft hint (avoids false pause).
    expect(
      hasPasskeyOrMfaChallenge({
        title: 'さとふる',
        text: 'パスキー対応で安心。二段階認証もご利用いただけます。',
      })
    ).toBe(false);
    expect(hasPasskeyOrMfaChallenge({ title: 'Login', text: 'メールアドレス パスワード' })).toBe(
      false
    );
    expect(
      detectMfaInProgress({
        status: 'paused',
        response: {
          error:
            'mfa_in_progress: Passkey/WebAuthn (or MFA) is waiting for the human. Complete the OS dialog, then resume (no automatic passkey fill).',
          result: {
            pause_kind: 'mfa_in_progress',
            mfa: { status: 'mfa_in_progress', kind: 'webauthn' },
          },
        },
      }).active
    ).toBe(true);
    expect(
      detectMfaInProgress({
        status: 'failed',
        response: {
          error:
            'mfa_in_progress: Passkey/WebAuthn (or MFA) is waiting for the human. Complete the OS dialog, then resume (no automatic passkey fill).',
        },
      }).active
    ).toBe(true);
  });

  it('drive pauses on mfa_in_progress like need_host_permission', async () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'driver' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const drive = await runBrowserOperatorDrive({
      job_id: job.job_id,
      adapters: {
        decideNext: createObserveDrivePolicy({ max_steps: 4 }),
        enqueueStep: async ({ step }) => ({
          status: 'queued',
          request_id: `BBR-${step.step_id}`,
        }),
        awaitStep: async () => ({
          status: 'paused',
          response: {
            error:
              'mfa_in_progress: Passkey/WebAuthn (or MFA) is waiting for the human. Complete the OS dialog, then resume (no automatic passkey fill).',
            result: {
              pause_kind: 'mfa_in_progress',
              mfa: { status: 'mfa_in_progress', kind: 'webauthn' },
            },
          },
        }),
      },
    });
    expect(drive.status).toBe('awaiting_human_actuation');
    expect(drive.paused?.detail).toMatch(/mfa_in_progress/);
    expect(drive.paused?.pause_kind).toBe('mfa_in_progress');
    expect(drive.paused?.agent_resume).toMatch(/handoff resume/);
    expect(drive.paused?.detail_ja).toMatch(/パスキー/);
    expect(drive.job.human_actuation?.resume_check).toBe('passkey or MFA completed');
  });

  it('MFA resume accepts short aliases like done / パスキー完了', () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'driver' },
    });
    requestBrowserOperatorHumanActuation({
      job_id: job.job_id,
      reason: 'mfa_in_progress',
      resume_check: 'passkey or MFA completed',
    });
    const resumed = resumeBrowserOperatorHumanActuation({
      job_id: job.job_id,
      observation: 'パスキー完了',
    });
    expect(resumed.status).toBe('queued');
  });

  it('marketing passkey copy does not hard-pause observe drive', async () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'driver' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const drive = await runBrowserOperatorDrive({
      job_id: job.job_id,
      adapters: {
        decideNext: createObserveDrivePolicy({ max_steps: 4 }),
        enqueueStep: async ({ step }) => ({
          status: 'queued',
          request_id: `BBR-${step.step_id}`,
        }),
        awaitStep: async () => ({
          status: 'completed',
          response: {
            result: {
              snapshot: {
                title: 'さとふる',
                url: 'https://www.satofull.jp/',
                text: 'パスキー対応で安心。二段階認証もご利用いただけます。ログイン',
              },
            },
          },
        }),
      },
    });
    expect(drive.status).toBe('done');
    expect(drive.job.status).toBe('done');
  });

  it('drive pauses on need_host_permission instead of failing closed as blocked', async () => {
    const job = submitBrowserOperatorJob({
      brief: BRIEF,
      requested_by: { actor_id: 'driver' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const drive = await runBrowserOperatorDrive({
      job_id: job.job_id,
      adapters: {
        decideNext: createObserveDrivePolicy({ max_steps: 4 }),
        enqueueStep: async ({ step }) => ({
          status: 'queued',
          request_id: `BBR-${step.step_id}`,
        }),
        awaitStep: async () => ({
          status: 'paused',
          response: {
            error:
              'need_host_permission: Side Panel の「このタブを接続」でこの origin へのアクセスを一度許可してください。',
            result: { pause_kind: 'need_host_permission' },
          },
        }),
      },
    });
    expect(drive.status).toBe('awaiting_human_actuation');
    expect(drive.paused?.mode).toBe('awaiting_human_actuation');
    expect(drive.paused?.pause_kind).toBe('need_host_permission');
  });

  it('does not treat マイページ alone as logged_in', () => {
    expect(
      inferLoggedInFromSnapshot({
        title: 'さとふる',
        url: 'https://www.satofull.jp/',
        text: 'ログイン 新規会員登録 マイページ お礼品',
      })
    ).toBe(false);
    expect(
      inferLoggedInFromSnapshot({
        title: 'マイページ',
        text: 'ログアウト',
        elements: [{ role: 'link', name: 'ログアウト', ref: '@e1' }],
      })
    ).toBe(true);
  });

  it('login-aware policy clicks login then reports form ready', async () => {
    const job = submitBrowserOperatorJob({
      brief: {
        ...BRIEF,
        stop_conditions: ['login.php', 'メールアドレス'],
        report_fields: ['page_title', 'url', 'logged_in', 'stop_reason', 'login_form'],
      },
      requested_by: { actor_id: 'driver' },
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
    const enqueued: string[] = [];
    let round = 0;
    const drive = await runBrowserOperatorDrive({
      job_id: job.job_id,
      max_steps: 4,
      adapters: {
        decideNext: createLoginAwareDrivePolicy({ max_steps: 4 }),
        enqueueStep: async ({ step }) => {
          enqueued.push(step.op + (step.ref ? `:${step.ref}` : ''));
          return { status: 'queued', request_id: `BBR-${step.step_id}` };
        },
        awaitStep: async () => {
          round += 1;
          if (round === 1) {
            return {
              status: 'completed',
              response: {
                result: {
                  snapshot: {
                    title: 'さとふる',
                    url: 'https://www.satofull.jp/',
                    text: 'ログイン 新規会員登録',
                    elements: [
                      { ref: '@link_login', role: 'link', name: 'ログイン', text: 'ログイン' },
                    ],
                  },
                },
              },
            };
          }
          if (round === 2) {
            return { status: 'completed', response: { result: { outcome: { status: 'done' } } } };
          }
          return {
            status: 'completed',
            response: {
              result: {
                snapshot: {
                  title: 'ログイン | さとふる',
                  url: 'https://www.satofull.jp/mypage/login.php',
                  text: 'メールアドレス パスワード',
                  elements: [
                    { ref: '@email', role: 'textbox', name: 'mypage_login_email' },
                    { ref: '@pass', role: 'textbox', name: 'mypage_login_pass' },
                  ],
                },
              },
            },
          };
        },
      },
    });
    expect(enqueued).toEqual(['snapshot', 'click_ref:@link_login', 'snapshot']);
    expect(drive.status).toBe('done');
    expect(drive.job.final_report?.fields?.stop_reason).toMatch(/login\.php|login_form_ready/);
    expect(drive.job.final_report?.fields?.login_form).toBe(true);
    expect(drive.job.final_report?.fields?.logged_in).toBe(false);
    expect(
      hasLoginForm({
        url: 'https://www.satofull.jp/mypage/login.php',
        elements: [{ role: 'textbox', name: 'mypage_login_pass' }],
      })
    ).toBe(true);
    expect(
      findLoginAffordanceRef({ elements: [{ role: 'link', name: 'ログイン', ref: '@x' }] })
    ).toBe('@x');
  });
});
