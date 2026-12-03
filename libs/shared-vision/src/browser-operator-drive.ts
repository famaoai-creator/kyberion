/** Drive-policy helpers and pause copy for browser-operator jobs. */
import {
  isHumanActuationExpired,
  observationSatisfiesResumeCheck as sharedObservationSatisfiesResumeCheck,
} from '@agent/core/contracts/human-actuation';
import type { BrowserBridgeControlStep } from './browser-bridge-mailbox.js';
import type {
  BrowserOperatorJob,
  BrowserOperatorJobStatus,
} from './browser-operator-delegation-types.js';

export const BROWSER_OPERATOR_MFA_RESUME_CHECK = 'passkey or MFA completed';
/** Canonical resume_check written when drive pauses on a CAPTCHA challenge (BR-P4-03). */
export const BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK = 'captcha solved';

const CAPTCHA_RESUME_OBSERVATION_ALIASES = [
  'captcha solved',
  'captcha cleared',
  'captcha completed',
  'solved',
  'done',
  'cleared',
  'captcha完了',
  '認証完了',
  '画像認証完了',
] as const;

const MFA_RESUME_OBSERVATION_ALIASES = [
  'passkey or mfa completed',
  'passkey completed',
  'mfa completed',
  'webauthn completed',
  'done',
  'パスキー完了',
  '認証完了',
  'mfa完了',
] as const;

/**
 * Browser-operator resume check — thin wrapper over the shared XC-01 helper
 * with MFA/CAPTCHA aliases. Do not reimplement matching here.
 */
export function observationSatisfiesResumeCheck(observation: string, resumeCheck: string): boolean {
  const aliases = /passkey|mfa|webauthn|パスキー/i.test(resumeCheck)
    ? MFA_RESUME_OBSERVATION_ALIASES
    : /captcha|画像認証|ロボット/i.test(resumeCheck)
      ? CAPTCHA_RESUME_OBSERVATION_ALIASES
      : [];
  return sharedObservationSatisfiesResumeCheck(observation, resumeCheck, aliases);
}

export function buildBrowserOperatorHandoffResumeCommand(
  jobId: string,
  observation: string = BROWSER_OPERATOR_MFA_RESUME_CHECK,
  options: { verify?: boolean } = {}
): string {
  const safeObs = observation.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const verify = options.verify ? ' --verify' : '';
  return `pnpm kyberion browser delegate handoff resume ${jobId} --observation "${safeObs}"${verify}`;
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
    | 'mfa_in_progress'
    | 'need_host_permission'
    | 'captcha'
    | 'approval'
    | 'question'
    | 'confirm'
    | 'other';
}

/**
 * Number the next step continues at (BR-P4-08): the persisted cursor already
 * counts every completed step (this run's included), so a resumed drive keeps
 * numbering instead of restarting at 1. Without a cursor, the run's own count.
 */
export function driveNextStepNumber(job: BrowserOperatorJob, stepCount: number): number {
  return (job.drive_cursor?.steps_run_total ?? stepCount) + 1;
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
        : /captcha_challenge/i.test(input.detail)
          ? 'captcha'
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
        : kind === 'captcha'
          ? BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK
          : input.detail.slice(0, 80));
  const detailJa =
    kind === 'mfa_in_progress'
      ? 'パスキー／MFA の OS ダイアログを完了してから handoff resume してください（自動入力しません）。'
      : kind === 'need_host_permission'
        ? 'Side Panel の「このタブを接続」でこの origin を一度許可してから再開してください。'
        : kind === 'captcha'
          ? 'ブラウザ上で CAPTCHA（画像認証）を人が解いてから handoff resume してください（自動では解きません）。'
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
    agent_resume: buildBrowserOperatorHandoffResumeCommand(input.job_id, resumeCheck, {
      verify: kind === 'mfa_in_progress' || kind === 'captcha',
    }),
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

export type DriveSnapshot = {
  title?: string;
  text?: string;
  url?: string;
  elements?: Array<{
    ref?: string;
    role?: string;
    name?: string;
    text?: string;
    type?: string;
    value?: string;
  }>;
};

export function readDriveSnapshot(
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

const CAPTCHA_PHRASE_PATTERN =
  /i['’]?m\s+not\s+a\s+robot|not\s+a\s+robot|verify\s+(?:that\s+)?you(?:['’]re|\s+are)\s+(?:a\s+)?human|are\s+you\s+a\s+robot|human\s+verification|ロボットではありません|ロボットでない|画像認証|画像に表示されている(?:文字|数字)|表示されている文字を入力/i;
const CAPTCHA_WIDGET_PATTERN = /re-?captcha|h-?captcha|turnstile|captcha/i;
/** Footer / policy copy ("protected by reCAPTCHA") is not a challenge. */
const CAPTCHA_BOILERPLATE_PATTERN =
  /protected\s+by|privacy|terms|利用規約|プライバシー|ポリシー|this\s+site\s+is/i;
const CLOUDFLARE_INTERSTITIAL_TITLE = /just\s+a\s+moment|attention\s+required|ちょっと待って/i;
const CLOUDFLARE_INTERSTITIAL_TEXT =
  /cloudflare|checking\s+(?:if\s+the\s+site\s+connection\s+is\s+secure|your\s+browser)|verify\s+you\s+are\s+human/i;

/**
 * CAPTCHA heuristics over a drive snapshot (BR-P4-03). A hit means a human
 * challenge is on screen — the drive must pause (`kind: captcha`), never try to
 * solve it. Conservative on purpose: a bare "reCAPTCHA" mention in boilerplate
 * or a link does NOT count; a challenge phrase, a Cloudflare interstitial, or
 * a non-link widget/field labelled captcha does.
 */
export function detectCaptchaChallenge(snapshot: DriveSnapshot | undefined): {
  active: boolean;
  signal: string;
  detail: string;
} {
  const none = { active: false, signal: '', detail: '' };
  if (!snapshot) return none;
  const title = String(snapshot.title ?? '');
  const text = String(snapshot.text ?? '');
  const hit = (signal: string) => ({
    active: true,
    signal,
    detail: `captcha_challenge (${signal}): solve the CAPTCHA in the browser, then resume`,
  });
  if (CLOUDFLARE_INTERSTITIAL_TITLE.test(title) && CLOUDFLARE_INTERSTITIAL_TEXT.test(text)) {
    return hit('cloudflare_interstitial');
  }
  const els = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  for (const el of els) {
    const label = `${el.name ?? ''} ${el.text ?? ''}`;
    if (CAPTCHA_PHRASE_PATTERN.test(label)) return hit('challenge_phrase');
    const widgetLabel = `${label} ${el.type ?? ''}`;
    if (
      CAPTCHA_WIDGET_PATTERN.test(widgetLabel) &&
      el.role !== 'link' &&
      el.role !== 'heading' &&
      !CAPTCHA_BOILERPLATE_PATTERN.test(label)
    ) {
      return hit('widget');
    }
  }
  if (CAPTCHA_PHRASE_PATTERN.test(`${title}\n${text}`)) return hit('challenge_phrase');
  return none;
}

/**
 * Optional `handoff resume --verify` check (BR-P4-06): does a fresh snapshot
 * agree that the human gate is cleared? Only gates a snapshot can speak to are
 * checked — a CAPTCHA still on screen, a passkey/MFA prompt still shown. Any
 * other kind reports `checked: false` and never blocks the resume.
 */
export function verifyBrowserOperatorResumeSnapshot(
  kind: string,
  snapshot: DriveSnapshot | undefined
): { ok: boolean; checked: boolean; detail: string } {
  if (kind !== 'captcha' && kind !== 'mfa') {
    return { ok: true, checked: false, detail: `no snapshot check exists for kind "${kind}"` };
  }
  if (!snapshot) {
    return { ok: false, checked: true, detail: 'verify snapshot returned no page snapshot' };
  }
  if (kind === 'captcha') {
    const captcha = detectCaptchaChallenge(snapshot);
    return captcha.active
      ? { ok: false, checked: true, detail: `CAPTCHA still on screen (${captcha.signal})` }
      : { ok: true, checked: true, detail: 'no CAPTCHA challenge on the page' };
  }
  return hasPasskeyOrMfaChallenge(snapshot)
    ? { ok: false, checked: true, detail: 'a passkey / MFA prompt is still on the page' }
    : { ok: true, checked: true, detail: 'no passkey / MFA prompt on the page' };
}

/** Confirm-content keys that describe the gated step itself, not the page. */
const CONFIRM_NON_PAGE_KEYS = new Set(['step_op', 'step_hash', 'snapshot_fields']);

function normalizeForSnapshotMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/(\d),(?=\d{3})/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Fields of a confirm's content that can be checked against the page: the keys
 * named in `content.snapshot_fields`, else every scalar (string / number) key
 * except the step binding. Values only; never nested objects.
 */
export function confirmSnapshotFields(content: Record<string, unknown>): string[] {
  const named = content.snapshot_fields;
  const keys = Array.isArray(named)
    ? named.filter((key): key is string => typeof key === 'string')
    : Object.keys(content).filter((key) => !CONFIRM_NON_PAGE_KEYS.has(key));
  return keys.filter((key) => {
    const value = content[key];
    return (
      !CONFIRM_NON_PAGE_KEYS.has(key) &&
      ((typeof value === 'string' && value.trim().length > 0) ||
        (typeof value === 'number' && Number.isFinite(value)))
    );
  });
}

/**
 * BR-P2-03 (TOCTOU): at confirm time the page must still show what the human
 * approved. Every checkable field of the confirmed content must appear in a
 * fresh snapshot (title, text, element names / text / values; case, spacing and
 * thousands separators ignored). Fail-closed: no snapshot, a mismatch, or
 * nothing checkable all refuse. The detail names field keys only — never values.
 */
export function verifyBrowserOperatorConfirmSnapshot(
  content: Record<string, unknown>,
  snapshot: DriveSnapshot | undefined
): { ok: boolean; checked: boolean; detail: string; mismatched?: string[] } {
  const fields = confirmSnapshotFields(content);
  if (fields.length === 0) {
    return {
      ok: false,
      checked: false,
      detail: 'nothing in the confirmed content can be checked against the page (no scalar fields)',
    };
  }
  if (!snapshot) {
    return { ok: false, checked: true, detail: 'verify snapshot returned no page snapshot' };
  }
  const haystack = normalizeForSnapshotMatch(
    [
      snapshot.title,
      snapshot.text,
      ...(Array.isArray(snapshot.elements)
        ? snapshot.elements.flatMap((el) => [el.name, el.text, el.value])
        : []),
    ]
      .filter((part): part is string => typeof part === 'string')
      .join('\n')
  );
  const mismatched = fields.filter(
    (key) => !haystack.includes(normalizeForSnapshotMatch(String(content[key])))
  );
  return mismatched.length === 0
    ? { ok: true, checked: true, detail: `page still shows ${fields.length} confirmed field(s)` }
    : {
        ok: false,
        checked: true,
        detail: `page no longer shows confirmed field(s): ${mismatched.join(', ')}`,
        mismatched,
      };
}

// ---------------------------------------------------------------------------
// Recheck guard (BR-P5-01..03) — observe-only re-run of a finished brief
// ---------------------------------------------------------------------------

/**
 * Ops a recheck may enqueue. Deliberately a fixed local list (not derived from
 * session policy) so widening a session can never widen a recheck.
 */
export const BROWSER_OPERATOR_RECHECK_ALLOWED_OPS: ReadonlySet<string> = new Set([
  'snapshot',
  'screenshot',
  'extract_text_ref',
  'list_tabs',
]);

const RECHECK_FORBIDDEN_GOAL_PATTERN =
  /log\s*in|sign\s*in|password|credential|passkey|confirm|purchase|checkout|check\s*out|submit|ログイン|サインイン|パスワード|認証情報|確定|購入|決済|送信/i;

/** Hard refuse: a recheck never logs in, uses credentials, or confirms anything. */
export function assertBrowserOperatorRecheckStep(step: Pick<BrowserBridgeControlStep, 'op'>): void {
  if (!BROWSER_OPERATOR_RECHECK_ALLOWED_OPS.has(step.op)) {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] recheck is observe-only; step op "${step.op}" is not allowed`
    );
  }
}

/** Hard refuse of source jobs that touched login / credentials / confirm. */
export function assertBrowserOperatorRecheckSource(job: BrowserOperatorJob): void {
  if (job.status !== 'done') {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] source job ${job.job_id} is ${job.status}; only a done job can be rechecked`
    );
  }
  if (job.brief.risk_ceiling !== 'observe') {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] source brief must declare risk_ceiling "observe"`
    );
  }
  if (job.credential_uses.length > 0) {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] source job used credentials; recheck never uses credentials`
    );
  }
  if (job.pending_confirm) {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] source job has a confirm gate; recheck never confirms`
    );
  }
  if (job.role_history.some((lease) => lease.role === 'login' || lease.role === 'checkout')) {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] source job spawned a login/checkout role; recheck is browser-role only`
    );
  }
  if (RECHECK_FORBIDDEN_GOAL_PATTERN.test(job.brief.goal)) {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_REFUSED] source goal mentions login/credential/confirm; recheck is observe-only`
    );
  }
}

/** Side Panel handoff copy for a job that is awaiting human actuation (BR-P4-04). */
export function buildBrowserOperatorHandoffNotify(job: BrowserOperatorJob): {
  title: string;
  body: string;
  resume_command: string;
} | null {
  const pause = job.human_actuation;
  if (job.status !== 'awaiting_human_actuation' || !pause || pause.resumed_at) return null;
  const resume_command =
    pause.resume_command ??
    buildBrowserOperatorHandoffResumeCommand(job.job_id, pause.resume_check, {
      verify: pause.kind === 'mfa' || pause.kind === 'captcha',
    });
  const title =
    pause.kind === 'captcha'
      ? 'CAPTCHA の解決待ち'
      : pause.kind === 'mfa'
        ? 'パスキー／MFA の完了待ち'
        : pause.kind === 'host_permission'
          ? 'サイト接続の許可待ち'
          : pause.kind === 'approval'
            ? '高リスク操作の承認待ち'
            : '人の操作待ち';
  return { title, body: pause.reason, resume_command };
}

/** True when the pause carries `expires_at` that has passed and it was never resumed (BR-P4-07). */
export function isBrowserOperatorHumanActuationStale(
  job: Pick<BrowserOperatorJob, 'status' | 'human_actuation'>,
  now: Date = new Date()
): boolean {
  const pause = job.human_actuation;
  if (job.status !== 'awaiting_human_actuation' || !pause || pause.resumed_at) return false;
  return isHumanActuationExpired(pause, now);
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
        step: {
          step_id: `drive-snapshot-${driveNextStepNumber(job, step_count)}`,
          op: 'snapshot',
        },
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
        step: {
          step_id: `drive-snapshot-${driveNextStepNumber(job, step_count)}`,
          op: 'snapshot',
        },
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
            step_id: `drive-click-login-${driveNextStepNumber(job, step_count)}`,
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
