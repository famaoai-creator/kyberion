/**
 * Browser-operator Muse-flow delegation surface.
 *
 * Planner writes a self-contained brief. browser-operator binds a BCS session
 * and returns only structured reports. Nested roles spawn on demand:
 *   - login: sole credential-path holder (JIT sealed fill, no planner echo)
 *   - checkout: content-hash confirm gate only (no credential path)
 * Human CAPTCHA / external-app steps are `awaiting_human_actuation`, not failure.
 *
 * Storage: active/shared/runtime/browser-control/delegations/<BOD-*.json>
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  createHumanActuationPause,
  isHumanActuationExpired,
  type HumanActuationKind,
} from '@agent/core/contracts/human-actuation';
import { HIGH_RISK_OPERATIONS } from '@agent/core/browser/browser-extension-bridge';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { withLockSync } from '@agent/core/foundation/lock-utils';
import { resolveStandingGrant } from '@agent/core/governance/grant-resolver';
import { sweepSecretSideChannel } from '@agent/core/secret/secret-side-channel';
import { createGateNotice } from '@agent/core/surface/gate-notice';
import { clearOperatorGate, recordOperatorGate } from '@agent/core/surface/operator-gate-store';
import { computeApprovalPayloadHash } from '@agent/core/governance/approval-presentation';
import {
  createApprovalRequest,
  type ApprovalRequestRecord,
} from '@agent/core/governance/approval-store';
import {
  isApprovalRequestExpired,
  loadApprovalRequest,
} from '@agent/core/governance/approval-store-reader';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
} from '@agent/core/secure-io';
import { sweepBrowserControlFillSecrets } from './browser-bridge-mailbox.js';
import { hashControlStep, loadBrowserControlSession } from './browser-control-sessions.js';
import {
  type BrowserSiteCredentialGrantOptions,
  checkBrowserSiteCredentialJobUse,
  checkBrowserSiteCredentialTenantUse,
  loadBrowserSiteCredentialPublic,
  recordBrowserSiteCredentialAudit,
  withBrowserSiteCredentialMaterialAsync,
} from './browser-site-credentials.js';
import {
  BROWSER_OPERATOR_BRIEF_VERSION,
  BROWSER_OPERATOR_DELEGATION_ROOT,
  BROWSER_OPERATOR_SPECIALIST_ID,
  BROWSER_OPERATOR_BRIEF_FIELDS,
  BROWSER_OPERATOR_BRIEF_MAX_STEPS_LIMIT,
  BROWSER_OPERATOR_BRIEF_TIMEOUT_SEC_LIMIT,
  type BrowserOperatorBrief,
  type BrowserOperatorDriveCursor,
  type BrowserOperatorHealthEvent,
  type BrowserOperatorJob,
  type BrowserOperatorJobStatus,
  type BrowserOperatorQuestion,
  type BrowserOperatorRecheckAuthority,
  type BrowserOperatorRecheckSuspension,
  type BrowserOperatorReport,
  type BrowserOperatorRoleId,
  type BrowserOperatorRoleLease,
} from './browser-operator-delegation-types.js';

export * from './browser-operator-delegation-types.js';

export {
  assertBrowserOperatorRecheckSource,
  assertBrowserOperatorRecheckStep,
  BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
  BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS,
  BROWSER_OPERATOR_DRIVE_DEFAULT_TIMEOUT_MS,
  BROWSER_OPERATOR_MFA_RESUME_CHECK,
  BROWSER_OPERATOR_RECHECK_ALLOWED_OPS,
  buildBrowserOperatorHandoffNotify,
  buildBrowserOperatorHandoffResumeCommand,
  createLoginAwareDrivePolicy,
  createObserveDrivePolicy,
  describeBrowserOperatorPause,
  detectCaptchaChallenge,
  detectMfaInProgress,
  detectNeedHostPermission,
  driveNextStepNumber,
  readDriveSnapshot,
  findLoginAffordanceRef,
  hasLoginForm,
  hasPasskeyOrMfaChallenge,
  inferLoggedInFromSnapshot,
  isBrowserOperatorHumanActuationStale,
  observationSatisfiesResumeCheck,
  confirmSnapshotFields,
  verifyBrowserOperatorConfirmSnapshot,
  verifyBrowserOperatorResumeSnapshot,
  type BrowserOperatorDriveAdapters,
  type BrowserOperatorDriveDecision,
  type BrowserOperatorDrivePaused,
  type BrowserOperatorDriveReport,
  type BrowserOperatorDriveStepResult,
} from './browser-operator-drive.js';

import {
  assertBrowserOperatorRecheckSource,
  BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
  BROWSER_OPERATOR_MFA_RESUME_CHECK,
  buildBrowserOperatorHandoffResumeCommand,
  describeBrowserOperatorPause,
  detectCaptchaChallenge,
  detectMfaInProgress,
  detectNeedHostPermission,
  hasLoginForm,
  hasPasskeyOrMfaChallenge,
  inferLoggedInFromSnapshot,
  isBrowserOperatorHumanActuationStale,
  observationSatisfiesResumeCheck,
  readDriveSnapshot,
  type BrowserOperatorDriveAdapters,
  type BrowserOperatorDriveReport,
  type BrowserOperatorDriveStepResult,
  type DriveSnapshot,
} from './browser-operator-drive.js';

import {
  parseBriefBudget,
  resolveBrowserOperatorMaxSteps,
} from './browser-operator-brief-budget.js';
import {
  diffBrowserOperatorRecheckReports,
  type BrowserOperatorRecheckChange,
} from './browser-operator-recheck-diff.js';

export { resolveBrowserOperatorMaxSteps, diffBrowserOperatorRecheckReports };
export type { BrowserOperatorRecheckChange };

const JOB_ID_PATTERN = /^BOD-[0-9a-f-]{36}$/u;
const SECRET_KEY_PATTERN =
  /pass(word)?|secret|token|otp|credential|api[_-]?key|private[_-]?key|cookie|authorization/i;

function jobPath(jobId: string): string {
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] malformed job_id`);
  }
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(path.posix.join(BROWSER_OPERATOR_DELEGATION_ROOT, `${jobId}.json`)),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

function ensureDelegationRoot(): string {
  const dir = pathResolver.rootResolve(BROWSER_OPERATOR_DELEGATION_ROOT);
  safeMkdir(dir);
  return dir;
}

function assertNoSecretMaterial(label: string, value: unknown, trail: string[] = []): void {
  if (value == null) return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertNoSecretMaterial(label, entry, [...trail, String(index)])
    );
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(key)) {
        throw new Error(
          `[BROWSER_OPERATOR_SECRET_FORBIDDEN] ${label} must not carry secret-named key "${key}"` +
            (trail.length ? ` at ${trail.join('.')}` : '')
        );
      }
      assertNoSecretMaterial(label, child, [...trail, key]);
    }
    return;
  }
}

function normalizeOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`[BROWSER_OPERATOR_INVALID] allowed_origins entry is not a URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`[BROWSER_OPERATOR_INVALID] allowed_origins must be http(s): ${raw}`);
  }
  return `${url.protocol}//${url.host}`;
}

export function validateBrowserOperatorBrief(input: unknown): BrowserOperatorBrief {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] brief must be an object`);
  }
  assertNoSecretMaterial('brief', input);
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(BROWSER_OPERATOR_BRIEF_FIELDS as readonly string[]).includes(key)) {
      throw new Error(`[BROWSER_OPERATOR_INVALID] brief has unknown field "${key}"`);
    }
  }
  if (raw.version !== BROWSER_OPERATOR_BRIEF_VERSION) {
    throw new Error(
      `[BROWSER_OPERATOR_INVALID] brief.version must be ${BROWSER_OPERATOR_BRIEF_VERSION}`
    );
  }
  const goal = typeof raw.goal === 'string' ? raw.goal.trim() : '';
  if (!goal) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] brief.goal is required`);
  }
  const constraints = Array.isArray(raw.constraints)
    ? raw.constraints.map((entry) => String(entry).trim()).filter(Boolean)
    : [];
  const stopConditions = Array.isArray(raw.stop_conditions)
    ? raw.stop_conditions.map((entry) => String(entry).trim()).filter(Boolean)
    : [];
  const reportFields = Array.isArray(raw.report_fields)
    ? raw.report_fields.map((entry) => String(entry).trim()).filter(Boolean)
    : [];
  const allowedOrigins = Array.isArray(raw.allowed_origins)
    ? raw.allowed_origins.map((entry) => normalizeOrigin(String(entry)))
    : [];
  if (allowedOrigins.length === 0) {
    throw new Error(
      `[BROWSER_OPERATOR_INVALID] brief.allowed_origins must list at least one origin`
    );
  }
  if (stopConditions.length === 0) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] brief.stop_conditions must list at least one stop`);
  }
  const riskCeiling =
    raw.risk_ceiling === undefined
      ? undefined
      : raw.risk_ceiling === 'observe' || raw.risk_ceiling === 'low'
        ? raw.risk_ceiling
        : (() => {
            throw new Error(`[BROWSER_OPERATOR_INVALID] brief.risk_ceiling must be observe|low`);
          })();
  const maxSteps = parseBriefBudget(raw.max_steps, 'max_steps', {
    integer: true,
    limit: BROWSER_OPERATOR_BRIEF_MAX_STEPS_LIMIT,
  });
  const timeoutSec = parseBriefBudget(raw.timeout_sec, 'timeout_sec', {
    integer: false,
    limit: BROWSER_OPERATOR_BRIEF_TIMEOUT_SEC_LIMIT,
  });
  const notes =
    raw.notes === undefined
      ? undefined
      : typeof raw.notes === 'string'
        ? raw.notes.trim()
        : (() => {
            throw new Error(`[BROWSER_OPERATOR_INVALID] brief.notes must be a string`);
          })();

  return {
    version: BROWSER_OPERATOR_BRIEF_VERSION,
    goal,
    constraints,
    stop_conditions: stopConditions,
    allowed_origins: [...new Set(allowedOrigins)],
    ...(riskCeiling ? { risk_ceiling: riskCeiling } : {}),
    report_fields: reportFields,
    ...(notes ? { notes } : {}),
    ...(maxSteps !== undefined ? { max_steps: maxSteps } : {}),
    ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
  };
}

function saveJob(job: BrowserOperatorJob): BrowserOperatorJob {
  ensureDelegationRoot();
  writeJson(jobPath(job.job_id), job);
  return job;
}

export function loadBrowserOperatorJob(jobId: string): BrowserOperatorJob | null {
  const record = readJsonIfPresent<BrowserOperatorJob>(jobPath(jobId));
  if (!record || record.job_id !== jobId) return null;
  return normalizeJob(record);
}

export function listBrowserOperatorJobs(): BrowserOperatorJob[] {
  const dir = pathResolver.rootResolve(BROWSER_OPERATOR_DELEGATION_ROOT);
  if (!safeExistsSync(dir)) return [];
  return safeReaddir(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJsonIfPresent<BrowserOperatorJob>(path.join(dir, name)))
    .filter((record): record is BrowserOperatorJob => Boolean(record))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * The open (non-terminal) browser-operator job bound to a control session, or
 * `null`. When several are bound, the most recently updated wins.
 */
export function findActiveBrowserOperatorJobForSession(
  sessionId: string
): BrowserOperatorJob | null {
  const open = listBrowserOperatorJobs()
    .map(normalizeJob)
    .filter((job) => job.session_id === sessionId && !TERMINAL.has(job.status));
  if (open.length === 0) return null;
  return open.reduce((latest, job) => (job.updated_at > latest.updated_at ? job : latest));
}

export function submitBrowserOperatorJob(input: {
  brief: unknown;
  requested_by: { actor_id: string; mission_id?: string };
  now?: Date;
}): BrowserOperatorJob {
  const now = (input.now ?? new Date()).toISOString();
  const brief = validateBrowserOperatorBrief(input.brief);
  const browserLease: BrowserOperatorRoleLease = {
    role: 'browser',
    spawned_at: now,
    can_use_credentials: false,
    can_propose_confirm: false,
  };
  const job: BrowserOperatorJob = {
    job_id: `BOD-${randomUUID()}`,
    specialist_id: BROWSER_OPERATOR_SPECIALIST_ID,
    status: 'queued',
    brief,
    created_at: now,
    updated_at: now,
    requested_by: input.requested_by,
    active_role: 'browser',
    role_history: [browserLease],
    questions: [],
    reports: [],
    credential_uses: [],
    health: [],
  };
  return saveJob(job);
}

const TERMINAL = new Set<BrowserOperatorJobStatus>(['done', 'blocked', 'cancelled']);
/** Same declared channel as `BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL` (literal for the approval-channel gate). */
export const BROWSER_OPERATOR_CONFIRM_CHANNEL = 'browser-operator-confirm';

function requireOpenJob(jobId: string): BrowserOperatorJob {
  const job = loadBrowserOperatorJob(jobId);
  if (!job) {
    throw new Error(`[BROWSER_OPERATOR_NOT_FOUND] job ${jobId} not found`);
  }
  if (TERMINAL.has(job.status)) {
    throw new Error(`[BROWSER_OPERATOR_TERMINAL] job ${jobId} is already ${job.status}`);
  }
  return normalizeJob(job);
}

/** Older Phase 1A jobs lack Muse fields — fill defaults on read. */
function normalizeJob(job: BrowserOperatorJob): BrowserOperatorJob {
  if (!job.active_role) job.active_role = 'browser';
  if (!job.role_history) {
    job.role_history = [
      {
        role: 'browser',
        spawned_at: job.created_at,
        can_use_credentials: false,
        can_propose_confirm: false,
      },
    ];
  }
  if (!job.credential_uses) job.credential_uses = [];
  if (!job.health) job.health = [];
  if (job.human_actuation && !job.human_actuation.kind) {
    job.human_actuation.kind = 'other';
  }
  return job;
}

function currentLease(job: BrowserOperatorJob): BrowserOperatorRoleLease {
  const lease = [...job.role_history].reverse().find((entry) => entry.role === job.active_role);
  if (!lease) {
    throw new Error(`[BROWSER_OPERATOR_ROLE] missing lease for ${job.active_role}`);
  }
  return lease;
}

function appendHealth(
  job: BrowserOperatorJob,
  outcome: BrowserOperatorHealthEvent['outcome'],
  reason?: string,
  now?: string
): void {
  const origin = job.brief.allowed_origins[0] ?? 'unknown';
  job.health.push({
    origin,
    outcome,
    ...(reason ? { reason } : {}),
    at: now ?? new Date().toISOString(),
  });
}

export function bindBrowserOperatorSession(input: {
  job_id: string;
  session_id: string;
  now?: Date;
}): BrowserOperatorJob {
  const job = requireOpenJob(input.job_id);
  const session = loadBrowserControlSession(input.session_id);
  if (!session) {
    throw new Error(`[BROWSER_OPERATOR_SESSION] session ${input.session_id} not found`);
  }
  if (session.status !== 'active') {
    throw new Error(
      `[BROWSER_OPERATOR_SESSION] session ${input.session_id} is ${session.status}, not active`
    );
  }
  if (!job.brief.allowed_origins.includes(session.origin)) {
    throw new Error(
      `[BROWSER_OPERATOR_ORIGIN] session origin ${session.origin} is outside brief.allowed_origins`
    );
  }
  if (job.brief.risk_ceiling === 'observe' && session.risk_ceiling !== 'observe') {
    throw new Error(
      `[BROWSER_OPERATOR_CEILING] brief requires observe ceiling; session is ${session.risk_ceiling}`
    );
  }
  const now = (input.now ?? new Date()).toISOString();
  job.session_id = session.session_id;
  if (job.status === 'queued') job.status = 'running';
  job.updated_at = now;
  return saveJob(job);
}

export function spawnBrowserOperatorRole(input: {
  job_id: string;
  role: Exclude<BrowserOperatorRoleId, 'browser'>;
  now?: Date;
}): BrowserOperatorJob {
  const job = requireOpenJob(input.job_id);
  if (!job.session_id) {
    throw new Error(`[BROWSER_OPERATOR_ROLE] bind a BCS session before spawning ${input.role}`);
  }
  if (job.status === 'question' || job.status === 'awaiting_human_actuation') {
    throw new Error(
      `[BROWSER_OPERATOR_ROLE] cannot spawn ${input.role} while status is ${job.status}`
    );
  }
  const now = (input.now ?? new Date()).toISOString();
  const lease: BrowserOperatorRoleLease = {
    role: input.role,
    spawned_at: now,
    can_use_credentials: input.role === 'login',
    can_propose_confirm: input.role === 'checkout',
  };
  job.active_role = input.role;
  job.role_history.push(lease);
  if (job.status !== 'awaiting_confirm') job.status = 'running';
  job.updated_at = now;
  return saveJob(job);
}

export function releaseBrowserOperatorRole(input: {
  job_id: string;
  now?: Date;
}): BrowserOperatorJob {
  const job = requireOpenJob(input.job_id);
  const now = (input.now ?? new Date()).toISOString();
  job.active_role = 'browser';
  if (
    job.status !== 'awaiting_confirm' &&
    job.status !== 'awaiting_human_actuation' &&
    job.status !== 'question'
  ) {
    job.status = job.session_id ? 'running' : 'queued';
  }
  job.updated_at = now;
  return saveJob(job);
}

export function askBrowserOperatorQuestion(input: {
  job_id: string;
  text: string;
  now?: Date;
}): BrowserOperatorJob {
  const text = input.text.trim();
  if (!text) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] question text is required`);
  }
  const job = requireOpenJob(input.job_id);
  const now = (input.now ?? new Date()).toISOString();
  const question: BrowserOperatorQuestion = {
    question_id: `BOQ-${randomUUID()}`,
    text,
    asked_at: now,
  };
  job.questions.push(question);
  job.status = 'question';
  job.updated_at = now;
  job.reports.push({
    status: 'question',
    summary: text,
    reported_at: now,
    question_id: question.question_id,
  });
  return saveJob(job);
}

export function answerBrowserOperatorQuestion(input: {
  job_id: string;
  question_id: string;
  answer: string;
  now?: Date;
}): BrowserOperatorJob {
  const answer = input.answer.trim();
  if (!answer) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] answer text is required`);
  }
  assertNoSecretMaterial('answer', { answer });
  const job = requireOpenJob(input.job_id);
  const question = job.questions.find((entry) => entry.question_id === input.question_id);
  if (!question) {
    throw new Error(
      `[BROWSER_OPERATOR_NOT_FOUND] question ${input.question_id} not found on ${input.job_id}`
    );
  }
  if (question.answer !== undefined) {
    throw new Error(`[BROWSER_OPERATOR_TERMINAL] question ${input.question_id} already answered`);
  }
  const now = (input.now ?? new Date()).toISOString();
  question.answer = answer;
  question.answered_at = now;
  job.status = job.session_id ? 'running' : 'queued';
  job.updated_at = now;
  return saveJob(job);
}

export function reportBrowserOperatorJob(input: {
  job_id: string;
  status: 'done' | 'blocked';
  summary: string;
  fields?: Record<string, unknown>;
  blocked_reason?: string;
  evidence_refs?: string[];
  now?: Date;
}): BrowserOperatorJob {
  const summary = input.summary.trim();
  if (!summary) {
    throw new Error(`[BROWSER_OPERATOR_INVALID] report summary is required`);
  }
  if (input.fields) assertNoSecretMaterial('report.fields', input.fields);
  const job = requireOpenJob(input.job_id);
  if (input.status === 'done') {
    for (const field of job.brief.report_fields) {
      if (!input.fields || !(field in input.fields)) {
        throw new Error(
          `[BROWSER_OPERATOR_REPORT] done report missing required field "${field}" from brief.report_fields`
        );
      }
    }
  }
  if (input.status === 'blocked' && !String(input.blocked_reason ?? '').trim()) {
    throw new Error(`[BROWSER_OPERATOR_REPORT] blocked report requires blocked_reason`);
  }
  const now = (input.now ?? new Date()).toISOString();
  const report: BrowserOperatorReport = {
    status: input.status,
    summary,
    reported_at: now,
    ...(input.fields ? { fields: input.fields } : {}),
    ...(input.blocked_reason ? { blocked_reason: input.blocked_reason.trim() } : {}),
    ...(input.evidence_refs?.length ? { evidence_refs: input.evidence_refs } : {}),
  };
  job.reports.push(report);
  job.final_report = report;
  job.status = input.status;
  appendHealth(job, input.status, input.blocked_reason, now);
  job.updated_at = now;
  return saveJob(job);
}

export function cancelBrowserOperatorJob(input: {
  job_id: string;
  now?: Date;
}): BrowserOperatorJob {
  const job = requireOpenJob(input.job_id);
  const cancelledAt = input.now ?? new Date();
  const now = cancelledAt.toISOString();
  const pauseKind = job.human_actuation?.kind;
  job.status = 'cancelled';
  appendHealth(job, 'cancelled', undefined, now);
  job.updated_at = now;
  const saved = saveJob(job);
  if (pauseKind) {
    try {
      clearOperatorGate(`gate-${input.job_id}-${pauseKind}`, cancelledAt);
    } catch {
      // Advisory ledger only.
    }
  }
  return saved;
}

/** A job confirm authorizes one gated step for this long unless the caller says otherwise. */
export const BROWSER_OPERATOR_CONFIRM_DEFAULT_TTL_MS = 15 * 60_000;

export function proposeBrowserOperatorConfirm(input: {
  job_id: string;
  content: Record<string, unknown>;
  /**
   * The gated step this confirm authorizes. Its hash is bound into the
   * confirmed content (`step_hash`), so the human approves exactly this step.
   */
  step?: { op: string; [key: string]: unknown };
  summary?: string;
  /** Lifetime of the confirm, applied or not (default 15 min). */
  ttl_ms?: number;
  now?: Date;
  createApproval?: (args: {
    content_hash: string;
    content: Record<string, unknown>;
    job: BrowserOperatorJob;
  }) => { approval_request_id: string };
}): { job: BrowserOperatorJob; content_hash: string; approval_request_id: string } {
  if (input.step && !HIGH_RISK_OPERATIONS.has(input.step.op as never)) {
    throw new Error(
      `[BROWSER_OPERATOR_CONFIRM] step op ${input.step.op} is not a gated (high-risk) op; no confirm needed`
    );
  }
  const content: Record<string, unknown> = input.step
    ? { ...input.content, step_op: input.step.op, step_hash: hashControlStep(input.step) }
    : input.content;
  assertNoSecretMaterial('confirm.content', content);
  const job = requireOpenJob(input.job_id);
  const lease = currentLease(job);
  if (!lease.can_propose_confirm || job.active_role !== 'checkout') {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] only the checkout role may propose confirm`);
  }
  if (!job.session_id) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] session required before confirm`);
  }
  const content_hash = computeApprovalPayloadHash(content);
  const created =
    input.createApproval?.({ content_hash, content, job }) ??
    (() => {
      const record = createApprovalRequest('mission_controller', {
        channel: BROWSER_OPERATOR_CONFIRM_CHANNEL,
        threadTs: `browser-confirm-${job.job_id}`,
        correlationId: `browser-operator-confirm:${job.job_id}:${content_hash.slice(0, 16)}`,
        requestedBy: job.requested_by.actor_id,
        kind: 'mission_gate',
        draft: {
          title: `Browser confirm: ${job.brief.goal}`,
          summary:
            input.summary?.trim() ||
            `Confirm irreversible browser action for ${job.brief.allowed_origins.join(', ')}`,
          details: JSON.stringify(content, null, 2),
          severity: 'high',
        },
        requestedByContext: {
          surface: 'terminal',
          actorId: job.requested_by.actor_id,
          actorRole: 'browser-operator-checkout',
        },
        justification: {
          reason: 'Checkout role proposed a content-bound irreversible confirm.',
          impactSummary: `Content hash ${content_hash}`,
        },
        accountability: {
          finalDecision: 'human_only',
          payloadHash: content_hash,
        },
      });
      return { approval_request_id: record.id };
    })();
  const nowDate = input.now ?? new Date();
  const now = nowDate.toISOString();
  const ttlMs =
    typeof input.ttl_ms === 'number' && Number.isFinite(input.ttl_ms) && input.ttl_ms > 0
      ? input.ttl_ms
      : BROWSER_OPERATOR_CONFIRM_DEFAULT_TTL_MS;
  job.pending_confirm = {
    content_hash,
    content,
    approval_request_id: created.approval_request_id,
    proposed_at: now,
    expires_at: new Date(nowDate.getTime() + ttlMs).toISOString(),
  };
  job.status = 'awaiting_confirm';
  job.updated_at = now;
  job.reports.push({
    status: 'awaiting_confirm',
    summary: input.summary?.trim() || 'Confirm required',
    reported_at: now,
    fields: { content_hash, approval_request_id: created.approval_request_id },
  });
  appendHealth(job, 'awaiting_confirm', undefined, now);
  return {
    job: saveJob(job),
    content_hash,
    approval_request_id: created.approval_request_id,
  };
}

function isConfirmExpired(
  confirm: NonNullable<BrowserOperatorJob['pending_confirm']>,
  now: Date
): boolean {
  if (!confirm.expires_at) return false;
  const expiresMs = Date.parse(confirm.expires_at);
  return Number.isFinite(expiresMs) && expiresMs <= now.getTime();
}

export function applyBrowserOperatorConfirm(input: {
  job_id: string;
  approval_request_id: string;
  now?: Date;
  loadApproval?: (id: string) => ApprovalRequestRecord | null;
  /**
   * BR-P2-03 TOCTOU hook: re-check the page against the confirmed content just
   * before the confirm is applied. A verdict that is not `ok` refuses the apply
   * (`[BROWSER_OPERATOR_CONFIRM_MISMATCH]`), leaving the confirm pending.
   * Omitted = no page re-read (the approved hash alone binds the content).
   */
  verifyConfirm?: (context: { job: BrowserOperatorJob; content: Record<string, unknown> }) => {
    ok: boolean;
    detail: string;
  };
}): BrowserOperatorJob {
  const job = requireOpenJob(input.job_id);
  if (job.status !== 'awaiting_confirm' || !job.pending_confirm) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] job ${input.job_id} is not awaiting confirm`);
  }
  if (job.pending_confirm.approval_request_id !== input.approval_request_id) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] approval id mismatch`);
  }
  if (job.pending_confirm.withdrawn_at) {
    throw new Error(
      `[BROWSER_OPERATOR_CONFIRM_WITHDRAWN] confirm on ${input.job_id} was withdrawn`
    );
  }
  if (isConfirmExpired(job.pending_confirm, input.now ?? new Date())) {
    throw new Error(
      `[BROWSER_OPERATOR_CONFIRM_EXPIRED] confirm on ${input.job_id} expired at ${job.pending_confirm.expires_at}; propose a fresh confirm`
    );
  }
  const record =
    input.loadApproval?.(input.approval_request_id) ??
    loadApprovalRequest(BROWSER_OPERATOR_CONFIRM_CHANNEL, input.approval_request_id);
  if (!record) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] approval ${input.approval_request_id} not found`);
  }
  if (isApprovalRequestExpired(record)) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] approval ${input.approval_request_id} expired`);
  }
  if (record.status !== 'approved') {
    throw new Error(
      `[BROWSER_OPERATOR_CONFIRM] approval ${input.approval_request_id} is ${record.status}`
    );
  }
  const approvedHash = record.accountability?.payloadHash;
  if (!approvedHash || approvedHash !== job.pending_confirm.content_hash) {
    throw new Error(
      `[BROWSER_OPERATOR_CONFIRM] approval payload hash does not match pending content`
    );
  }
  if (input.verifyConfirm) {
    const verdict = input.verifyConfirm({ job, content: job.pending_confirm.content });
    if (!verdict.ok) {
      throw new Error(
        `[BROWSER_OPERATOR_CONFIRM_MISMATCH] confirm on ${input.job_id} was not applied: ${verdict.detail}; ` +
          `the page changed since it was proposed — withdraw and propose a fresh confirm`
      );
    }
  }
  const now = (input.now ?? new Date()).toISOString();
  job.pending_confirm.applied_at = now;
  job.status = 'running';
  job.updated_at = now;
  return saveJob(job);
}

/**
 * Withdraw a confirm before it is consumed (BR-P2-05): a proposed one stops
 * waiting for approval, an applied one stops authorizing its step. The job
 * returns to running/queued; a fresh confirm must be proposed to gate again.
 */
export function withdrawBrowserOperatorConfirm(input: {
  job_id: string;
  now?: Date;
}): BrowserOperatorJob {
  return withLockSync(`browser-operator-confirm-${input.job_id}`, () => {
    const job = requireOpenJob(input.job_id);
    const confirm = job.pending_confirm;
    if (!confirm) {
      throw new Error(`[BROWSER_OPERATOR_CONFIRM] job ${input.job_id} has no confirm to withdraw`);
    }
    if (confirm.consumed_at) {
      throw new Error(
        `[BROWSER_OPERATOR_CONFIRM] confirm on ${input.job_id} was already consumed at ${confirm.consumed_at}`
      );
    }
    if (confirm.withdrawn_at) {
      throw new Error(`[BROWSER_OPERATOR_CONFIRM] confirm on ${input.job_id} is already withdrawn`);
    }
    const now = (input.now ?? new Date()).toISOString();
    confirm.withdrawn_at = now;
    if (job.status === 'awaiting_confirm') job.status = job.session_id ? 'running' : 'queued';
    job.updated_at = now;
    return saveJob(job);
  });
}

/** Why a job's confirm does not authorize `step`; `null` when it does (BR-P2-02). */
export function explainBrowserOperatorStepConfirmGap(
  job: BrowserOperatorJob,
  step: { op: string; [key: string]: unknown },
  now: Date = new Date()
): string | null {
  if (!HIGH_RISK_OPERATIONS.has(step.op as never)) return null;
  const confirm = job.pending_confirm;
  const required = `[BROWSER_OPERATOR_CONFIRM_REQUIRED] gated step ${step.op} on ${job.job_id} needs`;
  if (job.active_role !== 'checkout') {
    return `${required} the checkout role (active role is ${job.active_role})`;
  }
  if (!confirm) return `${required} a confirm bound to this step (confirm propose --step-json)`;
  if (confirm.withdrawn_at) return `${required} a fresh confirm; the previous one was withdrawn`;
  if (confirm.consumed_at) return `${required} a fresh confirm; the previous one was already used`;
  if (!confirm.applied_at)
    return `${required} an approved confirm (approval ${confirm.approval_request_id} is pending)`;
  if (isConfirmExpired(confirm, now)) {
    return `${required} a fresh confirm; the previous one expired at ${confirm.expires_at}`;
  }
  if (confirm.content.step_hash !== hashControlStep(step)) {
    return `${required} a confirm bound to this exact step (the approved one covers a different step)`;
  }
  return null;
}

/**
 * Check the job's confirm covers `step` and spend it (single use, BR-P2-04).
 * Throws the reason from `explainBrowserOperatorStepConfirmGap`. Non-gated ops
 * pass through and spend nothing.
 */
export function consumeBrowserOperatorStepConfirm(input: {
  job_id: string;
  step: { op: string; [key: string]: unknown };
  now?: Date;
}): BrowserOperatorJob {
  return withLockSync(`browser-operator-confirm-${input.job_id}`, () => {
    const job = requireOpenJob(input.job_id);
    const nowDate = input.now ?? new Date();
    const gap = explainBrowserOperatorStepConfirmGap(job, input.step, nowDate);
    if (gap) throw new Error(gap);
    if (!HIGH_RISK_OPERATIONS.has(input.step.op as never) || !job.pending_confirm) return job;
    const now = nowDate.toISOString();
    job.pending_confirm.consumed_at = now;
    job.updated_at = now;
    return saveJob(job);
  });
}

export function requestBrowserOperatorHumanActuation(input: {
  job_id: string;
  reason: string;
  resume_check: string;
  kind?: HumanActuationKind;
  resume_command?: string;
  ttl_ms?: number;
  now?: Date;
}): BrowserOperatorJob {
  return withLockSync(`browser-operator-handoff-${input.job_id}`, () => {
    const reason = input.reason.trim();
    const resume_check = input.resume_check.trim();
    if (!reason || !resume_check) {
      throw new Error(`[BROWSER_OPERATOR_HANDOFF] reason and resume_check are required`);
    }
    const job = requireOpenJob(input.job_id);
    const nowDate = input.now ?? new Date();
    const now = nowDate.toISOString();
    const kind = input.kind ?? 'other';
    const verifySnapshot = kind === 'mfa' || kind === 'captcha';
    const resume_command =
      input.resume_command ??
      buildBrowserOperatorHandoffResumeCommand(input.job_id, resume_check, {
        verify: verifySnapshot,
      });
    job.human_actuation = createHumanActuationPause({
      kind,
      reason,
      resume_check,
      resume_command,
      requested_at: nowDate,
      ttl_ms: input.ttl_ms,
    });
    // Structured gate notice for operator surfaces (banner + CTA, no yank).
    const gateNotice = createGateNotice({
      id: `gate-${job.job_id}-${kind}`,
      kind:
        kind === 'mfa' ? 'mfa' : kind === 'host_permission' ? 'host_permission' : 'human_actuation',
      severity: 'warn',
      title: reason.slice(0, 120),
      source: 'browser-operator',
      cta: { label: 'Resume', command: resume_command },
      created_at: nowDate,
      correlation_id: job.job_id,
    });
    try {
      recordOperatorGate(gateNotice);
    } catch {
      // Advisory ledger only.
    }
    job.status = 'awaiting_human_actuation';
    job.updated_at = now;
    job.reports.push({
      status: 'awaiting_human_actuation',
      summary: reason,
      reported_at: now,
      fields: { resume_check, kind, resume_command, gate_notice_id: gateNotice.id },
    });
    appendHealth(job, 'awaiting_human_actuation', reason, now);
    const saved = saveJob(job);
    if (saved.recheck_of) suspendBrowserOperatorRechecks(saved, kind, now);
    return saved;
  });
}

/** Canonical MFA resume_check written when drive/control pauses on passkey. */
export function resumeBrowserOperatorHumanActuation(input: {
  job_id: string;
  observation: string;
  now?: Date;
}): BrowserOperatorJob {
  return withLockSync(`browser-operator-handoff-${input.job_id}`, () => {
    const observation = input.observation.trim();
    if (!observation) {
      throw new Error(`[BROWSER_OPERATOR_HANDOFF] observation is required`);
    }
    assertNoSecretMaterial('handoff.observation', { observation });
    const job = requireOpenJob(input.job_id);
    if (job.status !== 'awaiting_human_actuation' || !job.human_actuation) {
      throw new Error(
        `[BROWSER_OPERATOR_HANDOFF] job ${input.job_id} is not awaiting human actuation`
      );
    }
    const resumeNow = input.now ?? new Date();
    if (isHumanActuationExpired(job.human_actuation, resumeNow)) {
      throw new Error(
        `[BROWSER_OPERATOR_HANDOFF_EXPIRED] pause on ${input.job_id} expired at ${job.human_actuation.expires_at}; ` +
          `request a fresh handoff (handoff request) or cancel the job`
      );
    }
    if (!observationSatisfiesResumeCheck(observation, job.human_actuation.resume_check)) {
      throw new Error(
        `[BROWSER_OPERATOR_HANDOFF] observation does not satisfy resume_check "${job.human_actuation.resume_check}"`
      );
    }
    const now = resumeNow.toISOString();
    const pauseKind = job.human_actuation.kind;
    job.human_actuation.observation = observation;
    job.human_actuation.resumed_at = now;
    job.status = job.session_id ? 'running' : 'queued';
    job.updated_at = now;
    const resumed = saveJob(job);
    try {
      clearOperatorGate(`gate-${input.job_id}-${pauseKind}`, resumeNow);
    } catch {
      // Advisory ledger only.
    }
    if (resumed.recheck_of) resumeBrowserOperatorRechecks(resumed, now);
    return resumed;
  });
}

/**
 * Login-role-only JIT credential use. Returns username + a fill receipt; the
 * password is only available inside the required `onMaterial` sink and is
 * never persisted on the job or planner projection. Callers that omit the sink
 * are refused so `filled: true` cannot be claimed without applying a fill.
 * `onMaterial` may be async so CLI can enqueue `fill_ref` and await completion
 * before this returns `filled: true`.
 */
export async function useBrowserOperatorLoginCredential(input: {
  job_id: string;
  handle_id: string;
  /** Tenant the caller acts for (BR-P3-02); a tenant card refuses any other. */
  tenant_slug?: string;
  /** Standing-grant lookup seam for cross-job use (BR-P3-06). */
  resolve_grant?: BrowserSiteCredentialGrantOptions['resolve_grant'];
  now?: Date;
  onMaterial: (material: {
    username: string;
    password: string;
    origin: string;
  }) => void | Promise<void>;
}): Promise<{
  job: BrowserOperatorJob;
  username: string;
  origin: string;
  filled: true;
}> {
  sweepBrowserOperatorSecretLeftovers(input.now);
  const job = requireOpenJob(input.job_id);
  const lease = currentLease(job);
  if (!lease.can_use_credentials || job.active_role !== 'login') {
    recordBrowserSiteCredentialAudit({
      action: 'browser_operator.credential_use',
      result: 'denied',
      handle_id: input.handle_id,
      job_id: job.job_id,
      role: job.active_role,
      reason: '[BROWSER_OPERATOR_CREDENTIAL]',
    });
    throw new Error(`[BROWSER_OPERATOR_CREDENTIAL] only the login role may use credentials`);
  }
  if (!job.session_id) {
    throw new Error(`[BROWSER_OPERATOR_CREDENTIAL] session required`);
  }
  const session = loadBrowserControlSession(job.session_id);
  if (!session) {
    throw new Error(`[BROWSER_OPERATOR_SESSION] session ${job.session_id} not found`);
  }
  const pub = loadBrowserSiteCredentialPublic(input.handle_id);
  if (!pub) {
    throw new Error(`[BROWSER_OPERATOR_CREDENTIAL] handle ${input.handle_id} not found`);
  }
  const tenantUse = checkBrowserSiteCredentialTenantUse(input.handle_id, input.tenant_slug);
  if (!tenantUse.allowed) {
    recordBrowserSiteCredentialAudit({
      action: 'browser_operator.credential_use',
      result: 'denied',
      handle_id: input.handle_id,
      job_id: job.job_id,
      origin: pub.origin,
      role: 'login',
      reason: '[BROWSER_CREDENTIAL_TENANT]',
    });
    throw new Error(tenantUse.reason ?? `[BROWSER_CREDENTIAL_TENANT] ${input.handle_id}`);
  }
  const jobUse = checkBrowserSiteCredentialJobUse(input.handle_id, job.job_id, {
    ...(input.tenant_slug ? { tenant_slug: input.tenant_slug } : {}),
    ...(input.resolve_grant ? { resolve_grant: input.resolve_grant } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (!jobUse.allowed) {
    recordBrowserSiteCredentialAudit({
      action: 'browser_operator.credential_use',
      result: 'denied',
      handle_id: input.handle_id,
      job_id: job.job_id,
      origin: pub.origin,
      role: 'login',
      reason: jobUse.reason?.startsWith('[BROWSER_CREDENTIAL_GRANT_REQUIRED]')
        ? '[BROWSER_CREDENTIAL_GRANT_REQUIRED]'
        : '[BROWSER_CREDENTIAL_JOB_BOUND]',
      ...(pub.bound_job_id ? { bound_job_id: pub.bound_job_id } : {}),
    });
    throw new Error(jobUse.reason ?? `[BROWSER_CREDENTIAL_JOB_BOUND] ${input.handle_id}`);
  }
  if (!input.onMaterial) {
    throw new Error(
      `[BROWSER_OPERATOR_CREDENTIAL] credential use requires an onMaterial sink that applies the sealed fill (refuse to claim filled without a sink)`
    );
  }
  recordBrowserSiteCredentialAudit({
    action: 'browser_operator.credential_use',
    result: 'allowed',
    handle_id: input.handle_id,
    job_id: job.job_id,
    origin: pub.origin,
    role: 'login',
    ...(jobUse.grant_id ? { grant_id: jobUse.grant_id } : {}),
  });
  await withBrowserSiteCredentialMaterialAsync(
    input.handle_id,
    session.origin,
    async (material) => {
      await input.onMaterial(material);
    }
  );
  const now = (input.now ?? new Date()).toISOString();
  job.credential_uses.push({
    handle_id: input.handle_id,
    origin: pub.origin,
    username: pub.username,
    used_at: now,
    role: 'login',
  });
  job.updated_at = now;
  return {
    job: saveJob(job),
    username: pub.username,
    origin: pub.origin,
    filled: true,
  };
}

/** Page effects `runBrowserOperatorLogin` needs; the CLI backs them with control-session steps. */
export interface BrowserOperatorLoginAdapters {
  /** Sealed fill of one field; the value must go through the fill-secret side channel. */
  fill(field: { ref: string; label: 'username' | 'password'; value: string }): Promise<void>;
  /** Activate the submit control. */
  click(ref: string): Promise<void>;
  /** Fresh page read after the submit. */
  snapshot(): Promise<DriveSnapshot | undefined>;
}

export type BrowserOperatorLoginOutcome =
  'logged_in' | 'captcha' | 'mfa' | 'login_form_still_shown' | 'unverified';

/**
 * BR-P3-08: the login role end to end — sealed fill of username + password,
 * submit, then a snapshot check. `logged_in` is claimed only on positive
 * evidence (a logout affordance); a CAPTCHA / passkey-MFA prompt is reported as
 * a human gate for `handoff request`, never as a failure, and a still-visible
 * login form or an inconclusive page is `logged_in: false`.
 */
export async function runBrowserOperatorLogin(input: {
  job_id: string;
  handle_id: string;
  username_ref: string;
  password_ref: string;
  submit_ref: string;
  adapters: BrowserOperatorLoginAdapters;
  /** Tenant the caller acts for (BR-P3-02). */
  tenant_slug?: string;
  /** Standing-grant lookup seam for cross-job use (BR-P3-06). */
  resolve_grant?: BrowserSiteCredentialGrantOptions['resolve_grant'];
  now?: Date;
}): Promise<{
  job: BrowserOperatorJob;
  username: string;
  origin: string;
  filled: true;
  submitted: true;
  logged_in: boolean;
  outcome: BrowserOperatorLoginOutcome;
  detail: string;
}> {
  const used = await useBrowserOperatorLoginCredential({
    job_id: input.job_id,
    handle_id: input.handle_id,
    ...(input.tenant_slug ? { tenant_slug: input.tenant_slug } : {}),
    ...(input.resolve_grant ? { resolve_grant: input.resolve_grant } : {}),
    now: input.now,
    onMaterial: async (material) => {
      await input.adapters.fill({
        ref: input.username_ref,
        label: 'username',
        value: material.username,
      });
      await input.adapters.fill({
        ref: input.password_ref,
        label: 'password',
        value: material.password,
      });
    },
  });
  await input.adapters.click(input.submit_ref);
  const snapshot = await input.adapters.snapshot();
  let outcome: BrowserOperatorLoginOutcome;
  let detail: string;
  if (!snapshot) {
    outcome = 'unverified';
    detail = 'no snapshot after submit; login not confirmed';
  } else if (detectCaptchaChallenge(snapshot).active) {
    outcome = 'captcha';
    detail = 'a CAPTCHA is on screen; hand off to the human, then resume';
  } else if (inferLoggedInFromSnapshot(snapshot)) {
    outcome = 'logged_in';
    detail = 'logout affordance visible after submit';
  } else if (hasPasskeyOrMfaChallenge(snapshot) && !hasLoginForm(snapshot)) {
    outcome = 'mfa';
    detail = 'a passkey / MFA prompt is on screen; hand off to the human, then resume';
  } else if (hasLoginForm(snapshot)) {
    outcome = 'login_form_still_shown';
    detail = 'login form still shown after submit (credentials rejected or page not advanced)';
  } else {
    outcome = 'unverified';
    detail = 'no logout affordance after submit; login not confirmed';
  }
  return {
    job: used.job,
    username: used.username,
    origin: used.origin,
    filled: true,
    submitted: true,
    logged_in: outcome === 'logged_in',
    outcome,
    detail,
  };
}

/** Planner-facing projection: no session journal, no secret material. */
export function projectBrowserOperatorStatus(
  job: BrowserOperatorJob,
  now: Date = new Date()
): {
  job_id: string;
  specialist_id: typeof BROWSER_OPERATOR_SPECIALIST_ID;
  status: BrowserOperatorJobStatus;
  goal: string;
  allowed_origins: string[];
  session_bound: boolean;
  active_role: BrowserOperatorRoleId;
  open_questions: Array<{ question_id: string; text: string; asked_at: string }>;
  pending_confirm?: {
    content_hash: string;
    approval_request_id: string;
    applied: boolean;
    expires_at?: string;
    expired: boolean;
    consumed: boolean;
    withdrawn: boolean;
  };
  human_actuation?: {
    kind: string;
    reason: string;
    resume_check: string;
    resume_command?: string;
    resumed: boolean;
    expires_at?: string;
    /** `expires_at` passed without a resume (BR-P4-07). */
    stale: boolean;
  };
  credential_use_count: number;
  drive_cursor?: BrowserOperatorDriveCursor;
  final_report?: BrowserOperatorReport;
  updated_at: string;
} {
  const normalized = normalizeJob({ ...job });
  return {
    job_id: normalized.job_id,
    specialist_id: normalized.specialist_id,
    status: normalized.status,
    goal: normalized.brief.goal,
    allowed_origins: normalized.brief.allowed_origins,
    session_bound: Boolean(normalized.session_id),
    active_role: normalized.active_role,
    open_questions: normalized.questions
      .filter((question) => question.answer === undefined)
      .map(({ question_id, text, asked_at }) => ({ question_id, text, asked_at })),
    ...(normalized.pending_confirm
      ? {
          pending_confirm: {
            content_hash: normalized.pending_confirm.content_hash,
            approval_request_id: normalized.pending_confirm.approval_request_id,
            applied: Boolean(normalized.pending_confirm.applied_at),
            ...(normalized.pending_confirm.expires_at
              ? { expires_at: normalized.pending_confirm.expires_at }
              : {}),
            expired: isConfirmExpired(normalized.pending_confirm, now),
            consumed: Boolean(normalized.pending_confirm.consumed_at),
            withdrawn: Boolean(normalized.pending_confirm.withdrawn_at),
          },
        }
      : {}),
    ...(normalized.human_actuation
      ? {
          human_actuation: {
            kind: normalized.human_actuation.kind,
            reason: normalized.human_actuation.reason,
            resume_check: normalized.human_actuation.resume_check,
            ...(normalized.human_actuation.resume_command
              ? { resume_command: normalized.human_actuation.resume_command }
              : {}),
            resumed: Boolean(normalized.human_actuation.resumed_at),
            ...(normalized.human_actuation.expires_at
              ? { expires_at: normalized.human_actuation.expires_at }
              : {}),
            stale: isBrowserOperatorHumanActuationStale(normalized, now),
          },
        }
      : {}),
    credential_use_count: normalized.credential_uses.length,
    ...(normalized.drive_cursor ? { drive_cursor: { ...normalized.drive_cursor } } : {}),
    ...(normalized.final_report ? { final_report: normalized.final_report } : {}),
    updated_at: normalized.updated_at,
  };
}

function recordDriveCursor(
  jobId: string,
  patch: {
    startRun?: boolean;
    step?: { step_id: string; op: string };
    status?: string;
    now?: Date;
  }
): BrowserOperatorJob {
  const job = requireOpenJob(jobId);
  const at = (patch.now ?? new Date()).toISOString();
  const cursor = job.drive_cursor ?? { runs: 0, steps_run_total: 0, updated_at: at };
  if (patch.startRun) cursor.runs += 1;
  if (patch.step) {
    cursor.steps_run_total += 1;
    cursor.last_step_id = patch.step.step_id;
    cursor.last_op = patch.step.op;
    if (patch.status) cursor.last_status = patch.status;
  }
  cursor.updated_at = at;
  job.drive_cursor = cursor;
  return saveJob(job);
}

/**
 * Clear secret leftovers before a drive or sealed fill (BR-P3-07): expired
 * secret side-channel entries and stale outbound fill secrets. Best-effort — a sweep failure never blocks the operator's work.
 */
export function sweepBrowserOperatorSecretLeftovers(now: Date = new Date()): {
  side_channel: number;
  fill_secrets: number;
} {
  const swept = { side_channel: 0, fill_secrets: 0 };
  try {
    swept.side_channel = sweepSecretSideChannel(now);
  } catch {
    /* best-effort */
  }
  try {
    swept.fill_secrets = sweepBrowserControlFillSecrets(now);
  } catch {
    /* best-effort */
  }
  return swept;
}

export async function runBrowserOperatorDrive(input: {
  job_id: string;
  adapters: BrowserOperatorDriveAdapters;
  max_steps?: number;
  /** TTL applied to every human-actuation pause this drive opens (BR-P4-07). */
  human_actuation_ttl_ms?: number;
  now?: Date;
  /** Monotonic ms clock for the brief's `timeout_sec` budget (tests inject a fake). */
  clock?: () => number;
}): Promise<BrowserOperatorDriveReport> {
  sweepBrowserOperatorSecretLeftovers(input.now);
  let job = requireOpenJob(input.job_id);
  if (!job.session_id) {
    throw new Error(`[BROWSER_OPERATOR_DRIVE] bind a BCS session before drive`);
  }
  if (
    job.status === 'question' ||
    job.status === 'awaiting_confirm' ||
    job.status === 'awaiting_human_actuation'
  ) {
    return {
      job,
      status: job.status,
      steps_run: 0,
      paused: describeBrowserOperatorPause({
        job_id: job.job_id,
        mode: job.status,
        detail: isBrowserOperatorHumanActuationStale(job, input.now)
          ? `cannot drive while ${job.status}: pause expired at ${job.human_actuation?.expires_at}; request a fresh handoff or cancel`
          : `cannot drive while ${job.status}`,
        resume_check: job.human_actuation?.resume_check,
      }),
    };
  }
  // BR-P0-04: the brief's own budget is a ceiling — a caller can only lower it.
  const maxSteps = resolveBrowserOperatorMaxSteps(job.brief, input.max_steps);
  const clock = input.clock ?? Date.now;
  const deadlineMs =
    job.brief.timeout_sec !== undefined ? clock() + job.brief.timeout_sec * 1000 : undefined;
  let stepsRun = 0;
  let lastResult: BrowserOperatorDriveStepResult | undefined;
  job.status = 'running';
  job.updated_at = (input.now ?? new Date()).toISOString();
  job = saveJob(job);
  job = recordDriveCursor(job.job_id, { startRun: true, now: input.now });

  // Allow one final decideNext after the last completed step so observe
  // policies can analyze a snapshot taken at max_steps without being cut off.
  for (;;) {
    const decision = await input.adapters.decideNext({
      job,
      step_count: stepsRun,
      last_result: lastResult,
    });
    if (decision.kind === 'pause') {
      if (decision.mode === 'question') {
        job = askBrowserOperatorQuestion({
          job_id: job.job_id,
          text: decision.detail,
          now: input.now,
        });
      } else if (decision.mode === 'awaiting_human_actuation') {
        const mfaPause = /mfa_in_progress|passkey|webauthn/i.test(decision.detail);
        const captchaPause = !mfaPause && /captcha_challenge/i.test(decision.detail);
        job = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          kind: mfaPause ? 'mfa' : captchaPause ? 'captcha' : 'other',
          reason: decision.detail,
          resume_check: mfaPause
            ? BROWSER_OPERATOR_MFA_RESUME_CHECK
            : captchaPause
              ? BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK
              : decision.detail.slice(0, 200),
          ttl_ms: input.human_actuation_ttl_ms,
          now: input.now,
        });
      } else {
        // awaiting_confirm — leave job as-is; confirm propose is role-gated
        job = loadBrowserOperatorJob(job.job_id) ?? job;
      }
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: lastResult,
        paused: describeBrowserOperatorPause({
          job_id: job.job_id,
          mode: decision.mode,
          detail: decision.detail,
          resume_check: job.human_actuation?.resume_check,
        }),
      };
    }
    if (decision.kind === 'stop') {
      job = reportBrowserOperatorJob({
        job_id: job.job_id,
        status: decision.status,
        summary: decision.summary,
        fields: decision.fields,
        blocked_reason: decision.blocked_reason,
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: lastResult,
        summary: decision.summary,
      };
    }

    const stepsExhausted = stepsRun >= maxSteps;
    if (stepsExhausted || (deadlineMs !== undefined && clock() >= deadlineMs)) {
      const budgetReason = stepsExhausted ? 'max_steps' : 'timeout';
      const budgetSummary = stepsExhausted
        ? `drive exhausted max_steps=${maxSteps}`
        : `drive exceeded brief timeout_sec=${job.brief.timeout_sec}`;
      job = reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'blocked',
        summary: budgetSummary,
        blocked_reason: budgetReason,
        fields: Object.fromEntries(job.brief.report_fields.map((f) => [f, null])),
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: lastResult,
        summary: stepsExhausted ? `max_steps=${maxSteps}` : `timeout_sec=${job.brief.timeout_sec}`,
      };
    }

    const queued = await input.adapters.enqueueStep({
      session_id: job.session_id,
      step: decision.step,
    });
    if (queued.status === 'approval_required') {
      const resumeCheck = `approved ${queued.approval_request_id} and resume control step`;
      job = requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        kind: 'approval',
        reason: `high-risk step ${decision.step.op} needs approval ${queued.approval_request_id}`,
        resume_check: resumeCheck,
        ttl_ms: input.human_actuation_ttl_ms,
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: {
          status: 'approval_required',
          approval_request_id: queued.approval_request_id,
        },
        paused: describeBrowserOperatorPause({
          job_id: job.job_id,
          mode: 'awaiting_human_actuation',
          detail: `approve ${queued.approval_request_id} then resume`,
          pause_kind: 'approval',
          resume_check: resumeCheck,
        }),
      };
    }
    if (queued.status !== 'queued' || !queued.request_id) {
      job = reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'blocked',
        summary: `drive could not enqueue ${decision.step.op}`,
        blocked_reason: queued.reason ?? queued.status,
        fields: Object.fromEntries(job.brief.report_fields.map((f) => [f, null])),
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        summary: `enqueue failed: ${queued.reason ?? queued.status}`,
      };
    }
    lastResult = await input.adapters.awaitStep({
      session_id: job.session_id,
      request_id: queued.request_id,
    });
    stepsRun += 1;
    job = recordDriveCursor(job.job_id, {
      step: decision.step,
      status: lastResult.status,
      now: input.now,
    });
    const mfa = detectMfaInProgress(lastResult);
    if (mfa.active) {
      job = requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        kind: 'mfa',
        reason: mfa.detail,
        resume_check: BROWSER_OPERATOR_MFA_RESUME_CHECK,
        ttl_ms: input.human_actuation_ttl_ms,
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: lastResult,
        paused: describeBrowserOperatorPause({
          job_id: job.job_id,
          mode: 'awaiting_human_actuation',
          detail: mfa.detail,
          pause_kind: 'mfa_in_progress',
          resume_check: BROWSER_OPERATOR_MFA_RESUME_CHECK,
        }),
      };
    }
    if (lastResult.status === 'completed') {
      const captcha = detectCaptchaChallenge(readDriveSnapshot(lastResult));
      if (captcha.active) {
        job = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          kind: 'captcha',
          reason: captcha.detail,
          resume_check: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
          ttl_ms: input.human_actuation_ttl_ms,
          now: input.now,
        });
        return {
          job,
          status: job.status,
          steps_run: stepsRun,
          last_result: lastResult,
          paused: describeBrowserOperatorPause({
            job_id: job.job_id,
            mode: 'awaiting_human_actuation',
            detail: captcha.detail,
            pause_kind: 'captcha',
            resume_check: BROWSER_OPERATOR_CAPTCHA_RESUME_CHECK,
          }),
        };
      }
    }
    if (lastResult.status !== 'completed') {
      const err = lastResult.response?.error ?? lastResult.status;
      if (detectNeedHostPermission(lastResult) || String(err).includes('need_host_permission')) {
        const hostDetail = String(err);
        job = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          kind: 'host_permission',
          reason: hostDetail,
          resume_check: 'Side Panel connected this origin once',
          ttl_ms: input.human_actuation_ttl_ms,
          now: input.now,
        });
        return {
          job,
          status: job.status,
          steps_run: stepsRun,
          last_result: lastResult,
          paused: describeBrowserOperatorPause({
            job_id: job.job_id,
            mode: 'awaiting_human_actuation',
            detail: hostDetail,
            pause_kind: 'need_host_permission',
            resume_check: 'Side Panel connected this origin once',
          }),
        };
      }
      // `paused` without MFA/host mapping is still a human gate, not blocked.
      if (lastResult.status === 'paused') {
        job = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          kind: 'other',
          reason: String(err),
          resume_check: String(err).slice(0, 200),
          ttl_ms: input.human_actuation_ttl_ms,
          now: input.now,
        });
        return {
          job,
          status: job.status,
          steps_run: stepsRun,
          last_result: lastResult,
          paused: describeBrowserOperatorPause({
            job_id: job.job_id,
            mode: 'awaiting_human_actuation',
            detail: String(err),
          }),
        };
      }
      job = reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'blocked',
        summary: `drive step ${decision.step.op} ended ${lastResult.status}`,
        blocked_reason: String(err).slice(0, 300),
        fields: Object.fromEntries(job.brief.report_fields.map((f) => [f, null])),
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: lastResult,
        summary: String(err).slice(0, 300),
      };
    }
    job = loadBrowserOperatorJob(job.job_id) ?? job;
  }
}

// ---------------------------------------------------------------------------
// wait (BR-P4-09) and observe-only recheck (BR-P5-01..03)
// ---------------------------------------------------------------------------

const PAUSED_STATUSES = new Set<BrowserOperatorJobStatus>([
  'question',
  'awaiting_confirm',
  'awaiting_human_actuation',
]);

export type BrowserOperatorWaitUntil = 'paused' | 'done';

export interface BrowserOperatorWaitResult {
  until: BrowserOperatorWaitUntil;
  reached: boolean;
  timed_out: boolean;
  /** `paused` = a human/planner gate opened; `terminal` = job ended; `timeout` = neither. */
  reason: 'paused' | 'terminal' | 'timeout';
  job: BrowserOperatorJob;
}

/**
 * Poll a job until it pauses (question / confirm / human actuation) or ends.
 * `until: 'done'` keeps waiting through pauses — only a terminal status
 * (done | blocked | cancelled) satisfies it. A terminal job also satisfies
 * `until: 'paused'` because no further pause can ever open.
 */
export async function waitForBrowserOperatorJob(input: {
  job_id: string;
  until: BrowserOperatorWaitUntil;
  timeout_ms?: number;
  poll_ms?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}): Promise<BrowserOperatorWaitResult> {
  if (input.until !== 'paused' && input.until !== 'done') {
    throw new Error(`[BROWSER_OPERATOR_INVALID] wait --until must be paused|done`);
  }
  const clock = input.now ?? (() => new Date());
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = Math.max(0, input.timeout_ms ?? 120_000);
  const pollMs = Math.max(50, input.poll_ms ?? 1000);
  const deadline = clock().getTime() + timeoutMs;
  for (;;) {
    const job = loadBrowserOperatorJob(input.job_id);
    if (!job) throw new Error(`[BROWSER_OPERATOR_NOT_FOUND] job ${input.job_id} not found`);
    if (TERMINAL.has(job.status)) {
      return { until: input.until, reached: true, timed_out: false, reason: 'terminal', job };
    }
    if (input.until === 'paused' && PAUSED_STATUSES.has(job.status)) {
      return { until: input.until, reached: true, timed_out: false, reason: 'paused', job };
    }
    const remaining = deadline - clock().getTime();
    if (remaining <= 0) {
      return { until: input.until, reached: false, timed_out: true, reason: 'timeout', job };
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

/** Grant capability an unattended (`automatic`, no TTY) recheck needs (BR-P5-05). */
export const BROWSER_OPERATOR_RECHECK_GRANT_CAPABILITY = 'browser.control.observe';

/** BR-P5-07: back off after this many consecutive `awaiting_human_actuation` health events… */
export const BROWSER_OPERATOR_RECHECK_BACKOFF_LAST_N = 3;
/** …when the most recent of them is younger than this window. */
export const BROWSER_OPERATOR_RECHECK_BACKOFF_WINDOW_MS = 6 * 60 * 60_000;

/**
 * Who stands behind an `automatic` recheck. An attended operator (`interactive`:
 * a TTY is attached) needs no grant; an unattended caller (scheduler, cron, CI)
 * must hold a live `browser.control.observe` standing grant for its tenant.
 */
export interface BrowserOperatorAutomaticRecheckAuthority {
  interactive: boolean;
  tenant_slug?: string;
  /** Grant lookup seam; defaults to the standing-grant resolver. */
  resolve_grant?: typeof resolveStandingGrant;
}

export interface BrowserOperatorRecheckBackoff {
  backoff: boolean;
  /** Health events considered (newest first), across the source job and its rechecks. */
  considered: number;
  /** Set when backing off: the earliest time an automatic recheck may run again. */
  until?: string;
}

/**
 * BR-P5-07: simple backoff from `job.health[]`. Health of the source job and of
 * every recheck of it is merged by time; when the newest `last_n` events are all
 * `awaiting_human_actuation` and the newest is within `window_ms`, an automatic
 * recheck would only pile another pause on a person who has not answered.
 */
export function getBrowserOperatorRecheckBackoff(
  sourceJobId: string,
  options: { last_n?: number; window_ms?: number; now?: Date } = {}
): BrowserOperatorRecheckBackoff {
  const lastN = Math.max(1, options.last_n ?? BROWSER_OPERATOR_RECHECK_BACKOFF_LAST_N);
  const windowMs = Math.max(0, options.window_ms ?? BROWSER_OPERATOR_RECHECK_BACKOFF_WINDOW_MS);
  const nowMs = (options.now ?? new Date()).getTime();
  const events = listBrowserOperatorJobs()
    .filter((job) => job.job_id === sourceJobId || job.recheck_of === sourceJobId)
    .flatMap((job) => normalizeJob(job).health)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, lastN);
  if (events.length < lastN || events.some((e) => e.outcome !== 'awaiting_human_actuation')) {
    return { backoff: false, considered: events.length };
  }
  const newestMs = Date.parse(events[0]!.at);
  if (!Number.isFinite(newestMs) || nowMs - newestMs >= windowMs) {
    return { backoff: false, considered: events.length };
  }
  return {
    backoff: true,
    considered: events.length,
    until: new Date(newestMs + windowMs).toISOString(),
  };
}

function resolveAutomaticRecheckAuthority(
  authority: BrowserOperatorAutomaticRecheckAuthority | undefined,
  now: Date | undefined
): BrowserOperatorRecheckAuthority {
  if (!authority) {
    throw new Error(
      '[BROWSER_OPERATOR_RECHECK_AUTHORITY] an automatic recheck must declare its authority ' +
        '(attended operator, or a browser.control.observe standing grant)'
    );
  }
  if (authority.interactive) return { source: 'attended_operator' };
  const resolve = authority.resolve_grant ?? resolveStandingGrant;
  const decision = resolve(BROWSER_OPERATOR_RECHECK_GRANT_CAPABILITY, {
    ...(authority.tenant_slug ? { tenant_slug: authority.tenant_slug } : {}),
    ...(now ? { now } : {}),
  });
  if (!decision.allowed || !decision.grant_id) {
    throw new Error(
      `[BROWSER_OPERATOR_RECHECK_GRANT_REQUIRED] an unattended recheck needs a ${BROWSER_OPERATOR_RECHECK_GRANT_CAPABILITY} standing grant: ` +
        `${decision.reason ?? 'not found'}` +
        `${decision.remedy ? ` | grant it: ${decision.remedy}` : ''}`
    );
  }
  return { source: 'standing_grant', grant_id: decision.grant_id };
}

/**
 * Open an observe-only recheck of a finished job: same brief, fresh job, linked
 * through `recheck_of`. Hard-refuses sources that touched login / credentials /
 * confirm (see `assertBrowserOperatorRecheckSource`). The caller must drive it
 * with the observe policy and an enqueue guarded by
 * `assertBrowserOperatorRecheckStep`. An `automatic` recheck must declare its
 * authority (BR-P5-05); nothing in this module schedules one.
 */
export function submitBrowserOperatorRecheck(input: {
  source_job_id: string;
  requested_by: { actor_id: string; mission_id?: string };
  /**
   * `automatic` = a scheduler / standing grant opened this, not an operator.
   * An automatic recheck needs `automatic_authority`, is skipped while an
   * earlier recheck of the same source waits on a human (BR-P5-06) or after
   * repeated unanswered pauses (BR-P5-07); a manual one is never blocked.
   */
  trigger?: 'manual' | 'automatic';
  automatic_authority?: BrowserOperatorAutomaticRecheckAuthority;
  /** Backoff tuning for an automatic recheck (BR-P5-07). */
  backoff?: { last_n?: number; window_ms?: number };
  now?: Date;
}): BrowserOperatorJob {
  const source = loadBrowserOperatorJob(input.source_job_id);
  if (!source) {
    throw new Error(`[BROWSER_OPERATOR_NOT_FOUND] job ${input.source_job_id} not found`);
  }
  assertBrowserOperatorRecheckSource(source);
  let authority: BrowserOperatorRecheckAuthority | undefined;
  if (input.trigger === 'automatic') {
    authority = resolveAutomaticRecheckAuthority(input.automatic_authority, input.now);
    const suspension = getActiveBrowserOperatorRecheckSuspension(source.job_id);
    if (suspension) {
      throw new Error(
        `[BROWSER_OPERATOR_RECHECK_SUSPENDED] automatic recheck of ${source.job_id} is suspended: ` +
          `${suspension.by_job_id} is awaiting human actuation (${suspension.kind}) since ${suspension.suspended_at}; ` +
          `resume it (handoff resume) or cancel it, or run a manual recheck`
      );
    }
    const backoff = getBrowserOperatorRecheckBackoff(source.job_id, {
      ...input.backoff,
      ...(input.now ? { now: input.now } : {}),
    });
    if (backoff.backoff) {
      throw new Error(
        `[BROWSER_OPERATOR_RECHECK_BACKOFF] automatic recheck of ${source.job_id} is backing off until ${backoff.until}: ` +
          `the last ${backoff.considered} runs all ended awaiting human actuation; ` +
          `answer the pending handoff or run a manual recheck`
      );
    }
  }
  const job = submitBrowserOperatorJob({
    brief: source.brief,
    requested_by: input.requested_by,
    now: input.now,
  });
  job.recheck_of = source.job_id;
  if (authority) job.recheck_authority = authority;
  return saveJob(job);
}

/**
 * BR-P5-06: a recheck paused for a human — record it on the source job so
 * further automatic rechecks are skipped until the handoff resumes.
 */
function suspendBrowserOperatorRechecks(
  recheck: BrowserOperatorJob,
  kind: string,
  suspendedAt: string
): void {
  if (!recheck.recheck_of) return;
  const source = loadBrowserOperatorJob(recheck.recheck_of);
  if (!source) return;
  source.recheck_suspension = {
    by_job_id: recheck.job_id,
    kind,
    suspended_at: suspendedAt,
  };
  saveJob(source);
}

/** Handoff resumed: end the suspension this recheck opened (record kept, `resumed_at` set). */
function resumeBrowserOperatorRechecks(recheck: BrowserOperatorJob, resumedAt: string): void {
  if (!recheck.recheck_of) return;
  const source = loadBrowserOperatorJob(recheck.recheck_of);
  const suspension = source?.recheck_suspension;
  if (!source || !suspension || suspension.by_job_id !== recheck.job_id || suspension.resumed_at) {
    return;
  }
  suspension.resumed_at = resumedAt;
  saveJob(source);
}

/**
 * The live suspension on `sourceJobId`, or `undefined`. A suspension is live
 * only while it was not resumed AND the recheck that opened it still waits on
 * the human — a cancelled / reported recheck can no longer be resumed, so it
 * must not block the source forever.
 */
export function getActiveBrowserOperatorRecheckSuspension(
  sourceJobId: string
): BrowserOperatorRecheckSuspension | undefined {
  const suspension = loadBrowserOperatorJob(sourceJobId)?.recheck_suspension;
  if (!suspension || suspension.resumed_at) return undefined;
  const pausedJob = loadBrowserOperatorJob(suspension.by_job_id);
  return pausedJob?.status === 'awaiting_human_actuation' ? suspension : undefined;
}

/** Compare a recheck job with the job it re-ran; `undefined` for a non-recheck job. */
export function compareBrowserOperatorRecheck(
  job: BrowserOperatorJob
): BrowserOperatorRecheckChange | undefined {
  if (!job.recheck_of) return undefined;
  const source = loadBrowserOperatorJob(job.recheck_of);
  return diffBrowserOperatorRecheckReports(job.recheck_of, source?.final_report, job.final_report);
}

// ---------------------------------------------------------------------------
// needs-you projection (APPR-05)
// ---------------------------------------------------------------------------

/** Structural twin of core's `NeedsYouOperatorGateInput` (shared-vision does not import surface). */
export interface BrowserOperatorGate {
  job_id: string;
  status: 'awaiting_confirm' | 'awaiting_human_actuation' | 'question';
  title: string;
  detail: string;
  kind?: string;
  resume_command?: string;
  approval_request_id?: string;
  updated_at: string;
  stale?: boolean;
  mission_id?: string;
}

/**
 * One paused job as a needs-you gate; `null` for jobs not waiting on a person.
 * Carries the copyable resume command and the approval id, never session
 * detail or secret material.
 */
export function projectBrowserOperatorGate(
  job: BrowserOperatorJob,
  now: Date = new Date()
): BrowserOperatorGate | null {
  const normalized = normalizeJob({ ...job });
  const base = {
    job_id: normalized.job_id,
    title: normalized.brief.goal,
    updated_at: normalized.updated_at,
    ...(normalized.requested_by.mission_id
      ? { mission_id: normalized.requested_by.mission_id }
      : {}),
  };
  if (normalized.status === 'awaiting_human_actuation' && normalized.human_actuation) {
    const pause = normalized.human_actuation;
    if (pause.resumed_at) return null;
    return {
      ...base,
      status: 'awaiting_human_actuation',
      detail: pause.reason,
      kind: pause.kind,
      resume_command:
        pause.resume_command ??
        buildBrowserOperatorHandoffResumeCommand(normalized.job_id, pause.resume_check, {
          verify: pause.kind === 'mfa' || pause.kind === 'captcha',
        }),
      stale: isBrowserOperatorHumanActuationStale(normalized, now),
    };
  }
  if (normalized.status === 'awaiting_confirm' && normalized.pending_confirm) {
    const report = [...normalized.reports]
      .reverse()
      .find((entry) => entry.status === 'awaiting_confirm');
    return {
      ...base,
      status: 'awaiting_confirm',
      detail: report?.summary ?? 'Confirm required',
      approval_request_id: normalized.pending_confirm.approval_request_id,
    };
  }
  if (normalized.status === 'question') {
    const open = [...normalized.questions].reverse().find((entry) => entry.answer === undefined);
    if (!open) return null;
    return { ...base, status: 'question', detail: open.text };
  }
  return null;
}

/** Every job currently waiting on a person (read-only; callers apply viewer scope). */
export function listBrowserOperatorGates(now: Date = new Date()): BrowserOperatorGate[] {
  return listBrowserOperatorJobs()
    .map((job) => projectBrowserOperatorGate(job, now))
    .filter((gate): gate is BrowserOperatorGate => gate !== null);
}
