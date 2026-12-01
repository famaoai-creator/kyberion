import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import {
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import {
  assertBrowserOperatorRecheckSource,
  assertBrowserOperatorRecheckStep,
  BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
  BROWSER_OPERATOR_RECHECK_ALLOWED_OPS,
  buildBrowserOperatorHandoffNotify,
  detectCaptchaChallenge,
  isBrowserOperatorHumanActuationStale,
  listBrowserOperatorGates,
  projectBrowserOperatorGate,
  loadBrowserOperatorJob,
  submitBrowserOperatorRecheck,
  getActiveBrowserOperatorRecheckSuspension,
  getBrowserOperatorRecheckBackoff,
  listBrowserOperatorJobs,
  waitForBrowserOperatorJob,
  type BrowserOperatorDriveDecision,
  answerBrowserOperatorQuestion,
  askBrowserOperatorQuestion,
  applyBrowserOperatorConfirm,
  bindBrowserOperatorSession,
  cancelBrowserOperatorJob,
  compareBrowserOperatorRecheck,
  diffBrowserOperatorRecheckReports,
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
  resolveBrowserOperatorMaxSteps,
  validateBrowserOperatorBrief,
} from './browser-operator-delegation.js';
import {
  overrideBrowserSiteCredentialKeyForTests,
  registerBrowserSiteCredential,
} from './browser-site-credentials.js';
import { OBSERVE_ONLY_OPS } from './browser-control-sessions.js';
import { createCipheriv, randomBytes } from 'node:crypto';
import { approvalStoreRoots } from '@agent/core/governance/approval-store';
import {
  listSealedMaterialPublic,
  loadSealedMaterialPublic,
  overrideSealedMaterialAuditForTests,
  type SealedMaterialAuditEvent,
} from '@agent/core/secret/sealed-material';
import { redactActiveSecretsForHostLog } from '@agent/core/secret/secret-guard';
import {
  overrideSecretSideChannelRootForTests,
  takeSecretSideChannel,
  writeSecretSideChannel,
} from '@agent/core/secret/secret-side-channel';
import {
  listOpenOperatorGates,
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '@agent/core/surface/operator-gate-store';
import {
  BROWSER_BRIDGE_MAILBOX_ROOT,
  BROWSER_CONTROL_FILL_SECRET_MAX_AGE_MS,
  BROWSER_CONTROL_FILL_SECRET_ROOT,
  peekBrowserControlFillSecret,
  sweepBrowserControlFillSecrets,
  writeBrowserControlFillSecret,
} from './browser-bridge-mailbox.js';
import {
  BROWSER_CONTROL_SESSION_ROOT,
  hashControlStep,
  mintBrowserControlSession,
} from './browser-control-sessions.js';
import { enqueueSessionStep } from './browser-control-service.js';
import {
  BROWSER_OPERATOR_CONFIRM_DEFAULT_TTL_MS,
  BROWSER_OPERATOR_DELEGATION_ROOT,
  consumeBrowserOperatorStepConfirm,
  explainBrowserOperatorStepConfirmGap,
  sweepBrowserOperatorSecretLeftovers,
  verifyBrowserOperatorResumeSnapshot,
  withdrawBrowserOperatorConfirm,
  verifyBrowserOperatorConfirmSnapshot,
  runBrowserOperatorLogin,
  type BrowserOperatorDriveAdapters,
  type BrowserOperatorLoginAdapters,
} from './browser-operator-delegation.js';
import {
  BROWSER_SITE_CREDENTIAL_ROOT,
  allowBrowserSiteCredentialForJob,
  checkBrowserSiteCredentialJobUse,
  overrideBrowserSiteCredentialAuditForTests,
  type BrowserSiteCredentialAuditEvent,
  listBrowserSiteCredentials,
  loadBrowserSiteCredentialPublic,
  revokeBrowserSiteCredential,
  withBrowserSiteCredentialMaterial,
  withBrowserSiteCredentialMaterialAsync,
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

const OPERATOR_GATE_ROOT = 'active/shared/tmp/vitest-browser-operator-gates';

beforeEach(() => {
  overrideOperatorGateRootForTests(OPERATOR_GATE_ROOT);
  resetOperatorGateStoreForTests();
});

afterEach(() => {
  resetOperatorGateStoreForTests();
  overrideOperatorGateRootForTests(null);
  const gateRoot = pathResolver.rootResolve(OPERATOR_GATE_ROOT);
  if (safeExistsSync(gateRoot)) safeRmSync(gateRoot, { recursive: true, force: true });
});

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
      kind: 'captcha',
      reason: 'CAPTCHA on login page',
      resume_check: 'captcha cleared',
    });
    expect(handed.status).toBe('awaiting_human_actuation');
    expect(handed.human_actuation?.resume_command).toContain('--verify');
    expect(listOpenOperatorGates().some((g) => g.id.includes(job.job_id))).toBe(true);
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
    expect(listOpenOperatorGates().some((g) => g.id.includes(job.job_id))).toBe(false);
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

// ---------------------------------------------------------------------------
// Muse post-1A phases. Same file as above on purpose: both suites own the
// shared delegations/ + sessions/ runtime dirs and must run serially.
// ---------------------------------------------------------------------------

function boundJob(brief: Record<string, unknown> = BRIEF) {
  const job = submitBrowserOperatorJob({ brief, requested_by: { actor_id: 'tester' } });
  bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
  return job;
}

function snapshotResult(snapshot: Record<string, unknown>) {
  return { status: 'completed', response: { result: { snapshot } } };
}

const ATTENDED = { interactive: true } as const;

describe('browser-operator Muse phases (P0/P4/P5)', () => {
  beforeEach(() => {
    for (const dir of [DELEGATIONS, SESSIONS]) safeRmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    for (const dir of [DELEGATIONS, SESSIONS]) safeRmSync(dir, { recursive: true, force: true });
  });

  describe('BR-P4-03 CAPTCHA heuristics', () => {
    it('flags challenge phrases, widgets and Cloudflare interstitials', () => {
      expect(
        detectCaptchaChallenge({
          title: 'Login',
          elements: [{ role: 'checkbox', name: "I'm not a robot" }],
        })
      ).toMatchObject({ active: true, signal: 'challenge_phrase' });
      expect(
        detectCaptchaChallenge({ title: '認証', text: '私はロボットではありません にチェック' })
          .active
      ).toBe(true);
      expect(
        detectCaptchaChallenge({ elements: [{ role: 'iframe', name: 'reCAPTCHA challenge' }] })
      ).toMatchObject({ active: true, signal: 'widget' });
      expect(
        detectCaptchaChallenge({
          elements: [{ role: 'textbox', name: 'captcha_code', type: 'text' }],
        }).active
      ).toBe(true);
      expect(
        detectCaptchaChallenge({
          title: 'Just a moment...',
          text: 'Checking your browser before accessing. Cloudflare',
        })
      ).toMatchObject({ active: true, signal: 'cloudflare_interstitial' });
      expect(detectCaptchaChallenge({ text: '画像認証の文字を入力してください' }).detail).toMatch(
        /^captcha_challenge/
      );
    });

    it('ignores boilerplate, links and a plain page', () => {
      expect(
        detectCaptchaChallenge({
          title: 'Contact',
          text: 'This site is protected by reCAPTCHA and the Google Privacy Policy apply.',
          elements: [
            { role: 'link', name: 'reCAPTCHA Privacy' },
            { role: 'link', name: 'Terms of Service' },
          ],
        }).active
      ).toBe(false);
      expect(detectCaptchaChallenge({ title: 'Example Domain', text: 'Hello' }).active).toBe(false);
      expect(detectCaptchaChallenge(undefined).active).toBe(false);
      // A bare "Just a moment" title without Cloudflare text is not enough.
      expect(detectCaptchaChallenge({ title: 'Just a moment', text: 'loading' }).active).toBe(
        false
      );
    });

    it('drive pauses on a captcha snapshot with kind=captcha instead of stopping done', async () => {
      const job = boundJob();
      const drive = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: {
          decideNext: createObserveDrivePolicy({ max_steps: 4 }),
          enqueueStep: async ({ step }) => ({
            status: 'queued',
            request_id: `BBR-${step.step_id}`,
          }),
          awaitStep: async () =>
            snapshotResult({
              title: 'Verify',
              url: 'https://example.com/verify',
              text: 'Captcha or login wall',
              elements: [{ role: 'checkbox', name: "I'm not a robot" }],
            }),
        },
      });
      expect(drive.status).toBe('awaiting_human_actuation');
      expect(drive.paused?.pause_kind).toBe('captcha');
      expect(drive.paused?.agent_resume).toContain('--observation "captcha solved"');
      const loaded = loadBrowserOperatorJob(job.job_id)!;
      expect(loaded.human_actuation?.kind).toBe('captcha');
      expect(projectBrowserOperatorStatus(loaded).human_actuation?.kind).toBe('captcha');

      expect(() =>
        resumeBrowserOperatorHumanActuation({ job_id: job.job_id, observation: 'not yet' })
      ).toThrow(/resume_check/);
      const resumed = resumeBrowserOperatorHumanActuation({
        job_id: job.job_id,
        observation: 'solved',
      });
      expect(resumed.status).toBe('running');
    });

    it('captcha_challenge from a custom policy pause also becomes kind=captcha', async () => {
      const job = boundJob();
      const drive = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: {
          decideNext: () => ({
            kind: 'pause',
            mode: 'awaiting_human_actuation',
            detail: 'captcha_challenge (widget): solve it',
          }),
          enqueueStep: async () => ({ status: 'queued', request_id: 'BBR-x' }),
          awaitStep: async () => ({ status: 'completed' }),
        },
      });
      expect(drive.job.human_actuation?.kind).toBe('captcha');
      expect(drive.job.human_actuation?.resume_check).toBe('captcha solved');
    });
  });

  describe('BR-P4-04 handoff notify copy', () => {
    it('builds a copyable notice for every awaiting_human_actuation kind', () => {
      const job = boundJob();
      const kinds = [
        ['captcha', 'CAPTCHA の解決待ち'],
        ['mfa', 'パスキー／MFA の完了待ち'],
        ['host_permission', 'サイト接続の許可待ち'],
        ['approval', '高リスク操作の承認待ち'],
        ['other', '人の操作待ち'],
      ] as const;
      for (const [kind, title] of kinds) {
        const paused = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          kind,
          reason: `gate ${kind}`,
          resume_check: `${kind} cleared`,
        });
        const notice = buildBrowserOperatorHandoffNotify(paused);
        expect(notice?.title).toBe(title);
        expect(notice?.body).toBe(`gate ${kind}`);
        expect(notice?.resume_command).toMatch(
          /^pnpm kyberion browser delegate handoff resume BOD-/
        );
      }
    });

    it('returns null when the job is not (or no longer) awaiting a human', () => {
      const job = boundJob();
      expect(buildBrowserOperatorHandoffNotify(job)).toBeNull();
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'x',
        resume_check: 'cleared',
      });
      const resumed = resumeBrowserOperatorHumanActuation({
        job_id: job.job_id,
        observation: 'cleared',
      });
      expect(buildBrowserOperatorHandoffNotify(resumed)).toBeNull();
    });
  });

  describe('BR-P4-05 approval pause path', () => {
    it('pauses on approval_required, hands off the approval id, resumes only on evidence', async () => {
      const job = boundJob();
      const decide = (): BrowserOperatorDriveDecision => ({
        kind: 'step',
        step: { step_id: 'click-1', op: 'click_ref', ref: '@buy' },
      });
      const drive = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: {
          decideNext: decide,
          enqueueStep: async () => ({
            status: 'approval_required',
            approval_request_id: 'APR-abc123',
          }),
          awaitStep: async () => ({ status: 'completed' }),
        },
      });
      expect(drive.status).toBe('awaiting_human_actuation');
      expect(drive.steps_run).toBe(0);
      expect(drive.paused?.pause_kind).toBe('approval');
      expect(drive.paused?.agent_resume).toContain(job.job_id);
      expect(drive.paused?.agent_resume).toContain('APR-abc123');

      const loaded = loadBrowserOperatorJob(job.job_id)!;
      expect(loaded.human_actuation).toMatchObject({
        kind: 'approval',
        resume_check: 'approved APR-abc123 and resume control step',
      });
      expect(buildBrowserOperatorHandoffNotify(loaded)?.title).toBe('高リスク操作の承認待ち');

      expect(() =>
        resumeBrowserOperatorHumanActuation({ job_id: job.job_id, observation: 'ok' })
      ).toThrow(/resume_check/);
      const resumed = resumeBrowserOperatorHumanActuation({
        job_id: job.job_id,
        observation: 'approved APR-abc123 and resume control step',
      });
      expect(resumed.status).toBe('running');
    });

    it('refuses to drive while the approval pause is open', async () => {
      const job = boundJob();
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        kind: 'approval',
        reason: 'needs approval',
        resume_check: 'approved APR-1',
      });
      const drive = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: {
          decideNext: () => {
            throw new Error('must not decide while paused');
          },
          enqueueStep: async () => ({ status: 'queued', request_id: 'BBR-x' }),
          awaitStep: async () => ({ status: 'completed' }),
        },
      });
      expect(drive.status).toBe('awaiting_human_actuation');
      expect(drive.steps_run).toBe(0);
    });
  });

  describe('BR-P4-07 pause expiry / stale', () => {
    const t0 = new Date('2026-12-01T00:00:00.000Z');
    const later = new Date('2026-12-01T01:00:00.000Z');

    it('projects expires_at and stale once the ttl passes', () => {
      const job = boundJob();
      const paused = requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        kind: 'captcha',
        reason: 'captcha',
        resume_check: 'captcha solved',
        ttl_ms: 10 * 60_000,
        now: t0,
      });
      expect(paused.human_actuation?.expires_at).toBe('2026-12-01T00:10:00.000Z');
      const fresh = projectBrowserOperatorStatus(paused, new Date('2026-12-01T00:05:00.000Z'));
      expect(fresh.human_actuation).toMatchObject({ stale: false });
      const stale = projectBrowserOperatorStatus(paused, later);
      expect(stale.human_actuation).toMatchObject({
        stale: true,
        expires_at: '2026-12-01T00:10:00.000Z',
      });
      expect(isBrowserOperatorHumanActuationStale(paused, later)).toBe(true);
    });

    it('a pause without ttl never goes stale', () => {
      const job = boundJob();
      const paused = requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'x',
        resume_check: 'cleared',
        now: t0,
      });
      expect(isBrowserOperatorHumanActuationStale(paused, later)).toBe(false);
    });

    it('refuses to resume an expired pause; a fresh handoff request recovers', () => {
      const job = boundJob();
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'x',
        resume_check: 'cleared',
        ttl_ms: 60_000,
        now: t0,
      });
      expect(() =>
        resumeBrowserOperatorHumanActuation({
          job_id: job.job_id,
          observation: 'cleared',
          now: later,
        })
      ).toThrow(/HANDOFF_EXPIRED/);
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'x again',
        resume_check: 'cleared',
        ttl_ms: 60_000,
        now: later,
      });
      const resumed = resumeBrowserOperatorHumanActuation({
        job_id: job.job_id,
        observation: 'cleared',
        now: new Date(later.getTime() + 1000),
      });
      expect(resumed.status).toBe('running');
    });

    it('drive applies human_actuation_ttl_ms to the pause it opens and flags stale re-drives', async () => {
      const job = boundJob();
      const drive = await runBrowserOperatorDrive({
        job_id: job.job_id,
        human_actuation_ttl_ms: 5 * 60_000,
        now: t0,
        adapters: {
          decideNext: () => ({
            kind: 'pause',
            mode: 'awaiting_human_actuation',
            detail: 'captcha_challenge (widget): solve it',
          }),
          enqueueStep: async () => ({ status: 'queued', request_id: 'BBR-x' }),
          awaitStep: async () => ({ status: 'completed' }),
        },
      });
      expect(drive.job.human_actuation?.expires_at).toBe('2026-12-01T00:05:00.000Z');
      const again = await runBrowserOperatorDrive({
        job_id: job.job_id,
        now: later,
        adapters: {
          decideNext: () => {
            throw new Error('unreachable');
          },
          enqueueStep: async () => ({ status: 'queued', request_id: 'BBR-x' }),
          awaitStep: async () => ({ status: 'completed' }),
        },
      });
      expect(again.paused?.detail).toMatch(/pause expired at 2026-12-01T00:05:00.000Z/);
    });
  });

  describe('BR-P4-09 wait', () => {
    function fakeClock() {
      let now = 0;
      return {
        now: () => new Date(now),
        sleep: async (ms: number) => {
          now += ms;
        },
        tick: () => now,
      };
    }

    it('--until paused returns as soon as a gate opens', async () => {
      const job = boundJob();
      const clock = fakeClock();
      let sleeps = 0;
      const result = await waitForBrowserOperatorJob({
        job_id: job.job_id,
        until: 'paused',
        timeout_ms: 10_000,
        poll_ms: 1000,
        now: clock.now,
        sleep: async (ms) => {
          sleeps += 1;
          if (sleeps === 2) {
            requestBrowserOperatorHumanActuation({
              job_id: job.job_id,
              reason: 'gate',
              resume_check: 'cleared',
            });
          }
          await clock.sleep(ms);
        },
      });
      expect(result).toMatchObject({ reached: true, timed_out: false, reason: 'paused' });
      expect(result.job.status).toBe('awaiting_human_actuation');
    });

    it('--until done waits through pauses and resolves on a terminal status', async () => {
      const job = boundJob();
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'gate',
        resume_check: 'cleared',
      });
      const clock = fakeClock();
      let sleeps = 0;
      const result = await waitForBrowserOperatorJob({
        job_id: job.job_id,
        until: 'done',
        timeout_ms: 10_000,
        poll_ms: 1000,
        now: clock.now,
        sleep: async (ms) => {
          sleeps += 1;
          if (sleeps === 1) {
            resumeBrowserOperatorHumanActuation({ job_id: job.job_id, observation: 'cleared' });
          }
          if (sleeps === 3) {
            reportBrowserOperatorJob({
              job_id: job.job_id,
              status: 'done',
              summary: 'ok',
              fields: { title: 'x' },
            });
          }
          await clock.sleep(ms);
        },
      });
      expect(result).toMatchObject({ reached: true, reason: 'terminal' });
      expect(result.job.status).toBe('done');
      expect(sleeps).toBe(3);
    });

    it('times out without reaching the target and treats a terminal job as paused-satisfied', async () => {
      const job = boundJob();
      const clock = fakeClock();
      const timedOut = await waitForBrowserOperatorJob({
        job_id: job.job_id,
        until: 'done',
        timeout_ms: 3000,
        poll_ms: 1000,
        now: clock.now,
        sleep: clock.sleep,
      });
      expect(timedOut).toMatchObject({ reached: false, timed_out: true, reason: 'timeout' });
      expect(clock.tick()).toBe(3000);

      reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'blocked',
        summary: 'x',
        blocked_reason: 'nope',
      });
      const terminal = await waitForBrowserOperatorJob({
        job_id: job.job_id,
        until: 'paused',
        timeout_ms: 0,
      });
      expect(terminal).toMatchObject({ reached: true, reason: 'terminal' });
    });

    it('rejects an unknown job and a bad --until', async () => {
      await expect(
        waitForBrowserOperatorJob({
          job_id: 'BOD-00000000-0000-4000-8000-000000000000',
          until: 'done',
          timeout_ms: 0,
        })
      ).rejects.toThrow(/NOT_FOUND/);
      await expect(
        waitForBrowserOperatorJob({
          job_id: 'BOD-00000000-0000-4000-8000-000000000000',
          until: 'later' as never,
        })
      ).rejects.toThrow(/paused\|done/);
    });
  });

  describe('BR-P0-03 example brief', () => {
    it('the shipped example brief validates', () => {
      const raw = safeReadFile(
        pathResolver.rootResolve(
          'knowledge/product/orchestration/browser-operator-brief.example.json'
        ),
        { encoding: 'utf8' }
      ) as string;
      const brief = validateBrowserOperatorBrief(JSON.parse(raw));
      expect(brief.risk_ceiling).toBe('observe');
      expect(brief.allowed_origins).toEqual(['https://example.com']);
    });

    it('rejects a brief missing stop_conditions with an actionable error', () => {
      expect(() => validateBrowserOperatorBrief({ ...BRIEF, stop_conditions: [] })).toThrow(
        /stop_conditions/
      );
    });
  });

  describe('BR-P0-04 brief budget (max_steps / timeout_sec)', () => {
    const neverStops = (stepIds: string[]): BrowserOperatorDriveAdapters => ({
      decideNext: async ({ step_count }) => ({
        kind: 'step',
        step: { step_id: `budget-${step_count}`, op: 'snapshot' },
      }),
      enqueueStep: async ({ step }) => {
        stepIds.push(step.step_id);
        return { status: 'queued', request_id: `BBR-${stepIds.length}` };
      },
      awaitStep: async ({ request_id }) => ({
        status: 'completed',
        request_id,
        response: { result: { snapshot: { title: 't' } } },
      }),
    });

    it('validates and normalizes the budget fields', () => {
      expect(
        validateBrowserOperatorBrief({ ...BRIEF, max_steps: 3, timeout_sec: 30.5 })
      ).toMatchObject({ max_steps: 3, timeout_sec: 30.5 });
      for (const bad of [0, -1, 1.5, '3', 101, Number.NaN]) {
        expect(() => validateBrowserOperatorBrief({ ...BRIEF, max_steps: bad })).toThrow(
          /brief\.max_steps/
        );
      }
      for (const bad of [0, -5, '10', 3601]) {
        expect(() => validateBrowserOperatorBrief({ ...BRIEF, timeout_sec: bad })).toThrow(
          /brief\.timeout_sec/
        );
      }
    });

    it('caps the caller step budget by the brief (lower only, never raise)', () => {
      expect(resolveBrowserOperatorMaxSteps({ max_steps: 3 }, 10)).toBe(3);
      expect(resolveBrowserOperatorMaxSteps({ max_steps: 3 }, 2)).toBe(2);
      expect(resolveBrowserOperatorMaxSteps({ max_steps: 3 })).toBe(3);
      expect(resolveBrowserOperatorMaxSteps({}, 10)).toBe(10);
      expect(resolveBrowserOperatorMaxSteps({})).toBe(8);
    });

    it('run stops at the brief max_steps even when the caller asks for more', async () => {
      const job = boundJob({ ...BRIEF, max_steps: 2 });
      const steps: string[] = [];
      const report = await runBrowserOperatorDrive({
        job_id: job.job_id,
        max_steps: 50,
        adapters: neverStops(steps),
      });
      expect(steps).toEqual(['budget-0', 'budget-1']);
      expect(report.status).toBe('blocked');
      expect(report.job.final_report?.blocked_reason).toBe('max_steps');
    });

    it('run blocks with `timeout` once the brief timeout_sec elapses (fake clock)', async () => {
      const job = boundJob({ ...BRIEF, timeout_sec: 10 });
      let nowMs = 1_000_000;
      const steps: string[] = [];
      const adapters = neverStops(steps);
      const report = await runBrowserOperatorDrive({
        job_id: job.job_id,
        clock: () => nowMs,
        adapters: {
          ...adapters,
          // Each awaited step costs 4s on the fake clock: 3rd decision is past 10s.
          awaitStep: async (args) => {
            nowMs += 4_000;
            return adapters.awaitStep(args);
          },
        },
      });
      expect(steps).toHaveLength(3);
      expect(report.status).toBe('blocked');
      expect(report.job.final_report?.blocked_reason).toBe('timeout');
      expect(report.summary).toBe('timeout_sec=10');
    });
  });

  describe('BR-P5-01..03 observe-only recheck', () => {
    function doneJob(brief: Record<string, unknown> = BRIEF) {
      const job = boundJob(brief);
      return reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'done',
        summary: 'first pass',
        fields: { title: 'Example Domain' },
      });
    }

    it('opens a linked observe-only job from a done source', () => {
      const source = doneJob();
      const recheck = submitBrowserOperatorRecheck({
        source_job_id: source.job_id,
        requested_by: { actor_id: 'scheduler' },
      });
      expect(recheck.job_id).not.toBe(source.job_id);
      expect(recheck.recheck_of).toBe(source.job_id);
      expect(recheck.status).toBe('queued');
      expect(recheck.brief.risk_ceiling).toBe('observe');
      expect(loadBrowserOperatorJob(recheck.job_id)?.recheck_of).toBe(source.job_id);
    });

    it('hard-refuses sources that are not done, not observe, or touched login/credential/confirm', () => {
      const open = boundJob();
      expect(() => assertBrowserOperatorRecheckSource(open)).toThrow(
        /RECHECK_REFUSED.*only a done/
      );

      const low = doneJob({ ...BRIEF, risk_ceiling: 'low' });
      expect(() => assertBrowserOperatorRecheckSource(low)).toThrow(/risk_ceiling "observe"/);

      const noCeiling = doneJob({ ...BRIEF, risk_ceiling: undefined });
      expect(() => assertBrowserOperatorRecheckSource(noCeiling)).toThrow(/RECHECK_REFUSED/);

      const withCredential = { ...doneJob(), credential_uses: [{ handle_id: 'BCRD-x' }] } as never;
      expect(() => assertBrowserOperatorRecheckSource(withCredential)).toThrow(/credentials/);

      const withConfirm = {
        ...doneJob(),
        pending_confirm: { content_hash: 'h' },
      } as never;
      expect(() => assertBrowserOperatorRecheckSource(withConfirm)).toThrow(/confirm gate/);

      const loginJob = boundJob();
      spawnBrowserOperatorRole({ job_id: loginJob.job_id, role: 'login' });
      releaseBrowserOperatorRole({ job_id: loginJob.job_id });
      const finished = reportBrowserOperatorJob({
        job_id: loginJob.job_id,
        status: 'done',
        summary: 'x',
        fields: { title: 't' },
      });
      expect(() => assertBrowserOperatorRecheckSource(finished)).toThrow(/login\/checkout role/);

      for (const goal of [
        'Log in and report the dashboard',
        'ログインしてマイページを確認',
        'Complete checkout',
        'Use stored credential',
      ]) {
        const source = doneJob({ ...BRIEF, goal });
        expect(() =>
          submitBrowserOperatorRecheck({
            source_job_id: source.job_id,
            requested_by: { actor_id: 'scheduler' },
          })
        ).toThrow(/RECHECK_REFUSED/);
      }
    });

    it('refuses a missing source job', () => {
      expect(() =>
        submitBrowserOperatorRecheck({
          source_job_id: 'BOD-00000000-0000-4000-8000-000000000000',
          requested_by: { actor_id: 'scheduler' },
        })
      ).toThrow(/NOT_FOUND/);
    });

    it('step guard allows only read-only ops and is a subset of session observe ops', () => {
      for (const op of BROWSER_OPERATOR_RECHECK_ALLOWED_OPS) {
        expect(OBSERVE_ONLY_OPS.has(op)).toBe(true);
        expect(() => assertBrowserOperatorRecheckStep({ op } as never)).not.toThrow();
      }
      for (const op of [
        'click_ref',
        'fill_ref',
        'navigate',
        'submit_form',
        'credential_submit',
        'purchase',
        'upload_file',
      ]) {
        expect(() => assertBrowserOperatorRecheckStep({ op } as never)).toThrow(
          /RECHECK_REFUSED.*observe-only/
        );
      }
    });
  });

  describe('BR-P5-06 recheck suspension on human actuation', () => {
    const T0 = new Date('2026-12-01T00:00:00.000Z');

    function pausedRecheck() {
      const job = boundJob();
      const source = reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'done',
        summary: 'first pass',
        fields: { title: 'Example Domain' },
      });
      const recheck = submitBrowserOperatorRecheck({
        source_job_id: source.job_id,
        requested_by: { actor_id: 'scheduler' },
        trigger: 'automatic',
        automatic_authority: ATTENDED,
        now: T0,
      });
      bindBrowserOperatorSession({ job_id: recheck.job_id, session_id: writeActiveSession() });
      requestBrowserOperatorHumanActuation({
        job_id: recheck.job_id,
        reason: 'CAPTCHA on page',
        resume_check: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
        kind: 'captcha',
        now: new Date(T0.getTime() + 1_000),
      });
      return { source, recheck };
    }

    it('records the suspension on the source and skips automatic rechecks until resume', () => {
      const { source, recheck } = pausedRecheck();
      const stored = loadBrowserOperatorJob(source.job_id)!;
      expect(stored.recheck_suspension).toEqual({
        by_job_id: recheck.job_id,
        kind: 'captcha',
        suspended_at: '2026-12-01T00:00:01.000Z',
      });
      expect(getActiveBrowserOperatorRecheckSuspension(source.job_id)?.by_job_id).toBe(
        recheck.job_id
      );

      expect(() =>
        submitBrowserOperatorRecheck({
          source_job_id: source.job_id,
          requested_by: { actor_id: 'scheduler' },
          trigger: 'automatic',
          automatic_authority: ATTENDED,
        })
      ).toThrow(/RECHECK_SUSPENDED.*awaiting human actuation \(captcha\)/);

      // A manual (operator-run) recheck is not blocked by the suspension.
      expect(
        submitBrowserOperatorRecheck({
          source_job_id: source.job_id,
          requested_by: { actor_id: 'operator' },
        }).recheck_of
      ).toBe(source.job_id);

      resumeBrowserOperatorHumanActuation({
        job_id: recheck.job_id,
        observation: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
        now: new Date(T0.getTime() + 2_000),
      });
      expect(getActiveBrowserOperatorRecheckSuspension(source.job_id)).toBeUndefined();
      expect(loadBrowserOperatorJob(source.job_id)!.recheck_suspension?.resumed_at).toBe(
        '2026-12-01T00:00:02.000Z'
      );
      expect(
        submitBrowserOperatorRecheck({
          source_job_id: source.job_id,
          requested_by: { actor_id: 'scheduler' },
          trigger: 'automatic',
          automatic_authority: ATTENDED,
        }).recheck_of
      ).toBe(source.job_id);
    });

    it('does not block the source forever when the paused recheck is cancelled', () => {
      const { source, recheck } = pausedRecheck();
      expect(getActiveBrowserOperatorRecheckSuspension(source.job_id)).toBeDefined();
      cancelBrowserOperatorJob({ job_id: recheck.job_id });
      expect(getActiveBrowserOperatorRecheckSuspension(source.job_id)).toBeUndefined();
    });

    it('a pause on a non-recheck job records no suspension', () => {
      const job = boundJob();
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'CAPTCHA',
        resume_check: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
        kind: 'captcha',
      });
      expect(loadBrowserOperatorJob(job.job_id)!.recheck_suspension).toBeUndefined();
    });
  });

  describe('BR-P5-05 unattended recheck needs a browser.control.observe grant', () => {
    function doneSource() {
      return reportBrowserOperatorJob({
        job_id: boundJob().job_id,
        status: 'done',
        summary: 'first pass',
        fields: { title: 'Example Domain' },
      });
    }
    const automatic = (
      source: string,
      authority?: Parameters<typeof submitBrowserOperatorRecheck>[0]['automatic_authority']
    ) =>
      submitBrowserOperatorRecheck({
        source_job_id: source,
        requested_by: { actor_id: 'scheduler' },
        trigger: 'automatic',
        ...(authority ? { automatic_authority: authority } : {}),
      });

    it('refuses an automatic recheck that declares no authority', () => {
      expect(() => automatic(doneSource().job_id)).toThrow(/RECHECK_AUTHORITY/);
    });

    it('lets an attended operator (TTY) run --automatic without a grant', () => {
      const resolve_grant = vi.fn();
      const job = automatic(doneSource().job_id, { interactive: true, resolve_grant });
      expect(resolve_grant).not.toHaveBeenCalled();
      expect(loadBrowserOperatorJob(job.job_id)!.recheck_authority).toEqual({
        source: 'attended_operator',
      });
    });

    it('refuses an unattended recheck without a live grant and names the remedy', () => {
      const source = doneSource();
      const resolve_grant = vi.fn(() => ({
        allowed: false,
        reason: 'no browser.control.observe standing grant covers this tenant',
        remedy: 'pnpm kyberion grants grant --capability browser.control.observe --tenant acme',
      }));
      expect(() =>
        automatic(source.job_id, { interactive: false, tenant_slug: 'acme', resolve_grant })
      ).toThrow(/RECHECK_GRANT_REQUIRED.*browser\.control\.observe.*grants grant --capability/);
      expect(resolve_grant).toHaveBeenCalledWith('browser.control.observe', {
        tenant_slug: 'acme',
      });
      // nothing was opened
      expect(
        listBrowserOperatorJobs().filter((job) => job.recheck_of === source.job_id)
      ).toHaveLength(0);
    });

    it('admits an unattended recheck under a grant and records the grant id', () => {
      const source = doneSource();
      const job = automatic(source.job_id, {
        interactive: false,
        tenant_slug: 'acme',
        resolve_grant: () => ({
          allowed: true,
          source: 'standing',
          grant_id: 'GRT-20261201-aaaaaaaaaaaa',
        }),
      });
      expect(job.recheck_of).toBe(source.job_id);
      expect(loadBrowserOperatorJob(job.job_id)!.recheck_authority).toEqual({
        source: 'standing_grant',
        grant_id: 'GRT-20261201-aaaaaaaaaaaa',
      });
    });

    it('with the real resolver, no grant for the tenant is a refusal; manual rechecks never need one', () => {
      const source = doneSource();
      expect(() =>
        automatic(source.job_id, { interactive: false, tenant_slug: 'no-such-tenant-xyz' })
      ).toThrow(/RECHECK_GRANT_REQUIRED/);
      expect(() => automatic(source.job_id, { interactive: false })).toThrow(
        /RECHECK_GRANT_REQUIRED.*no tenant/
      );
      expect(
        submitBrowserOperatorRecheck({
          source_job_id: source.job_id,
          requested_by: { actor_id: 'operator' },
        }).recheck_of
      ).toBe(source.job_id);
    });
  });

  describe('BR-P5-07 automatic recheck backoff from job.health', () => {
    const T0 = new Date('2026-12-01T00:00:00.000Z');
    const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

    /** A recheck of `sourceId` that paused for a human at `pausedAt`, then resumed (health stays). */
    function pausedThenResumed(sourceId: string, pausedAt: Date) {
      const recheck = submitBrowserOperatorRecheck({
        source_job_id: sourceId,
        requested_by: { actor_id: 'operator' },
        now: pausedAt,
      });
      bindBrowserOperatorSession({ job_id: recheck.job_id, session_id: writeActiveSession() });
      requestBrowserOperatorHumanActuation({
        job_id: recheck.job_id,
        reason: 'CAPTCHA on page',
        resume_check: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
        kind: 'captcha',
        now: pausedAt,
      });
      resumeBrowserOperatorHumanActuation({
        job_id: recheck.job_id,
        observation: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
        now: new Date(pausedAt.getTime() + 1_000),
      });
    }

    function source() {
      return reportBrowserOperatorJob({
        job_id: boundJob().job_id,
        status: 'done',
        summary: 'first pass',
        fields: { title: 'Example Domain' },
        now: new Date('2026-11-30T00:00:00.000Z'),
      });
    }
    const automatic = (id: string, now: Date) =>
      submitBrowserOperatorRecheck({
        source_job_id: id,
        requested_by: { actor_id: 'scheduler' },
        trigger: 'automatic',
        automatic_authority: ATTENDED,
        now,
      });

    it('does not back off while the streak is shorter than N (the source done event breaks it)', () => {
      const { job_id } = source();
      pausedThenResumed(job_id, at(0));
      pausedThenResumed(job_id, at(10));
      expect(getBrowserOperatorRecheckBackoff(job_id, { now: at(20) })).toMatchObject({
        backoff: false,
        considered: 3, // done + 2 pauses
      });
      expect(() => automatic(job_id, at(20))).not.toThrow();
    });

    it('skips an automatic recheck while the last N health events are all pauses', () => {
      const { job_id } = source();
      for (const minute of [0, 10, 20]) pausedThenResumed(job_id, at(minute));
      const decision = getBrowserOperatorRecheckBackoff(job_id, { now: at(30) });
      expect(decision).toEqual({
        backoff: true,
        considered: 3,
        until: new Date(at(20).getTime() + 6 * 60 * 60_000).toISOString(),
      });
      expect(() => automatic(job_id, at(30))).toThrow(
        /RECHECK_BACKOFF.*backing off until 2026-12-01T06:20:00.000Z.*last 3 runs/
      );
      // a manual recheck is never blocked by the backoff
      expect(
        submitBrowserOperatorRecheck({
          source_job_id: job_id,
          requested_by: { actor_id: 'operator' },
          now: at(30),
        }).recheck_of
      ).toBe(job_id);
    });

    it('stops backing off once the window has passed or the streak is broken', () => {
      const { job_id } = source();
      for (const minute of [0, 10, 20]) pausedThenResumed(job_id, at(minute));
      expect(getBrowserOperatorRecheckBackoff(job_id, { now: at(20 + 6 * 60) }).backoff).toBe(
        false
      );
      expect(
        getBrowserOperatorRecheckBackoff(job_id, { now: at(30), window_ms: 5 * 60_000 }).backoff
      ).toBe(false);
      expect(getBrowserOperatorRecheckBackoff(job_id, { now: at(30), last_n: 4 }).backoff).toBe(
        false
      );
    });
  });

  describe('APPR-05 needs-you gate projection', () => {
    it('projects question, human actuation and confirm gates; nothing for running/done jobs', async () => {
      const running = boundJob();
      expect(projectBrowserOperatorGate(running)).toBeNull();

      const asked = askBrowserOperatorQuestion({ job_id: running.job_id, text: 'Which region?' });
      expect(projectBrowserOperatorGate(asked)).toMatchObject({
        job_id: running.job_id,
        status: 'question',
        detail: 'Which region?',
        title: BRIEF.goal,
      });
      answerBrowserOperatorQuestion({
        job_id: running.job_id,
        question_id: asked.questions[0]!.question_id,
        answer: 'EU',
      });

      const paused = requestBrowserOperatorHumanActuation({
        job_id: running.job_id,
        kind: 'captcha',
        reason: 'captcha_challenge (widget)',
        resume_check: 'captcha solved',
        ttl_ms: 60_000,
        now: new Date('2026-12-01T00:00:00.000Z'),
      });
      const pausedGate = projectBrowserOperatorGate(paused, new Date('2026-12-01T01:00:00.000Z'));
      expect(pausedGate).toMatchObject({
        status: 'awaiting_human_actuation',
        kind: 'captcha',
        stale: true,
      });
      expect(pausedGate?.resume_command).toMatch(/^pnpm kyberion browser delegate handoff resume /);
      expect(JSON.stringify(pausedGate)).not.toMatch(/session_id|credential/);

      resumeBrowserOperatorHumanActuation({
        job_id: running.job_id,
        observation: 'solved',
        now: new Date('2026-12-01T00:00:30.000Z'),
      });
      spawnBrowserOperatorRole({ job_id: running.job_id, role: 'checkout' });
      const proposed = proposeBrowserOperatorConfirm({
        job_id: running.job_id,
        content: { total: 10 },
        summary: 'Confirm 10 JPY donation',
        createApproval: () => ({ approval_request_id: 'APR-confirm-1' }),
      });
      expect(projectBrowserOperatorGate(proposed.job)).toMatchObject({
        status: 'awaiting_confirm',
        approval_request_id: 'APR-confirm-1',
        detail: 'Confirm 10 JPY donation',
      });
      expect(listBrowserOperatorGates().map((gate) => gate.job_id)).toEqual([running.job_id]);
    });

    it('does not list a resumed pause and carries the mission id', () => {
      const job = submitBrowserOperatorJob({
        brief: BRIEF,
        requested_by: { actor_id: 'planner', mission_id: 'MSN-TEST' },
      });
      bindBrowserOperatorSession({ job_id: job.job_id, session_id: writeActiveSession() });
      requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: 'x',
        resume_check: 'cleared',
      });
      expect(listBrowserOperatorGates()[0]?.mission_id).toBe('MSN-TEST');
      resumeBrowserOperatorHumanActuation({ job_id: job.job_id, observation: 'cleared' });
      expect(listBrowserOperatorGates()).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// job confirm gate (BR-P2)
// Kept in this file: these suites share the browser-control runtime roots with
// the suites above, so one file keeps them sequential.
// ---------------------------------------------------------------------------
describe('job confirm gate (BR-P2)', () => {
  const ROOTS = [
    pathResolver.rootResolve(BROWSER_OPERATOR_DELEGATION_ROOT),
    pathResolver.rootResolve(BROWSER_CONTROL_SESSION_ROOT),
    pathResolver.rootResolve(BROWSER_BRIDGE_MAILBOX_ROOT),
  ];
  const ORIGIN = 'https://shop.example.com';
  const STEP = { step_id: 'buy-1', op: 'purchase', ref: '@button_buy' };
  const ACTOR = { actor_id: 'agent:test' };

  function clean(): void {
    for (const root of ROOTS) safeRmSync(root, { recursive: true, force: true });
    // The per-step approval path files a browser-control request; clear the channel.
    for (const root of Object.values(approvalStoreRoots())) {
      safeRmSync(pathResolver.rootResolve(`${root}/browser-control`), {
        recursive: true,
        force: true,
      });
    }
  }

  function checkoutJob() {
    const job = submitBrowserOperatorJob({
      brief: {
        version: 1,
        goal: 'Buy the item',
        constraints: [],
        stop_conditions: ['Confirm screen'],
        allowed_origins: [ORIGIN],
        report_fields: [],
      },
      requested_by: ACTOR,
    });
    const session = mintBrowserControlSession({
      origin: ORIGIN,
      risk_ceiling: 'low',
      requested_by: ACTOR,
      approval_request_id: 'APR-SESSION',
    });
    bindBrowserOperatorSession({ job_id: job.job_id, session_id: session.session_id });
    spawnBrowserOperatorRole({ job_id: job.job_id, role: 'checkout' });
    return { job_id: job.job_id, session_id: session.session_id };
  }

  function propose(
    jobId: string,
    options: { ttl_ms?: number; now?: Date; step?: typeof STEP } = {}
  ) {
    return proposeBrowserOperatorConfirm({
      job_id: jobId,
      content: { item: 'rice', amount: 1000 },
      step: options.step ?? STEP,
      ttl_ms: options.ttl_ms,
      now: options.now,
      createApproval: ({ content_hash }) => ({
        approval_request_id: `APR-${content_hash.slice(0, 8)}`,
      }),
    });
  }

  function approve(jobId: string, proposed: ReturnType<typeof propose>, now?: Date) {
    return applyBrowserOperatorConfirm({
      job_id: jobId,
      approval_request_id: proposed.approval_request_id,
      now,
      loadApproval: () =>
        ({
          id: proposed.approval_request_id,
          status: 'approved',
          accountability: { payloadHash: proposed.content_hash },
        }) as never,
    });
  }

  describe('browser-operator job confirm on gated steps (BR-P2-02/04/05)', () => {
    beforeEach(clean);
    afterEach(clean);

    it('binds the step hash into the confirmed content and stamps a default expiry', () => {
      const { job_id } = checkoutJob();
      const t0 = new Date('2026-12-01T00:00:00.000Z');
      const proposed = propose(job_id, { now: t0 });
      const pending = proposed.job.pending_confirm;
      expect(pending?.content.step_hash).toBe(hashControlStep(STEP));
      expect(pending?.content.step_op).toBe('purchase');
      expect(pending?.expires_at).toBe(
        new Date(t0.getTime() + BROWSER_OPERATOR_CONFIRM_DEFAULT_TTL_MS).toISOString()
      );
      expect(projectBrowserOperatorStatus(proposed.job, t0).pending_confirm).toMatchObject({
        applied: false,
        expired: false,
        consumed: false,
        withdrawn: false,
      });
      expect(() =>
        proposeBrowserOperatorConfirm({
          job_id,
          content: {},
          step: { step_id: 's', op: 'snapshot' },
          createApproval: () => ({ approval_request_id: 'APR-x' }),
        })
      ).toThrow(/not a gated/);
    });

    it('refuses to apply an expired confirm and a withdrawn one', () => {
      const { job_id } = checkoutJob();
      const t0 = new Date('2026-12-01T00:00:00.000Z');
      const expired = propose(job_id, { now: t0, ttl_ms: 1_000 });
      expect(() => approve(job_id, expired, new Date(t0.getTime() + 2_000))).toThrow(
        /BROWSER_OPERATOR_CONFIRM_EXPIRED/
      );

      const withdrawn = propose(job_id, { now: t0 });
      withdrawBrowserOperatorConfirm({ job_id, now: t0 });
      expect(() => approve(job_id, withdrawn, t0)).toThrow(/not awaiting confirm|WITHDRAWN/);
    });

    it('withdraw returns the job to running, keeps the record, and cannot repeat', () => {
      const { job_id } = checkoutJob();
      propose(job_id);
      const withdrawn = withdrawBrowserOperatorConfirm({ job_id });
      expect(withdrawn.status).toBe('running');
      expect(withdrawn.pending_confirm?.withdrawn_at).toBeTruthy();
      expect(projectBrowserOperatorStatus(withdrawn).pending_confirm?.withdrawn).toBe(true);
      expect(() => withdrawBrowserOperatorConfirm({ job_id })).toThrow(/already withdrawn/);
      expect(() =>
        withdrawBrowserOperatorConfirm({
          job_id: 'BOD-00000000-0000-4000-8000-000000000000',
        })
      ).toThrow(/not found/);
    });

    it('spends an applied confirm exactly once and only for the bound step', () => {
      const { job_id } = checkoutJob();
      approve(job_id, propose(job_id));
      const job = loadBrowserOperatorJob(job_id)!;
      expect(explainBrowserOperatorStepConfirmGap(job, { ...STEP, ref: '@other' })).toMatch(
        /different step/
      );
      expect(
        explainBrowserOperatorStepConfirmGap(job, { step_id: 's', op: 'click_ref' })
      ).toBeNull();
      expect(explainBrowserOperatorStepConfirmGap(job, STEP)).toBeNull();

      consumeBrowserOperatorStepConfirm({ job_id, step: STEP });
      expect(loadBrowserOperatorJob(job_id)!.pending_confirm?.consumed_at).toBeTruthy();
      expect(() => consumeBrowserOperatorStepConfirm({ job_id, step: STEP })).toThrow(
        /already used/
      );
      // A non-gated op neither needs nor spends a confirm.
      expect(() =>
        consumeBrowserOperatorStepConfirm({ job_id, step: { step_id: 's', op: 'click_ref' } })
      ).not.toThrow();
    });

    it('refuses a gated step from a role other than checkout', () => {
      const { job_id } = checkoutJob();
      approve(job_id, propose(job_id));
      releaseBrowserOperatorRole({ job_id });
      expect(explainBrowserOperatorStepConfirmGap(loadBrowserOperatorJob(job_id)!, STEP)).toMatch(
        /checkout role/
      );
    });

    describe('enqueueSessionStep with job_id', () => {
      it('denies a gated step without a covering confirm — never escalates to a per-step approval', () => {
        const { job_id, session_id } = checkoutJob();
        const result = enqueueSessionStep({ session_id, step: STEP, actor: ACTOR, job_id });
        expect(result.status).toBe('denied');
        if (result.status === 'denied') expect(result.reason).toMatch(/CONFIRM_REQUIRED/);

        propose(job_id); // proposed, not yet approved
        const pending = enqueueSessionStep({ session_id, step: STEP, actor: ACTOR, job_id });
        expect(pending.status).toBe('denied');
        if (pending.status === 'denied') expect(pending.reason).toMatch(/pending/);
      });

      it('queues the step once under an applied confirm, then denies a replay (single use)', () => {
        const { job_id, session_id } = checkoutJob();
        approve(job_id, propose(job_id));
        const first = enqueueSessionStep({ session_id, step: STEP, actor: ACTOR, job_id });
        expect(first.status).toBe('queued');
        expect(loadBrowserOperatorJob(job_id)!.pending_confirm?.consumed_at).toBeTruthy();

        const replay = enqueueSessionStep({ session_id, step: STEP, actor: ACTOR, job_id });
        expect(replay.status).toBe('denied');
        if (replay.status === 'denied') expect(replay.reason).toMatch(/already used/);
      });

      it('denies after expiry and after withdrawal', () => {
        const first = checkoutJob();
        const past = new Date(Date.now() - 120_000);
        approve(first.job_id, propose(first.job_id, { now: past, ttl_ms: 1_000 }), past);
        const expired = enqueueSessionStep({
          session_id: first.session_id,
          step: STEP,
          actor: ACTOR,
          job_id: first.job_id,
        });
        expect(expired.status).toBe('denied');
        if (expired.status === 'denied') expect(expired.reason).toMatch(/expired/);

        const second = checkoutJob();
        approve(second.job_id, propose(second.job_id));
        withdrawBrowserOperatorConfirm({ job_id: second.job_id });
        const withdrawn = enqueueSessionStep({
          session_id: second.session_id,
          step: STEP,
          actor: ACTOR,
          job_id: second.job_id,
        });
        expect(withdrawn.status).toBe('denied');
        if (withdrawn.status === 'denied') expect(withdrawn.reason).toMatch(/withdrawn/);
      });

      it('leaves steps without a job_id on the existing per-step approval path', () => {
        const { session_id } = checkoutJob();
        const result = enqueueSessionStep({ session_id, step: STEP, actor: ACTOR });
        expect(result.status).toBe('approval_required');
      });
    });
  });

  describe('confirm re-reads the page before applying (BR-P2-03)', () => {
    beforeEach(clean);
    afterEach(clean);

    it('verifyBrowserOperatorConfirmSnapshot is fail-closed and names fields, not values', () => {
      const content = { item: 'rice', amount: 1000 };
      const page = {
        title: 'Cart',
        elements: [
          { role: 'text', name: 'Rice 5kg' },
          { role: 'text', name: 'Total 1,000 yen' },
        ],
      };
      expect(verifyBrowserOperatorConfirmSnapshot(content, page)).toMatchObject({
        ok: true,
        checked: true,
      });
      const changed = verifyBrowserOperatorConfirmSnapshot(content, {
        title: 'Cart',
        elements: [
          { role: 'text', name: 'Rice 5kg' },
          { role: 'text', name: 'Total 2,000 yen' },
        ],
      });
      expect(changed).toMatchObject({ ok: false, checked: true, mismatched: ['amount'] });
      expect(changed.detail).toContain('amount');
      expect(changed.detail).not.toContain('1000');
      expect(verifyBrowserOperatorConfirmSnapshot(content, undefined)).toMatchObject({
        ok: false,
        checked: true,
      });
      expect(verifyBrowserOperatorConfirmSnapshot({ nested: { a: 1 } }, page)).toMatchObject({
        ok: false,
        checked: false,
      });
      expect(
        verifyBrowserOperatorConfirmSnapshot(
          { item: 'rice', amount: 5, snapshot_fields: ['item'] },
          page
        )
      ).toMatchObject({ ok: true });
    });

    it('applyBrowserOperatorConfirm refuses on mismatch and leaves the confirm pending', () => {
      const { job_id } = checkoutJob();
      const proposed = propose(job_id);
      const loadApproval = () =>
        ({
          id: proposed.approval_request_id,
          status: 'approved',
          accountability: { payloadHash: proposed.content_hash },
        }) as never;
      expect(() =>
        applyBrowserOperatorConfirm({
          job_id,
          approval_request_id: proposed.approval_request_id,
          loadApproval,
          verifyConfirm: ({ content }) =>
            verifyBrowserOperatorConfirmSnapshot(content, { title: 'Cart', text: 'rice only' }),
        })
      ).toThrow(/CONFIRM_MISMATCH.*amount/s);
      const pending = loadBrowserOperatorJob(job_id);
      expect(pending?.status).toBe('awaiting_confirm');
      expect(pending?.pending_confirm?.applied_at).toBeUndefined();

      const applied = applyBrowserOperatorConfirm({
        job_id,
        approval_request_id: proposed.approval_request_id,
        loadApproval,
        verifyConfirm: ({ content }) =>
          verifyBrowserOperatorConfirmSnapshot(content, { text: 'rice 1,000 yen' }),
      });
      expect(applied.status).toBe('running');
      expect(applied.pending_confirm?.applied_at).toBeTruthy();
    });
  });
});

// ---------------------------------------------------------------------------
// secret sweep (BR-P3-07)
// Kept in this file: these suites share the browser-control runtime roots with
// the suites above, so one file keeps them sequential.
// ---------------------------------------------------------------------------
describe('secret sweep (BR-P3-07)', () => {
  const SIDE_CHANNEL_ROOT = 'active/shared/tmp/vitest-browser-secret-sweep';
  const REQUEST_ID = 'BBR-11111111-1111-4111-8111-111111111111';
  const T0 = new Date('2026-12-01T00:00:00.000Z');

  function clean(): void {
    for (const root of [
      SIDE_CHANNEL_ROOT,
      BROWSER_CONTROL_FILL_SECRET_ROOT,
      BROWSER_OPERATOR_DELEGATION_ROOT,
      BROWSER_CONTROL_SESSION_ROOT,
      BROWSER_BRIDGE_MAILBOX_ROOT,
    ]) {
      safeRmSync(pathResolver.rootResolve(root), { recursive: true, force: true });
    }
  }

  describe('secret leftover sweep wiring (BR-P3-07)', () => {
    beforeEach(() => {
      clean();
      overrideSecretSideChannelRootForTests(SIDE_CHANNEL_ROOT);
    });
    afterEach(() => {
      overrideSecretSideChannelRootForTests(null);
      clean();
    });

    it('removes stale outbound fill secrets and keeps fresh ones', () => {
      writeBrowserControlFillSecret(REQUEST_ID, 'fill-secret-value');
      const fresh = new Date(Date.now() + 1_000);
      expect(sweepBrowserControlFillSecrets(fresh)).toBe(0);
      expect(peekBrowserControlFillSecret(REQUEST_ID)).toBe('fill-secret-value');
      const stale = new Date(Date.now() + BROWSER_CONTROL_FILL_SECRET_MAX_AGE_MS + 60_000);
      expect(sweepBrowserControlFillSecrets(stale)).toBe(1);
      expect(peekBrowserControlFillSecret(REQUEST_ID)).toBeNull();
      expect(sweepBrowserControlFillSecrets(stale)).toBe(0);
    });

    it('sweeps both stores and reports how many each removed', () => {
      const channel = writeSecretSideChannel({
        purpose: 'test',
        value: 'side-channel-value',
        ttl_ms: 1_000,
        now: T0,
      });
      writeBrowserControlFillSecret(REQUEST_ID, 'fill-secret-value');
      const later = new Date(Date.now() + BROWSER_CONTROL_FILL_SECRET_MAX_AGE_MS + 60_000);
      expect(sweepBrowserOperatorSecretLeftovers(later)).toEqual({
        side_channel: 1,
        fill_secrets: 1,
      });
      expect(() => takeSecretSideChannel(channel.channel_id)).toThrow(/NOT_FOUND/);
    });

    it('runs the sweep before a drive starts', async () => {
      const channel = writeSecretSideChannel({
        purpose: 'test',
        value: 'side-channel-value',
        ttl_ms: 1_000,
        now: T0,
      });
      const job = submitBrowserOperatorJob({
        brief: {
          version: 1,
          goal: 'Look',
          constraints: [],
          stop_conditions: ['done'],
          allowed_origins: ['https://example.com'],
          report_fields: [],
        },
        requested_by: { actor_id: 'agent:test' },
      });
      const session = mintBrowserControlSession({
        origin: 'https://example.com',
        risk_ceiling: 'observe',
        requested_by: { actor_id: 'agent:test' },
        approval_request_id: 'APR-SESSION',
      });
      bindBrowserOperatorSession({ job_id: job.job_id, session_id: session.session_id });
      const report = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: {
          decideNext: async () => ({ kind: 'stop', status: 'done', summary: 'ok', fields: {} }),
          enqueueStep: async () => ({ status: 'denied', reason: 'unused' }),
          awaitStep: async () => ({ status: 'completed', request_id: 'unused' }),
        },
      });
      expect(report.status).toBe('done');
      expect(() => takeSecretSideChannel(channel.channel_id)).toThrow(/NOT_FOUND/);
    });
  });
});

// ---------------------------------------------------------------------------
// drive cursor + resume verify (BR-P4)
// Kept in this file: these suites share the browser-control runtime roots with
// the suites above, so one file keeps them sequential.
// ---------------------------------------------------------------------------
describe('drive cursor + resume verify (BR-P4)', () => {
  const ROOTS = [
    BROWSER_OPERATOR_DELEGATION_ROOT,
    BROWSER_CONTROL_SESSION_ROOT,
    BROWSER_BRIDGE_MAILBOX_ROOT,
  ];
  const CAPTCHA_SNAPSHOT = {
    title: 'Check',
    text: 'verify you are human',
    url: 'https://example.com/check',
    elements: [{ role: 'checkbox', name: "I'm not a robot" }],
  };
  const CLEAR_SNAPSHOT = { title: 'Welcome', text: 'Hello', url: 'https://example.com/' };

  function clean(): void {
    for (const root of ROOTS)
      safeRmSync(pathResolver.rootResolve(root), { recursive: true, force: true });
  }

  function adaptersFor(
    snapshot: typeof CAPTCHA_SNAPSHOT | typeof CLEAR_SNAPSHOT,
    enqueued: string[]
  ): BrowserOperatorDriveAdapters {
    return {
      decideNext: createObserveDrivePolicy(),
      enqueueStep: async ({ step }) => {
        enqueued.push(step.step_id);
        return { status: 'queued', request_id: `BBR-${enqueued.length}` };
      },
      awaitStep: async ({ request_id }) => ({
        status: 'completed',
        request_id,
        response: { result: { snapshot } },
      }),
    };
  }

  describe('drive cursor (BR-P4-08) and resume verify (BR-P4-06)', () => {
    beforeEach(clean);
    afterEach(clean);

    it('persists the cursor and a resumed run keeps numbering instead of restarting at 1', async () => {
      const job = submitBrowserOperatorJob({
        brief: {
          version: 1,
          goal: 'Look at the page',
          constraints: [],
          stop_conditions: ['never-matches-xyz'],
          allowed_origins: ['https://example.com'],
          report_fields: [],
        },
        requested_by: { actor_id: 'agent:test' },
      });
      const session = mintBrowserControlSession({
        origin: 'https://example.com',
        risk_ceiling: 'observe',
        requested_by: { actor_id: 'agent:test' },
        approval_request_id: 'APR-SESSION',
      });
      bindBrowserOperatorSession({ job_id: job.job_id, session_id: session.session_id });

      const firstSteps: string[] = [];
      const first = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: adaptersFor(CAPTCHA_SNAPSHOT, firstSteps),
      });
      expect(first.status).toBe('awaiting_human_actuation');
      expect(firstSteps).toEqual(['drive-snapshot-1']);
      const paused = loadBrowserOperatorJob(job.job_id)!;
      expect(paused.drive_cursor).toMatchObject({
        runs: 1,
        steps_run_total: 1,
        last_step_id: 'drive-snapshot-1',
        last_op: 'snapshot',
        last_status: 'completed',
      });

      resumeBrowserOperatorHumanActuation({ job_id: job.job_id, observation: 'captcha solved' });
      const secondSteps: string[] = [];
      const second = await runBrowserOperatorDrive({
        job_id: job.job_id,
        adapters: adaptersFor(CLEAR_SNAPSHOT, secondSteps),
      });
      expect(second.status).toBe('done');
      expect(secondSteps).toEqual(['drive-snapshot-2']);
      const done = loadBrowserOperatorJob(job.job_id)!;
      expect(done.drive_cursor).toMatchObject({ runs: 2, steps_run_total: 2 });

      const projection = projectBrowserOperatorStatus(done);
      expect(projection.drive_cursor).toMatchObject({ runs: 2, steps_run_total: 2 });
      expect(JSON.stringify(projection.drive_cursor)).not.toMatch(/robot|Welcome|example\.com/);
    });

    it('verifies a captcha / MFA resume against a snapshot, and never blocks other kinds', () => {
      expect(verifyBrowserOperatorResumeSnapshot('captcha', CAPTCHA_SNAPSHOT)).toMatchObject({
        ok: false,
        checked: true,
      });
      expect(verifyBrowserOperatorResumeSnapshot('captcha', CLEAR_SNAPSHOT)).toMatchObject({
        ok: true,
        checked: true,
      });
      expect(
        verifyBrowserOperatorResumeSnapshot('mfa', {
          elements: [{ role: 'button', name: 'Use your passkey' }],
        })
      ).toMatchObject({ ok: false, checked: true });
      expect(verifyBrowserOperatorResumeSnapshot('mfa', CLEAR_SNAPSHOT)).toMatchObject({
        ok: true,
        checked: true,
      });
      expect(verifyBrowserOperatorResumeSnapshot('captcha', undefined)).toMatchObject({
        ok: false,
        checked: true,
      });
      for (const kind of ['host_permission', 'approval', 'other']) {
        expect(verifyBrowserOperatorResumeSnapshot(kind, undefined)).toEqual({
          ok: true,
          checked: false,
          detail: expect.stringContaining(kind),
        });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// site credentials on sealed-material (SEC-02)
// Kept in this file: these suites share the browser-control runtime roots with
// the suites above, so one file keeps them sequential.
// ---------------------------------------------------------------------------
describe('site credentials on sealed-material (SEC-02)', () => {
  const ROOT = pathResolver.rootResolve(BROWSER_SITE_CREDENTIAL_ROOT);
  const PASSWORD = 'hunter2-site-password';

  describe('browser-site-credentials on sealed-material (SEC-02)', () => {
    const audit: SealedMaterialAuditEvent[] = [];
    let key: Buffer;
    beforeEach(() => {
      key = randomBytes(32);
      overrideBrowserSiteCredentialKeyForTests(key);
      audit.length = 0;
      overrideSealedMaterialAuditForTests((event) => audit.push(event));
      safeRmSync(ROOT, { recursive: true, force: true });
    });
    afterEach(() => {
      safeRmSync(ROOT, { recursive: true, force: true });
      overrideSealedMaterialAuditForTests(null);
      overrideBrowserSiteCredentialKeyForTests(null);
    });

    function register() {
      return registerBrowserSiteCredential({
        origin: 'https://example.com/login',
        username: 'alice',
        password: PASSWORD,
        created_by: 'tester',
      });
    }

    it('keeps the public API and stores the password only as sealed material', () => {
      const view = register();
      expect(view).toMatchObject({ origin: 'https://example.com', username: 'alice' });
      expect(Object.keys(view).sort()).toEqual(['created_at', 'handle_id', 'origin', 'username']);

      const raw = String(
        safeReadFile(path.join(ROOT, `${view.handle_id}.json`), { encoding: 'utf8' })
      );
      expect(raw).not.toContain(PASSWORD);
      expect(raw).toContain('material_handle_id');
      expect(raw).not.toContain('sealed_password');

      const opened = withBrowserSiteCredentialMaterial(
        view.handle_id,
        'https://example.com',
        (material) => `${material.username}:${material.password.length}`
      );
      expect(opened).toBe(`alice:${PASSWORD.length}`);
    });

    it('audits the open, masks the value during the sink, and keeps origin binding', async () => {
      const view = register();
      const during = await withBrowserSiteCredentialMaterialAsync(
        view.handle_id,
        'https://example.com',
        async (material) => redactActiveSecretsForHostLog(`typed ${material.password}`)
      );
      expect(during).toBe('typed [REDACTED_SECRET]');
      expect(redactActiveSecretsForHostLog(PASSWORD)).toBe(PASSWORD);
      expect(audit.filter((e) => e.action === 'sealed_material.open')).toEqual([
        expect.objectContaining({
          result: 'allowed',
          scope: expect.objectContaining({ role: 'login' }),
        }),
      ]);
      expect(JSON.stringify(audit)).not.toContain(PASSWORD);

      expect(() =>
        withBrowserSiteCredentialMaterial(view.handle_id, 'https://evil.example', () => 'no')
      ).toThrow(/BROWSER_CREDENTIAL_ORIGIN/);
    });

    it('lists public views and revoke removes the card and its sealed material', () => {
      const view = register();
      expect(listBrowserSiteCredentials().map((c) => c.handle_id)).toEqual([view.handle_id]);
      expect(JSON.stringify(listBrowserSiteCredentials())).not.toContain(PASSWORD);

      expect(revokeBrowserSiteCredential(view.handle_id)).toBe(true);
      expect(loadBrowserSiteCredentialPublic(view.handle_id)).toBeNull();
      expect(listBrowserSiteCredentials()).toEqual([]);
      expect(revokeBrowserSiteCredential(view.handle_id)).toBe(false);
      expect(() =>
        withBrowserSiteCredentialMaterial(view.handle_id, 'https://example.com', () => 'no')
      ).toThrow(/BROWSER_CREDENTIAL_NOT_FOUND/);
    });

    it('re-seals a pre-migration inline envelope into sealed-material on first open', () => {
      const handle = 'BCRD-11111111-1111-4111-8111-111111111111';
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(PASSWORD, 'utf8'), cipher.final()]);
      safeMkdir(ROOT, { recursive: true });
      safeWriteFile(
        path.join(ROOT, `${handle}.json`),
        JSON.stringify({
          handle_id: handle,
          origin: 'https://example.com',
          username: 'bob',
          created_at: '2026-11-01T00:00:00.000Z',
          created_by: 'tester',
          sealed_password: {
            iv: iv.toString('base64'),
            tag: cipher.getAuthTag().toString('base64'),
            ciphertext: ciphertext.toString('base64'),
          },
        })
      );
      const seen = withBrowserSiteCredentialMaterial(
        handle,
        'https://example.com',
        (material) => material.password === PASSWORD
      );
      expect(seen).toBe(true);
      const migrated = JSON.parse(
        String(safeReadFile(path.join(ROOT, `${handle}.json`), { encoding: 'utf8' }))
      ) as { material_handle_id?: string; sealed_password?: unknown };
      expect(migrated.sealed_password).toBeUndefined();
      expect(migrated.material_handle_id).toMatch(/^SMAT-/);
      expect(loadSealedMaterialPublic(migrated.material_handle_id as string)).not.toBeNull();
      // A second open goes straight through sealed-material.
      expect(
        withBrowserSiteCredentialMaterial(
          handle,
          'https://example.com',
          (m) => m.password === PASSWORD
        )
      ).toBe(true);
    });
  });
});

describe('recheck change detection (BR-P5-04)', () => {
  const report = (fields: Record<string, unknown>, status = 'done' as const) => ({
    status,
    summary: 's',
    reported_at: '2026-12-02T00:00:00.000Z',
    fields,
  });

  it('reports only page-bound field changes and ignores guidance fields', () => {
    const change = diffBrowserOperatorRecheckReports(
      'BOD-src',
      report({ page_title: 'Cart (1)', logged_in: true, next_recommended: 'a', stop_reason: 'x' }),
      report({ page_title: 'Cart (2)', logged_in: true, next_recommended: 'b', stop_reason: 'y' })
    );
    expect(change).toMatchObject({ comparable: true, changed: true });
    expect(change.changes).toEqual([
      { field: 'page_title', before: 'Cart (1)', after: 'Cart (2)' },
    ]);
    expect(
      diffBrowserOperatorRecheckReports(
        'BOD-src',
        report({ page_title: 'Same' }),
        report({ page_title: 'Same' })
      )
    ).toMatchObject({ comparable: true, changed: false, changes: [] });
  });

  it('is not comparable unless both reports are done', () => {
    expect(diffBrowserOperatorRecheckReports('BOD-src', undefined, report({ a: 1 }))).toMatchObject(
      { comparable: false, changed: false }
    );
    expect(
      diffBrowserOperatorRecheckReports(
        'BOD-src',
        report({ a: 1 }),
        report({ a: 2 }, 'blocked' as never)
      )
    ).toMatchObject({ comparable: false });
  });

  it('compareBrowserOperatorRecheck reads the source job and skips non-rechecks', () => {
    const source = submitBrowserOperatorJob({
      brief: { ...BRIEF, report_fields: ['page_title'] },
      requested_by: { actor_id: 'agent:test' },
    });
    reportBrowserOperatorJob({
      job_id: source.job_id,
      status: 'done',
      summary: 'first',
      fields: { page_title: 'Before' },
    });
    expect(compareBrowserOperatorRecheck(loadBrowserOperatorJob(source.job_id)!)).toBeUndefined();
    const recheck = submitBrowserOperatorRecheck({
      source_job_id: source.job_id,
      requested_by: { actor_id: 'agent:test' },
    });
    expect(compareBrowserOperatorRecheck(recheck)).toMatchObject({
      comparable: false,
      reason: 'recheck has no final report yet',
    });
    reportBrowserOperatorJob({
      job_id: recheck.job_id,
      status: 'done',
      summary: 'second',
      fields: { page_title: 'After' },
    });
    expect(compareBrowserOperatorRecheck(loadBrowserOperatorJob(recheck.job_id)!)).toMatchObject({
      source_job_id: source.job_id,
      comparable: true,
      changed: true,
      changes: [{ field: 'page_title', before: 'Before', after: 'After' }],
    });
  });
});

// ---------------------------------------------------------------------------
// login role: credential-use audit, job binding, login run (BR-P3-04/05/08)
// Kept in this file: shares the browser-control runtime roots with the suites above.
// ---------------------------------------------------------------------------
describe('login role credential use (BR-P3-04/05/08)', () => {
  const GRANTED = () => ({
    allowed: true,
    source: 'standing' as const,
    grant_id: 'GRT-20261201-aaaaaaaaaaaa',
  });
  const ORIGIN = 'https://login.example.com';
  const PASSWORD = 'login-run-secret-pw';
  const audit: BrowserSiteCredentialAuditEvent[] = [];

  function clean(): void {
    for (const dir of [DELEGATIONS, SESSIONS, CREDS]) {
      safeRmSync(dir, { recursive: true, force: true });
    }
  }

  beforeEach(() => {
    clean();
    overrideBrowserSiteCredentialKeyForTests(randomBytes(32));
    audit.length = 0;
    overrideBrowserSiteCredentialAuditForTests((event) => audit.push(event));
    overrideSealedMaterialAuditForTests(() => undefined);
  });
  afterEach(() => {
    overrideBrowserSiteCredentialAuditForTests(null);
    overrideSealedMaterialAuditForTests(null);
    overrideBrowserSiteCredentialKeyForTests(null);
    clean();
  });

  function loginJob(): string {
    const job = submitBrowserOperatorJob({
      brief: { ...BRIEF, allowed_origins: [ORIGIN], goal: 'Log in' },
      requested_by: { actor_id: 'planner' },
    });
    bindBrowserOperatorSession({
      job_id: job.job_id,
      session_id: writeActiveSession(ORIGIN),
    });
    spawnBrowserOperatorRole({ job_id: job.job_id, role: 'login' });
    return job.job_id;
  }

  function card(boundJobId?: string) {
    return registerBrowserSiteCredential({
      origin: ORIGIN,
      username: 'alice',
      password: PASSWORD,
      created_by: 'operator',
      ...(boundJobId ? { bound_job_id: boundJobId } : {}),
    });
  }

  it('audits each use by handle / job / origin / role, with no value (BR-P3-04)', async () => {
    const jobId = loginJob();
    const { handle_id } = card();
    await useBrowserOperatorLoginCredential({
      job_id: jobId,
      handle_id,
      onMaterial: () => undefined,
    });
    expect(audit).toEqual([
      {
        action: 'browser_operator.credential_use',
        result: 'allowed',
        handle_id,
        job_id: jobId,
        origin: ORIGIN,
        role: 'login',
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    expect(JSON.stringify(audit)).not.toContain('alice');

    releaseBrowserOperatorRole({ job_id: jobId });
    spawnBrowserOperatorRole({ job_id: jobId, role: 'checkout' });
    await expect(
      useBrowserOperatorLoginCredential({ job_id: jobId, handle_id, onMaterial: () => undefined })
    ).rejects.toThrow(/login role/);
    expect(audit[1]).toMatchObject({
      action: 'browser_operator.credential_use',
      result: 'denied',
      role: 'checkout',
      job_id: jobId,
    });
  });

  it('binds the card to its job and denies another job unless allowed (BR-P3-05)', async () => {
    const owner = loginJob();
    const bound = card(owner);
    expect(bound.bound_job_id).toBe(owner);
    expect(loadBrowserSiteCredentialPublic(bound.handle_id)?.bound_job_id).toBe(owner);

    await expect(
      useBrowserOperatorLoginCredential({
        job_id: owner,
        handle_id: bound.handle_id,
        onMaterial: () => undefined,
      })
    ).resolves.toMatchObject({ filled: true });

    const other = loginJob();
    expect(other).not.toBe(owner);
    let opened = false;
    await expect(
      useBrowserOperatorLoginCredential({
        job_id: other,
        handle_id: bound.handle_id,
        onMaterial: () => {
          opened = true;
        },
      })
    ).rejects.toThrow(/BROWSER_CREDENTIAL_JOB_BOUND/);
    expect(opened).toBe(false);
    expect(audit.at(-1)).toMatchObject({
      result: 'denied',
      reason: '[BROWSER_CREDENTIAL_JOB_BOUND]',
      job_id: other,
      bound_job_id: owner,
    });

    const allowed = allowBrowserSiteCredentialForJob(bound.handle_id, other, 'operator', {
      resolve_grant: GRANTED,
    });
    expect(allowed.allowed_job_ids).toEqual([other]);
    expect(audit.at(-1)).toMatchObject({
      action: 'browser_operator.credential_allow',
      result: 'allowed',
      job_id: other,
      grant_id: 'GRT-20261201-aaaaaaaaaaaa',
    });
    await expect(
      useBrowserOperatorLoginCredential({
        job_id: other,
        handle_id: bound.handle_id,
        resolve_grant: GRANTED,
        onMaterial: () => undefined,
      })
    ).resolves.toMatchObject({ filled: true });
    expect(audit.at(-1)).toMatchObject({
      action: 'browser_operator.credential_use',
      result: 'allowed',
      job_id: other,
      grant_id: 'GRT-20261201-aaaaaaaaaaaa',
    });
  });

  describe('standing grant for cross-job use (BR-P3-06)', () => {
    const NOT_GRANTED = vi.fn(() => ({
      allowed: false,
      reason: 'no browser.credential.cross_job standing grant covers this tenant',
      remedy: 'pnpm kyberion grants grant --capability browser.credential.cross_job --tenant acme',
    }));

    it('credential allow refuses without a standing grant, audited, and changes nothing', () => {
      const owner = loginJob();
      const other = loginJob();
      const bound = card(owner);
      for (const options of [
        // Real resolver with no tenant in context: nothing can match.
        {},
        { tenant_slug: 'acme', resolve_grant: NOT_GRANTED },
      ]) {
        expect(() =>
          allowBrowserSiteCredentialForJob(bound.handle_id, other, 'operator', options)
        ).toThrow(/BROWSER_CREDENTIAL_GRANT_REQUIRED.*browser\.credential\.cross_job/);
        expect(audit.at(-1)).toMatchObject({
          action: 'browser_operator.credential_allow',
          result: 'denied',
          reason: '[BROWSER_CREDENTIAL_GRANT_REQUIRED]',
          job_id: other,
        });
      }
      expect(NOT_GRANTED).toHaveBeenCalledWith('browser.credential.cross_job', {
        tenant_slug: 'acme',
      });
      expect(loadBrowserSiteCredentialPublic(bound.handle_id)?.allowed_job_ids).toBeUndefined();
    });

    it('resolves the grant for the caller tenant, never from the job', () => {
      const owner = loginJob();
      const other = loginJob();
      const bound = card(owner);
      const resolve_grant = vi.fn(GRANTED);
      allowBrowserSiteCredentialForJob(bound.handle_id, other, 'operator', {
        tenant_slug: 'acme',
        resolve_grant,
      });
      expect(resolve_grant).toHaveBeenCalledWith('browser.credential.cross_job', {
        tenant_slug: 'acme',
      });
    });

    it('is re-checked on every cross-job use: a revoked grant stops an earlier allowance', async () => {
      const owner = loginJob();
      const other = loginJob();
      const bound = card(owner);
      allowBrowserSiteCredentialForJob(bound.handle_id, other, 'operator', {
        resolve_grant: GRANTED,
      });
      let opened = false;
      await expect(
        useBrowserOperatorLoginCredential({
          job_id: other,
          handle_id: bound.handle_id,
          resolve_grant: NOT_GRANTED,
          onMaterial: () => {
            opened = true;
          },
        })
      ).rejects.toThrow(/BROWSER_CREDENTIAL_GRANT_REQUIRED/);
      expect(opened).toBe(false);
      expect(audit.at(-1)).toMatchObject({
        result: 'denied',
        reason: '[BROWSER_CREDENTIAL_GRANT_REQUIRED]',
        job_id: other,
      });
      // The owning job never needs the grant.
      const resolve_grant = vi.fn();
      await expect(
        useBrowserOperatorLoginCredential({
          job_id: owner,
          handle_id: bound.handle_id,
          resolve_grant,
          onMaterial: () => undefined,
        })
      ).resolves.toMatchObject({ filled: true });
      expect(resolve_grant).not.toHaveBeenCalled();
    });
  });

  describe('tenant partition (BR-P3-02 / SEC-02)', () => {
    it('seals a tenant card under its tenant and refuses another tenant or none', async () => {
      const jobId = loginJob();
      const acme = registerBrowserSiteCredential({
        origin: ORIGIN,
        username: 'alice',
        password: PASSWORD,
        created_by: 'operator',
        tenant_slug: 'acme',
      });
      expect(acme.tenant_slug).toBe('acme');
      let opened = false;
      for (const tenant_slug of ['globex', undefined]) {
        await expect(
          useBrowserOperatorLoginCredential({
            job_id: jobId,
            handle_id: acme.handle_id,
            ...(tenant_slug ? { tenant_slug } : {}),
            onMaterial: () => {
              opened = true;
            },
          })
        ).rejects.toThrow(/BROWSER_CREDENTIAL_TENANT/);
        expect(audit.at(-1)).toMatchObject({
          result: 'denied',
          reason: '[BROWSER_CREDENTIAL_TENANT]',
        });
      }
      expect(opened).toBe(false);
      await expect(
        useBrowserOperatorLoginCredential({
          job_id: jobId,
          handle_id: acme.handle_id,
          tenant_slug: 'acme',
          onMaterial: () => {
            opened = true;
          },
        })
      ).resolves.toMatchObject({ filled: true });
      expect(opened).toBe(true);
      // The sealed card sits in the tenant's own partition.
      const material = listSealedMaterialPublic();
      expect(material.find((m) => m.public_meta?.bcrd === acme.handle_id)?.scope.tenant).toBe(
        'acme'
      );
    });

    it('lists a tenant view (own + shared cards) and the operator view', () => {
      const own = registerBrowserSiteCredential({
        origin: ORIGIN,
        username: 'a',
        password: PASSWORD,
        created_by: 'op',
        tenant_slug: 'acme',
      });
      const other = registerBrowserSiteCredential({
        origin: ORIGIN,
        username: 'g',
        password: PASSWORD,
        created_by: 'op',
        tenant_slug: 'globex',
      });
      const shared = card();
      const ids = (views: { handle_id: string }[]) => views.map((v) => v.handle_id).sort();
      expect(ids(listBrowserSiteCredentials())).toEqual(
        [own.handle_id, other.handle_id, shared.handle_id].sort()
      );
      expect(ids(listBrowserSiteCredentials({ tenant_slug: 'acme' }))).toEqual(
        [own.handle_id, shared.handle_id].sort()
      );
    });

    it('a shared card is open to any tenant; a reserved tier name is not a tenant', async () => {
      const jobId = loginJob();
      const shared = card();
      await expect(
        useBrowserOperatorLoginCredential({
          job_id: jobId,
          handle_id: shared.handle_id,
          tenant_slug: 'acme',
          onMaterial: () => undefined,
        })
      ).resolves.toMatchObject({ filled: true });
      expect(() =>
        registerBrowserSiteCredential({
          origin: ORIGIN,
          username: 'a',
          password: PASSWORD,
          created_by: 'op',
          tenant_slug: 'personal',
        })
      ).toThrow(/not a tenant slug/);
    });
  });

  it('leaves unbound cards open, and refuses malformed or pointless allowances', () => {
    const jobId = loginJob();
    const unbound = card();
    expect(unbound.bound_job_id).toBeUndefined();
    expect(checkBrowserSiteCredentialJobUse(unbound.handle_id, jobId)).toEqual({ allowed: true });
    expect(() => allowBrowserSiteCredentialForJob(unbound.handle_id, jobId, 'op')).toThrow(
      /not bound/
    );
    expect(() => card('not-a-job')).toThrow(/malformed job_id/);
    const bound = card(jobId);
    expect(() => allowBrowserSiteCredentialForJob(bound.handle_id, 'nope', 'op')).toThrow(
      /malformed job_id/
    );
  });

  describe('runBrowserOperatorLogin (BR-P3-08)', () => {
    const SNAP_OUT = {
      title: 'My page',
      elements: [{ ref: '@logout', role: 'link', name: 'Log out' }],
    };

    function adapters(snapshot: unknown) {
      const calls: string[] = [];
      const seen: Array<{ label: string; ref: string; length: number }> = [];
      const impl: BrowserOperatorLoginAdapters = {
        fill: async (field) => {
          calls.push(`fill:${field.label}`);
          seen.push({ label: field.label, ref: field.ref, length: field.value.length });
          if (field.label === 'password') expect(field.value).toBe(PASSWORD);
        },
        click: async (ref) => {
          calls.push(`click:${ref}`);
        },
        snapshot: async () => {
          calls.push('snapshot');
          return snapshot as never;
        },
      };
      return { impl, calls, seen };
    }

    async function run(snapshot: unknown) {
      const jobId = loginJob();
      const { handle_id } = card(jobId);
      const a = adapters(snapshot);
      const result = await runBrowserOperatorLogin({
        job_id: jobId,
        handle_id,
        username_ref: '@user',
        password_ref: '@pass',
        submit_ref: '@submit',
        adapters: a.impl,
      });
      return { result, ...a, jobId, handle_id };
    }

    it('fills, submits, then snapshots; claims logged_in only on a logout affordance', async () => {
      const { result, calls, seen, jobId } = await run(SNAP_OUT);
      expect(calls).toEqual(['fill:username', 'fill:password', 'click:@submit', 'snapshot']);
      expect(seen.map((s) => s.ref)).toEqual(['@user', '@pass']);
      expect(result).toMatchObject({
        filled: true,
        submitted: true,
        logged_in: true,
        outcome: 'logged_in',
      });
      expect(JSON.stringify(result)).not.toContain(PASSWORD);
      expect(result.job.credential_uses).toHaveLength(1);
      expect(audit.filter((e) => e.job_id === jobId && e.result === 'allowed')).toHaveLength(1);
    });

    it('reports a still-shown login form, a CAPTCHA, an MFA prompt, or nothing as not logged in', async () => {
      const form = await run({
        url: `${ORIGIN}/login`,
        elements: [{ ref: '@pass', role: 'textbox', name: 'Password' }],
      });
      expect(form.result).toMatchObject({ logged_in: false, outcome: 'login_form_still_shown' });

      const captcha = await run({
        title: 'Just a moment...',
        text: 'Verify you are human. Checking your browser before accessing',
      });
      expect(captcha.result).toMatchObject({ logged_in: false, outcome: 'captcha' });

      const mfa = await run({
        title: 'Verify',
        elements: [{ ref: '@code', role: 'textbox', name: 'Enter one-time code (OTP)' }],
      });
      expect(mfa.result).toMatchObject({ logged_in: false, outcome: 'mfa' });

      const blank = await run({ title: 'Welcome', text: 'hello' });
      expect(blank.result).toMatchObject({ logged_in: false, outcome: 'unverified' });
      const none = await run(undefined);
      expect(none.result).toMatchObject({ logged_in: false, outcome: 'unverified' });
    });

    it('never submits when the sealed fill is refused (cross-job use)', async () => {
      const owner = loginJob();
      const { handle_id } = card(owner);
      const other = loginJob();
      const a = adapters(SNAP_OUT);
      await expect(
        runBrowserOperatorLogin({
          job_id: other,
          handle_id,
          username_ref: '@user',
          password_ref: '@pass',
          submit_ref: '@submit',
          adapters: a.impl,
        })
      ).rejects.toThrow(/JOB_BOUND/);
      expect(a.calls).toEqual([]);
    });

    it('does not submit when a field fill fails', async () => {
      const jobId = loginJob();
      const { handle_id } = card(jobId);
      const calls: string[] = [];
      await expect(
        runBrowserOperatorLogin({
          job_id: jobId,
          handle_id,
          username_ref: '@user',
          password_ref: '@pass',
          submit_ref: '@submit',
          adapters: {
            fill: async (f) => {
              calls.push(f.label);
              if (f.label === 'password') throw new Error('credential fill password ended failed');
            },
            click: async () => {
              calls.push('click');
            },
            snapshot: async () => undefined,
          },
        })
      ).rejects.toThrow(/fill password/);
      expect(calls).toEqual(['username', 'password']);
    });
  });
});
