/** Drive-policy helpers and pause copy for browser-operator jobs. */
import type { BrowserBridgeControlStep } from './browser-bridge-mailbox.js';
import type {
  BrowserOperatorJob,
  BrowserOperatorJobStatus,
} from './browser-operator-delegation-types.js';

export const BROWSER_OPERATOR_MFA_RESUME_CHECK = 'passkey or MFA completed';

const MFA_RESUME_OBSERVATION_ALIASES = [
  'passkey or mfa completed',
  'passkey completed',
  'mfa completed',
  'webauthn completed',
  'done',
  'パスキー完了',
  '認証完了',
  'mfa完了',
];

/** True when observation satisfies resume_check (substring or MFA aliases). */
export function observationSatisfiesResumeCheck(observation: string, resumeCheck: string): boolean {
  const obs = observation.trim().toLowerCase();
  const needle = resumeCheck.trim().toLowerCase();
  if (!obs || !needle) return false;
  if (obs.includes(needle)) return true;
  if (/passkey|mfa|webauthn|パスキー/i.test(resumeCheck)) {
    return MFA_RESUME_OBSERVATION_ALIASES.some((alias) => obs === alias || obs.includes(alias));
  }
  return false;
}

export function buildBrowserOperatorHandoffResumeCommand(
  jobId: string,
  observation: string = BROWSER_OPERATOR_MFA_RESUME_CHECK
): string {
  const safeObs = observation.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `pnpm kyberion browser delegate handoff resume ${jobId} --observation "${safeObs}"`;
}

// ---------------------------------------------------------------------------
// Drive loop — brief → bound session → decide/enqueue/await → stop/report
// ---------------------------------------------------------------------------

export const BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS = 8;
export const BROWSER_OPERATOR_DRIVE_DEFAULT_TIMEOUT_MS = 180_000;

export type BrowserOperatorDriveDecision =
  | { kind: 'step'; step: BrowserBridgeControlStep }
  | {
      kind: 'stop';
      status: 'done' | 'blocked';
      summary: string;
      fields?: Record<string, unknown>;
      blocked_reason?: string;
    }
  | {
      kind: 'pause';
      mode: 'question' | 'awaiting_human_actuation' | 'awaiting_confirm';
      detail: string;
    };

export interface BrowserOperatorDriveStepResult {
  status: string;
  request_id?: string;
  approval_request_id?: string;
  reason?: string;
  response?: { result?: unknown; error?: string };
}

export interface BrowserOperatorDriveAdapters {
  enqueueStep: (input: { session_id: string; step: BrowserBridgeControlStep }) => Promise<{
    status: string;
    request_id?: string;
    approval_request_id?: string;
    reason?: string;
  }>;
  awaitStep: (input: {
    session_id: string;
    request_id: string;
  }) => Promise<BrowserOperatorDriveStepResult>;
  decideNext: (input: {
    job: BrowserOperatorJob;
    step_count: number;
    last_result?: BrowserOperatorDriveStepResult;
  }) => Promise<BrowserOperatorDriveDecision> | BrowserOperatorDriveDecision;
}

export interface BrowserOperatorDrivePaused {
  mode: string;
  detail: string;
  /** Japanese one-liner for operators. */
  detail_ja?: string;
  /** Exact CLI to resume after the human gate. */
  agent_resume?: string;
  pause_kind?:
    'mfa_in_progress' | 'need_host_permission' | 'approval' | 'question' | 'confirm' | 'other';
}

export interface BrowserOperatorDriveReport {
  job: BrowserOperatorJob;
  status: BrowserOperatorJobStatus;
  steps_run: number;
  last_result?: BrowserOperatorDriveStepResult;
  paused?: BrowserOperatorDrivePaused;
  summary?: string;
}

export function describeBrowserOperatorPause(input: {
  job_id: string;
  mode: string;
  detail: string;
  pause_kind?: BrowserOperatorDrivePaused['pause_kind'];
  resume_check?: string;
}): BrowserOperatorDrivePaused {
  const kind =
    input.pause_kind ??
    (/mfa_in_progress|passkey|webauthn/i.test(input.detail)
      ? 'mfa_in_progress'
      : /need_host_permission/i.test(input.detail)
        ? 'need_host_permission'
        : input.mode === 'question'
          ? 'question'
          : input.mode === 'awaiting_confirm'
            ? 'confirm'
            : /approv/i.test(input.detail)
              ? 'approval'
              : 'other');
  const resumeCheck =
    input.resume_check ??
    (kind === 'mfa_in_progress'
      ? BROWSER_OPERATOR_MFA_RESUME_CHECK
      : kind === 'need_host_permission'
        ? 'Side Panel connected this origin once'
        : input.detail.slice(0, 80));
  const detailJa =
    kind === 'mfa_in_progress'
      ? 'パスキー／MFA の OS ダイアログを完了してから handoff resume してください（自動入力しません）。'
      : kind === 'need_host_permission'
        ? 'Side Panel の「このタブを接続」でこの origin を一度許可してから再開してください。'
        : kind === 'approval'
          ? '高リスク操作の承認後に再開してください。'
          : kind === 'question'
            ? 'プランナーの質問に回答してから再開してください。'
            : kind === 'confirm'
              ? '確認ゲートを承認してから続行してください。'
              : input.detail;
  return {
    mode: input.mode,
    detail: input.detail,
    detail_ja: detailJa,
    pause_kind: kind,
    agent_resume: buildBrowserOperatorHandoffResumeCommand(input.job_id, resumeCheck),
  };
}

function matchesStopCondition(text: string, conditions: string[]): string | null {
  const hay = text.toLowerCase();
  for (const condition of conditions) {
    const needle = condition.trim().toLowerCase();
    if (!needle) continue;
    // Keyword overlap: any 4+ char token from the condition appearing in page text.
    const tokens = needle.split(/[\s、。，,/|]+/).filter((t) => t.length >= 4);
    if (tokens.some((t) => hay.includes(t))) return condition;
  }
  return null;
}

type DriveSnapshot = {
  title?: string;
  text?: string;
  url?: string;
  elements?: Array<{
    ref?: string;
    role?: string;
    name?: string;
    text?: string;
    type?: string;
  }>;
};

function readDriveSnapshot(
  last_result?: BrowserOperatorDriveStepResult
): DriveSnapshot | undefined {
  const result = last_result?.response?.result;
  if (!result || typeof result !== 'object') return undefined;
  const snapshot = (result as { snapshot?: DriveSnapshot }).snapshot;
  return snapshot && typeof snapshot === 'object' ? snapshot : undefined;
}

/** Strong logout affordance only — nav labels like マイページ alone are not proof. */
export function inferLoggedInFromSnapshot(snapshot: DriveSnapshot | undefined): boolean {
  const blob = [snapshot?.title, snapshot?.url, snapshot?.text]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  if (/ログアウト|サインアウト|\blog\s*out\b|\bsign\s*out\b/.test(blob)) return true;
  const els = snapshot?.elements;
  if (!Array.isArray(els)) return false;
  return els.some((el) => {
    const label = `${el.name ?? ''} ${el.text ?? ''}`;
    return /ログアウト|サインアウト|log\s*out|sign\s*out/i.test(label);
  });
}

export function findLoginAffordanceRef(snapshot: DriveSnapshot | undefined): string | null {
  const els = snapshot?.elements;
  if (!Array.isArray(els)) return null;
  for (const el of els) {
    if (!el.ref || el.role !== 'link') continue;
    const label = `${el.name ?? ''} ${el.text ?? ''}`;
    if (/ログインできない|できない方|password\s*reset|forgot/i.test(label)) continue;
    if (/ログイン|log\s*in|sign\s*in/i.test(label)) return el.ref;
  }
  return null;
}

export function hasLoginForm(snapshot: DriveSnapshot | undefined): boolean {
  const url = String(snapshot?.url ?? '');
  if (/login\.php|\/login(?:\/|$|\?)|\/signin(?:\/|$|\?)/i.test(url)) return true;
  const els = snapshot?.elements;
  if (!Array.isArray(els)) return false;
  return els.some((el) => {
    const label = `${el.name ?? ''} ${el.text ?? ''} ${el.type ?? ''} ${el.role ?? ''}`;
    return (
      (/password|pass|mypage_login_pass/i.test(label) &&
        !/passkey|パスキー|webauthn/i.test(label)) ||
      (el.role === 'textbox' && /pass/i.test(label) && !/passkey/i.test(label))
    );
  });
}

const MFA_CHALLENGE_PATTERN =
  /passkey|パスキー|webauthn|セキュリティキー|security\s*key|生体認証|二段階|ワンタイム|\botp\b|\bmfa\b|authenticator|認証アプリ/i;

/**
 * Soft hint only — marketing copy ("パスキー対応") must NOT hard-pause drive.
 * Hard pause comes from `detectMfaInProgress` (WebAuthn hook / paused wire).
 */
export function hasPasskeyOrMfaChallenge(snapshot: DriveSnapshot | undefined): boolean {
  const els = snapshot?.elements;
  if (Array.isArray(els)) {
    const controlHit = els.some((el) =>
      MFA_CHALLENGE_PATTERN.test(`${el.name ?? ''} ${el.text ?? ''} ${el.role ?? ''}`)
    );
    if (controlHit) return true;
  }
  // Title-only passkey prompts (no password fields) still count as a soft hint.
  const title = String(snapshot?.title ?? '');
  if (/passkey|パスキー|webauthn|セキュリティキー/i.test(title)) return true;
  return false;
}

/** Drive/control pause signal — matches extension `mfa_in_progress:` / status paused. */
export function detectMfaInProgress(last_result?: BrowserOperatorDriveStepResult): {
  active: boolean;
  detail: string;
} {
  if (last_result?.status === 'paused') {
    const err = String(last_result?.response?.error ?? '');
    if (/mfa_in_progress|passkey|webauthn/i.test(err)) {
      return { active: true, detail: err.slice(0, 300) || 'mfa_in_progress' };
    }
    const result = last_result?.response?.result;
    const mfa =
      result && typeof result === 'object'
        ? (result as { mfa?: { status?: string; kind?: string }; pause_kind?: string }).mfa
        : undefined;
    const pauseKind =
      result && typeof result === 'object'
        ? (result as { pause_kind?: string }).pause_kind
        : undefined;
    if (mfa?.status === 'mfa_in_progress' || pauseKind === 'mfa_in_progress') {
      return {
        active: true,
        detail: `mfa_in_progress (${mfa?.kind ?? 'challenge'}): complete the OS passkey/MFA dialog, then resume`,
      };
    }
  }
  const err = String(last_result?.response?.error ?? '');
  if (/mfa_in_progress/i.test(err)) {
    return { active: true, detail: err.slice(0, 300) };
  }
  const result = last_result?.response?.result;
  const mfa =
    result && typeof result === 'object'
      ? (result as { mfa?: { status?: string; kind?: string } }).mfa
      : undefined;
  if (mfa?.status === 'mfa_in_progress') {
    return {
      active: true,
      detail: `mfa_in_progress (${mfa.kind ?? 'challenge'}): complete the OS passkey/MFA dialog, then resume`,
    };
  }
  return { active: false, detail: '' };
}

export function detectNeedHostPermission(last_result?: BrowserOperatorDriveStepResult): boolean {
  if (last_result?.status === 'paused') {
    const err = String(last_result?.response?.error ?? '');
    const pauseKind =
      last_result.response?.result && typeof last_result.response.result === 'object'
        ? (last_result.response.result as { pause_kind?: string }).pause_kind
        : undefined;
    if (pauseKind === 'need_host_permission' || /need_host_permission/i.test(err)) return true;
  }
  return /need_host_permission/i.test(String(last_result?.response?.error ?? ''));
}

function buildDriveReportFields(
  job: BrowserOperatorJob,
  snapshot: DriveSnapshot | undefined,
  stopReason: string,
  nextRecommended: string
): Record<string, unknown> {
  const title = String(snapshot?.title ?? '').slice(0, 200);
  const fieldsBase: Record<string, unknown> = {};
  for (const field of job.brief.report_fields) {
    if (field === 'page_title' || field === 'title') fieldsBase[field] = title;
    else if (field === 'logged_in') fieldsBase.logged_in = inferLoggedInFromSnapshot(snapshot);
    else if (field === 'stop_reason') fieldsBase.stop_reason = stopReason;
    else if (field === 'next_recommended') fieldsBase.next_recommended = nextRecommended;
    else if (field === 'url') fieldsBase.url = String(snapshot?.url ?? '');
    else if (field === 'login_form') fieldsBase.login_form = hasLoginForm(snapshot);
    else fieldsBase[field] = null;
  }
  return fieldsBase;
}

function gatePauseIfNeeded(
  job: BrowserOperatorJob
): Extract<BrowserOperatorDriveDecision, { kind: 'pause' }> | null {
  if (
    job.status === 'question' ||
    job.status === 'awaiting_confirm' ||
    job.status === 'awaiting_human_actuation'
  ) {
    return {
      kind: 'pause',
      mode: job.status,
      detail: `job is ${job.status}; resume after the planner/human gate clears`,
    };
  }
  return null;
}

/**
 * Built-in observe policy: snapshot once → stop when stop_conditions match
 * page text/title, else stop with a planner handoff. No LLM and no
 * irreversible ops (no fill/submit/purchase).
 */
export function createObserveDrivePolicy(
  options: {
    max_steps?: number;
  } = {}
): BrowserOperatorDriveAdapters['decideNext'] {
  const maxSteps = Math.max(1, options.max_steps ?? BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS);
  let phase: 'snapshot' | 'analyze' = 'snapshot';
  return ({ job, step_count, last_result }) => {
    const paused = gatePauseIfNeeded(job);
    if (paused) return paused;
    if (phase === 'snapshot') {
      if (step_count >= maxSteps) {
        return {
          kind: 'stop',
          status: 'blocked',
          summary: `drive reached max_steps=${maxSteps} before taking a snapshot`,
          blocked_reason: 'max_steps',
          fields: Object.fromEntries(
            job.brief.report_fields.map((field) => [
              field,
              field === 'stop_reason' ? 'max_steps' : null,
            ])
          ),
        };
      }
      phase = 'analyze';
      return {
        kind: 'step',
        step: { step_id: `drive-snapshot-${step_count + 1}`, op: 'snapshot' },
      };
    }
    const snapshot = readDriveSnapshot(last_result);
    const blob = [snapshot?.title, snapshot?.url, snapshot?.text].filter(Boolean).join('\n');
    const matched = matchesStopCondition(blob, job.brief.stop_conditions);
    const title = String(snapshot?.title ?? '').slice(0, 200);
    const mfaHint = hasPasskeyOrMfaChallenge(snapshot);
    return {
      kind: 'stop',
      status: 'done',
      summary: matched
        ? `Stop condition matched: ${matched}`
        : `Observed page "${title || '(untitled)'}" under drive observe policy`,
      fields: buildDriveReportFields(
        job,
        snapshot,
        matched ?? 'snapshot_observed',
        matched
          ? 'Stop condition matched; planner may spawn login/checkout if needed'
          : mfaHint
            ? 'Page mentions passkey/MFA controls — if an OS dialog appears, complete it then handoff resume; otherwise continue'
            : 'Continue with a targeted step or spawn login role if credentials are required'
      ),
    };
  };
}

/**
 * Login-aware explore policy: snapshot → if a login form or stop_condition is
 * visible, stop; else click a login affordance once and re-snapshot. Still no
 * fill/submit/purchase — credential fill stays on the login-role CLI path.
 */
export function createLoginAwareDrivePolicy(
  options: {
    max_steps?: number;
  } = {}
): BrowserOperatorDriveAdapters['decideNext'] {
  const maxSteps = Math.max(1, options.max_steps ?? BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS);
  let phase: 'snapshot' | 'analyze' | 'clicked' = 'snapshot';
  let clickedLogin = false;
  return ({ job, step_count, last_result }) => {
    const paused = gatePauseIfNeeded(job);
    if (paused) return paused;

    if (phase === 'snapshot') {
      if (step_count >= maxSteps) {
        return {
          kind: 'stop',
          status: 'blocked',
          summary: `drive reached max_steps=${maxSteps} before taking a snapshot`,
          blocked_reason: 'max_steps',
          fields: Object.fromEntries(
            job.brief.report_fields.map((field) => [
              field,
              field === 'stop_reason' ? 'max_steps' : null,
            ])
          ),
        };
      }
      phase = 'analyze';
      return {
        kind: 'step',
        step: { step_id: `drive-snapshot-${step_count + 1}`, op: 'snapshot' },
      };
    }

    const snapshot = readDriveSnapshot(last_result);
    const blob = [snapshot?.title, snapshot?.url, snapshot?.text].filter(Boolean).join('\n');
    const matched = matchesStopCondition(blob, job.brief.stop_conditions);
    const title = String(snapshot?.title ?? '').slice(0, 200);
    const formReady = hasLoginForm(snapshot);
    const mfaHint = hasPasskeyOrMfaChallenge(snapshot);

    if (matched || formReady) {
      const reason = matched ?? 'login_form_ready';
      return {
        kind: 'stop',
        status: 'done',
        summary: matched
          ? `Stop condition matched: ${matched}`
          : `Login form ready on "${title || '(untitled)'}"`,
        fields: buildDriveReportFields(
          job,
          snapshot,
          reason,
          formReady
            ? 'Spawn login role and run credential use with username/password refs'
            : mfaHint
              ? 'Stop condition matched; if an OS passkey dialog is open, complete it then handoff resume'
              : 'Stop condition matched; planner may spawn login/checkout if needed'
        ),
      };
    }

    if (!clickedLogin) {
      const loginRef = findLoginAffordanceRef(snapshot);
      if (loginRef && step_count < maxSteps) {
        clickedLogin = true;
        phase = 'snapshot';
        return {
          kind: 'step',
          step: {
            step_id: `drive-click-login-${step_count + 1}`,
            op: 'click_ref',
            ref: loginRef,
          },
        };
      }
    }

    return {
      kind: 'stop',
      status: 'done',
      summary: `Observed page "${title || '(untitled)'}" under login-aware drive policy`,
      fields: buildDriveReportFields(
        job,
        snapshot,
        clickedLogin ? 'login_click_followed' : 'snapshot_observed',
        mfaHint
          ? 'Page mentions passkey/MFA controls — wait for OS dialog or continue with login role'
          : 'Continue with a targeted step or spawn login role if credentials are required'
      ),
    };
  };
}
