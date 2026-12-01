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
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { computeApprovalPayloadHash } from '@agent/core/governance/approval-presentation';
import {
  createApprovalRequest,
  type ApprovalRequestRecord,
} from '@agent/core/governance/approval-store';
import {
  isApprovalRequestExpired,
  loadApprovalRequest,
} from '@agent/core/governance/approval-store-reader';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
} from '@agent/core/secure-io';
import type { BrowserBridgeControlStep } from './browser-bridge-mailbox.js';
import { loadBrowserControlSession } from './browser-control-sessions.js';
import {
  loadBrowserSiteCredentialPublic,
  withBrowserSiteCredentialMaterialAsync,
} from './browser-site-credentials.js';

export const BROWSER_OPERATOR_DELEGATION_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/delegations`;
export const BROWSER_OPERATOR_SPECIALIST_ID = 'browser-operator' as const;
export const BROWSER_OPERATOR_BRIEF_VERSION = 1 as const;

const JOB_ID_PATTERN = /^BOD-[0-9a-f-]{36}$/u;
const SECRET_KEY_PATTERN =
  /pass(word)?|secret|token|otp|credential|api[_-]?key|private[_-]?key|cookie|authorization/i;

export type BrowserOperatorJobStatus =
  | 'queued'
  | 'running'
  | 'question'
  | 'awaiting_confirm'
  | 'awaiting_human_actuation'
  | 'blocked'
  | 'done'
  | 'cancelled';

export type BrowserOperatorRoleId = 'browser' | 'login' | 'checkout';

export interface BrowserOperatorBrief {
  version: typeof BROWSER_OPERATOR_BRIEF_VERSION;
  goal: string;
  constraints: string[];
  stop_conditions: string[];
  allowed_origins: string[];
  risk_ceiling?: 'observe' | 'low';
  report_fields: string[];
  notes?: string;
}

export interface BrowserOperatorQuestion {
  question_id: string;
  text: string;
  asked_at: string;
  answer?: string;
  answered_at?: string;
}

export interface BrowserOperatorReport {
  status: 'done' | 'blocked' | 'question' | 'awaiting_confirm' | 'awaiting_human_actuation';
  summary: string;
  reported_at: string;
  fields?: Record<string, unknown>;
  question_id?: string;
  blocked_reason?: string;
  evidence_refs?: string[];
}

export interface BrowserOperatorRoleLease {
  role: BrowserOperatorRoleId;
  spawned_at: string;
  can_use_credentials: boolean;
  can_propose_confirm: boolean;
}

export interface BrowserOperatorPendingConfirm {
  content_hash: string;
  content: Record<string, unknown>;
  approval_request_id: string;
  proposed_at: string;
  applied_at?: string;
}

export interface BrowserOperatorHumanActuation {
  reason: string;
  resume_check: string;
  requested_at: string;
  resumed_at?: string;
  observation?: string;
}

export interface BrowserOperatorCredentialUseEvent {
  handle_id: string;
  origin: string;
  username: string;
  used_at: string;
  role: 'login';
}

export interface BrowserOperatorHealthEvent {
  origin: string;
  outcome: 'done' | 'blocked' | 'awaiting_human_actuation' | 'awaiting_confirm' | 'cancelled';
  reason?: string;
  at: string;
}

export interface BrowserOperatorJob {
  job_id: string;
  specialist_id: typeof BROWSER_OPERATOR_SPECIALIST_ID;
  status: BrowserOperatorJobStatus;
  brief: BrowserOperatorBrief;
  created_at: string;
  updated_at: string;
  requested_by: { actor_id: string; mission_id?: string };
  session_id?: string;
  active_role: BrowserOperatorRoleId;
  role_history: BrowserOperatorRoleLease[];
  questions: BrowserOperatorQuestion[];
  reports: BrowserOperatorReport[];
  final_report?: BrowserOperatorReport;
  pending_confirm?: BrowserOperatorPendingConfirm;
  human_actuation?: BrowserOperatorHumanActuation;
  credential_uses: BrowserOperatorCredentialUseEvent[];
  health: BrowserOperatorHealthEvent[];
}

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
  const now = (input.now ?? new Date()).toISOString();
  job.status = 'cancelled';
  appendHealth(job, 'cancelled', undefined, now);
  job.updated_at = now;
  return saveJob(job);
}

export function proposeBrowserOperatorConfirm(input: {
  job_id: string;
  content: Record<string, unknown>;
  summary?: string;
  now?: Date;
  createApproval?: (args: {
    content_hash: string;
    content: Record<string, unknown>;
    job: BrowserOperatorJob;
  }) => { approval_request_id: string };
}): { job: BrowserOperatorJob; content_hash: string; approval_request_id: string } {
  assertNoSecretMaterial('confirm.content', input.content);
  const job = requireOpenJob(input.job_id);
  const lease = currentLease(job);
  if (!lease.can_propose_confirm || job.active_role !== 'checkout') {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] only the checkout role may propose confirm`);
  }
  if (!job.session_id) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] session required before confirm`);
  }
  const content_hash = computeApprovalPayloadHash(input.content);
  const created =
    input.createApproval?.({ content_hash, content: input.content, job }) ??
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
          details: JSON.stringify(input.content, null, 2),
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
  const now = (input.now ?? new Date()).toISOString();
  job.pending_confirm = {
    content_hash,
    content: input.content,
    approval_request_id: created.approval_request_id,
    proposed_at: now,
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

export function applyBrowserOperatorConfirm(input: {
  job_id: string;
  approval_request_id: string;
  now?: Date;
  loadApproval?: (id: string) => ApprovalRequestRecord | null;
}): BrowserOperatorJob {
  const job = requireOpenJob(input.job_id);
  if (job.status !== 'awaiting_confirm' || !job.pending_confirm) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] job ${input.job_id} is not awaiting confirm`);
  }
  if (job.pending_confirm.approval_request_id !== input.approval_request_id) {
    throw new Error(`[BROWSER_OPERATOR_CONFIRM] approval id mismatch`);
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
  const now = (input.now ?? new Date()).toISOString();
  job.pending_confirm.applied_at = now;
  job.status = 'running';
  job.updated_at = now;
  return saveJob(job);
}

export function requestBrowserOperatorHumanActuation(input: {
  job_id: string;
  reason: string;
  resume_check: string;
  now?: Date;
}): BrowserOperatorJob {
  const reason = input.reason.trim();
  const resume_check = input.resume_check.trim();
  if (!reason || !resume_check) {
    throw new Error(`[BROWSER_OPERATOR_HANDOFF] reason and resume_check are required`);
  }
  const job = requireOpenJob(input.job_id);
  const now = (input.now ?? new Date()).toISOString();
  job.human_actuation = { reason, resume_check, requested_at: now };
  job.status = 'awaiting_human_actuation';
  job.updated_at = now;
  job.reports.push({
    status: 'awaiting_human_actuation',
    summary: reason,
    reported_at: now,
    fields: { resume_check },
  });
  appendHealth(job, 'awaiting_human_actuation', reason, now);
  return saveJob(job);
}

/** Canonical MFA resume_check written when drive/control pauses on passkey. */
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
  const safeObs = observation.replace(/"/g, '\\"');
  return `pnpm kyberion browser delegate handoff resume ${jobId} --observation "${safeObs}"`;
}

export function resumeBrowserOperatorHumanActuation(input: {
  job_id: string;
  observation: string;
  now?: Date;
}): BrowserOperatorJob {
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
  if (!observationSatisfiesResumeCheck(observation, job.human_actuation.resume_check)) {
    throw new Error(
      `[BROWSER_OPERATOR_HANDOFF] observation does not satisfy resume_check "${job.human_actuation.resume_check}"`
    );
  }
  const now = (input.now ?? new Date()).toISOString();
  job.human_actuation.observation = observation;
  job.human_actuation.resumed_at = now;
  job.status = job.session_id ? 'running' : 'queued';
  job.updated_at = now;
  return saveJob(job);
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
  const job = requireOpenJob(input.job_id);
  const lease = currentLease(job);
  if (!lease.can_use_credentials || job.active_role !== 'login') {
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
  if (!input.onMaterial) {
    throw new Error(
      `[BROWSER_OPERATOR_CREDENTIAL] credential use requires an onMaterial sink that applies the sealed fill (refuse to claim filled without a sink)`
    );
  }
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

/** Planner-facing projection: no session journal, no secret material. */
export function projectBrowserOperatorStatus(job: BrowserOperatorJob): {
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
  };
  human_actuation?: {
    reason: string;
    resume_check: string;
    resumed: boolean;
  };
  credential_use_count: number;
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
          },
        }
      : {}),
    ...(normalized.human_actuation
      ? {
          human_actuation: {
            reason: normalized.human_actuation.reason,
            resume_check: normalized.human_actuation.resume_check,
            resumed: Boolean(normalized.human_actuation.resumed_at),
          },
        }
      : {}),
    credential_use_count: normalized.credential_uses.length,
    ...(normalized.final_report ? { final_report: normalized.final_report } : {}),
    updated_at: normalized.updated_at,
  };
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

export async function runBrowserOperatorDrive(input: {
  job_id: string;
  adapters: BrowserOperatorDriveAdapters;
  max_steps?: number;
  now?: Date;
}): Promise<BrowserOperatorDriveReport> {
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
        detail: `cannot drive while ${job.status}`,
        resume_check: job.human_actuation?.resume_check,
      }),
    };
  }
  const maxSteps = Math.max(1, input.max_steps ?? BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS);
  let stepsRun = 0;
  let lastResult: BrowserOperatorDriveStepResult | undefined;
  job.status = 'running';
  job.updated_at = (input.now ?? new Date()).toISOString();
  job = saveJob(job);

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
        job = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          reason: decision.detail,
          resume_check: mfaPause
            ? BROWSER_OPERATOR_MFA_RESUME_CHECK
            : decision.detail.slice(0, 200),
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

    if (stepsRun >= maxSteps) {
      job = reportBrowserOperatorJob({
        job_id: job.job_id,
        status: 'blocked',
        summary: `drive exhausted max_steps=${maxSteps}`,
        blocked_reason: 'max_steps',
        fields: Object.fromEntries(job.brief.report_fields.map((f) => [f, null])),
        now: input.now,
      });
      return {
        job,
        status: job.status,
        steps_run: stepsRun,
        last_result: lastResult,
        summary: `max_steps=${maxSteps}`,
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
        reason: `high-risk step ${decision.step.op} needs approval ${queued.approval_request_id}`,
        resume_check: resumeCheck,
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
    const mfa = detectMfaInProgress(lastResult);
    if (mfa.active) {
      job = requestBrowserOperatorHumanActuation({
        job_id: job.job_id,
        reason: mfa.detail,
        resume_check: BROWSER_OPERATOR_MFA_RESUME_CHECK,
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
    if (lastResult.status !== 'completed') {
      const err = lastResult.response?.error ?? lastResult.status;
      if (detectNeedHostPermission(lastResult) || String(err).includes('need_host_permission')) {
        const hostDetail = String(err);
        job = requestBrowserOperatorHumanActuation({
          job_id: job.job_id,
          reason: hostDetail,
          resume_check: 'Side Panel connected this origin once',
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
          reason: String(err),
          resume_check: String(err).slice(0, 200),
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
