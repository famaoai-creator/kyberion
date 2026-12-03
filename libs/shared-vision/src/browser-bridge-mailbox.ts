/**
 * Browser bridge pull mailbox (Kyberion -> Chrome extension).
 *
 * Kyberion never pushes into the browser. A caller (CLI, mission worker)
 * enqueues a `browser-bridge-request.v1`; the extension polls the native
 * messaging host (`poll_requests`), asks the user, and answers through
 * `respond_request`. This module is the only writer of the mailbox store.
 *
 * Storage: `active/shared/runtime/browser-bridge-mailbox/<tier>/<tenant|shared>/<request_id>.json`
 * — a registered tier/tenant-partitioned runtime state root
 * (`PARTITIONED_RUNTIME_STATE_ROOTS.browser_bridge_mailbox`), so tier-guard
 * maps each record path onto the `knowledge/<tier>/<tenant>/` rules for the
 * calling identity and tenant requests never land in `system/`. That
 * partitioning is *placement*, not viewer isolation.
 *
 * Single-operator channel: the native host is a local, single-operator
 * channel. It runs under the sovereign concierge role and `poll_requests`
 * returns the deliverable requests of *every* partition (all tiers, all
 * tenants) to the one operator's allowlisted Chrome extension. There is no
 * per-viewer filtering on that path — do not expose the poll surface to a
 * second principal or a shared browser profile. Because the operator's
 * currently open tab may belong to any tenant, a tenant-scoped `observe_tab`
 * (any tier with `scope.tenant_slug` — a `<tier>/<tenant>` partition, as in
 * the storage layout) must name non-empty `allowed_origins`; the response is
 * then rejected unless the observed origin is one of them.
 *
 * Invariants:
 *   - A request never carries an executable instruction. `observe_tab` asks for
 *     per-request user consent in the extension; `local_infer` results must
 *     declare `executable: false`; `notify` is display-only and never carries
 *     page data; `credential_capture` completes only via
 *     `registerBrowserBridgeCredentialCapture` so passwords never land in
 *     mailbox JSON.
 *   - Responses are re-validated and re-redacted here (observation schema +
 *     `redactObservationText`), capped at 64 KiB, and only accepted while the
 *     request is pending/delivered and unexpired.
 *   - Approvals are exposed as a read-only summary; nothing here decides one.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { ValidateFunction } from 'ajv';
import { Buffer } from 'node:buffer';
import { compileSchema } from '@agent/core/foundation';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { withLockSync } from '@agent/core/foundation/lock-utils';
import { isValidTenantSlug } from '@agent/core/foundation/scope';
import { auditChain } from '@agent/core/governance/audit-chain';
import {
  isApprovalRequestExpired,
  listApprovalRequests,
} from '@agent/core/governance/approval-store-reader';
import type { ApprovalRequestRecord } from '@agent/core/governance/approval-store';
import { resolveTenant } from '@agent/core/organization/tenant-registry';
import { pathResolver } from '@agent/core/path-resolver';
import { BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL } from '@agent/core/surface/gate-notice';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
  safeUnlink,
} from '@agent/core/secure-io';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import {
  PARTITIONED_RUNTIME_STATE_ROOTS,
  STORAGE_DATA_TIERS,
  UNTENANTED_PARTITION_SEGMENT,
  storagePartitionSegments,
  type StorageDataTier,
} from '@agent/core/storage-layout';
import {
  redactObservationText,
  validateBrowserExtensionObservation,
} from '@agent/core/browser/browser-extension-bridge';
import {
  registerBrowserSiteCredential,
  type BrowserSiteCredentialPublicView,
} from './browser-site-credentials.js';

export const BROWSER_BRIDGE_REQUEST_KIND = 'browser-bridge-request.v1';
export const BROWSER_BRIDGE_MAILBOX_ROOT = PARTITIONED_RUNTIME_STATE_ROOTS.browser_bridge_mailbox;
/** Default request lifetime when the caller names none. */
export const BROWSER_BRIDGE_DEFAULT_TTL_MS = 10 * 60_000;
/** Longest lifetime a caller may ask for. */
export const BROWSER_BRIDGE_MAX_TTL_MS = 60 * 60_000;
/** Cap on a serialized respond_request body. */
export const BROWSER_BRIDGE_MAX_RESPONSE_BYTES = 64 * 1024;
/** `procedure_id` an observe_tab observation must carry (binds it to the mailbox). */
export const BROWSER_BRIDGE_OBSERVE_PROCEDURE_ID = 'browser-bridge-observe';
export const BROWSER_BRIDGE_MAX_WEBMCP_TOOLS = 50;
const MAX_APPROVAL_SUMMARIES = 20;

const REQUEST_ID_PATTERN = /^BBR-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SCHEMA_PATH = pathResolver.knowledge('product/schemas/browser-bridge-request.schema.json');
const TENANT_OBSERVE_ORIGINS_ERROR =
  'a tenant-scoped (scope.tenant_slug) observe_tab request requires non-empty payload.allowed_origins';
/** Schema maxLength of the free-text payload fields redaction may lengthen. */
const PAYLOAD_TEXT_LIMITS = { purpose: 300, input: 30000, title: 120, body: 1000 } as const;

export type BrowserBridgeRequestKind =
  'observe_tab' | 'local_infer' | 'notify' | 'control_step' | 'credential_capture';
export type BrowserBridgeRequestStatus =
  'pending' | 'delivered' | 'completed' | 'declined' | 'failed' | 'paused' | 'expired';
export type BrowserBridgeResponseStatus = 'completed' | 'declined' | 'failed' | 'paused';
export type BrowserBridgeLocalTask =
  | 'summarize'
  | 'classify'
  | 'extract'
  | 'translate'
  | 'detect_language'
  | 'proofread'
  | 'rewrite'
  | 'write';

export interface BrowserBridgeObservePayload {
  purpose: string;
  allowed_origins?: string[];
  mode: 'text' | 'structure';
}

export interface BrowserBridgeLocalInferPayload {
  task: BrowserBridgeLocalTask;
  input: string;
  options?: Record<string, unknown>;
}

export interface BrowserBridgeNotifyPayload {
  level: 'info' | 'progress' | 'approval_pending' | 'handoff_pending';
  title: string;
  body: string;
  approval_request_id?: string;
  /** CLI the operator can copy for handoff_pending (MFA / host permission). */
  resume_command?: string;
  mission_id?: string;
  progress?: { done: number; total: number };
}

/** Operator UI capture — password never appears in this payload or the response. */
export interface BrowserBridgeCredentialCapturePayload {
  origin: string;
  purpose: string;
  username_hint?: string;
  job_id?: string;
}

/**
 * One schema-bounded step under a minted browser-control session
 * (`browser-control-sessions.ts`). The session is the consent object: it
 * pins this step to a canonical origin for a bounded lifetime; the host
 * re-admits before enqueue and the extension re-validates the same fields
 * before executing. `step.op` is a fixed vocabulary — no arbitrary script.
 */
export type BrowserBridgeControlStep = {
  step_id: string;
  op:
    | 'snapshot'
    | 'screenshot'
    | 'extract_text_ref'
    | 'list_tabs'
    | 'open_tab'
    | 'select_tab'
    | 'navigate'
    | 'click_ref'
    | 'click_if_present'
    | 'fill_ref'
    | 'select_ref'
    | 'press_ref'
    | 'wait_for_ref'
    | 'submit_form'
    | 'upload_file'
    | 'download_file'
    | 'delete'
    | 'purchase'
    | 'credential_submit'
    | 'settings_change';
  ref?: string;
  role?: string;
  name?: string;
  text?: string;
  value?: string;
  /** When true, `value` must not be persisted; use the fill-secret side-channel. */
  value_secret?: boolean;
  key?: string;
  url?: string;
  checked?: boolean;
  wait_ms?: number;
  timeout_ms?: number;
  tab_id?: number;
  label?: string;
  /** extract_text_ref: return the text via secret_values, not the response. */
  secret_name?: string;
  /** upload_file: file staged in the request (≈1MB decoded; see schema). */
  file?: { name?: string; mime?: string; data_b64: string };
};

export interface BrowserBridgeControlStepPayload {
  session_id: string;
  lease_id: string;
  origin: string;
  step: BrowserBridgeControlStep;
}

export type BrowserBridgePayload =
  | BrowserBridgeObservePayload
  | BrowserBridgeLocalInferPayload
  | BrowserBridgeNotifyPayload
  | BrowserBridgeControlStepPayload
  | BrowserBridgeCredentialCapturePayload;

export interface BrowserBridgeScope {
  tier: StorageDataTier;
  tenant_slug?: string;
}

export interface BrowserBridgeResponseRecord {
  status: BrowserBridgeResponseStatus | 'expired';
  result?: Record<string, unknown>;
  error?: string;
  responded_at: string;
  origin?: string;
}

export interface BrowserBridgeRequest {
  kind: typeof BROWSER_BRIDGE_REQUEST_KIND;
  request_id: string;
  request_kind: BrowserBridgeRequestKind;
  created_at: string;
  expires_at: string;
  requested_by: { actor_id: string; mission_id?: string };
  scope: BrowserBridgeScope;
  payload: BrowserBridgePayload;
  status: BrowserBridgeRequestStatus;
  delivered_at?: string;
  response?: BrowserBridgeResponseRecord;
}

/** What the extension receives from poll_requests — no response, no internals. */
export interface BrowserBridgeRequestView {
  request_id: string;
  request_kind: BrowserBridgeRequestKind;
  created_at: string;
  expires_at: string;
  requested_by: { actor_id: string; mission_id?: string };
  scope: BrowserBridgeScope;
  payload: BrowserBridgePayload;
  status: 'pending' | 'delivered';
}

export interface BrowserBridgeApprovalSummary {
  request_id: string;
  title: string;
  risk: string;
  requested_at: string;
  expires_at?: string;
  /** The only way to decide: an authenticated human on the approval path. */
  approve_command: string;
  /**
   * Structured gate kind for the Side Panel banner (APPR-04): set for the
   * approval of a browser-operator confirm, from the record's channel — the
   * panel never infers it from the title.
   */
  gate_kind?: 'browser_operator_confirm';
}

export interface EnqueueBrowserBridgeRequestInput {
  request_kind: BrowserBridgeRequestKind;
  payload: BrowserBridgePayload;
  requested_by: { actor_id: string; mission_id?: string };
  scope: BrowserBridgeScope;
  /** Lifetime in ms; default 10 min, max 60 min. */
  ttl_ms?: number;
}

export interface BrowserBridgeRespondInput {
  status: BrowserBridgeResponseStatus;
  result?: unknown;
  error?: string;
  origin?: string;
}

export interface BrowserBridgeMailboxOptions {
  now?: Date;
  /** Tenant registry check for confidential scope; throws when the tenant is unusable. */
  assertTenant?: (tenantSlug: string) => void;
}

export type BrowserBridgeMailboxErrorCode =
  'invalid_input' | 'not_found' | 'expired' | 'terminal' | 'too_large' | 'invalid_response';

export class BrowserBridgeMailboxError extends Error {
  constructor(
    readonly code: BrowserBridgeMailboxErrorCode,
    message: string
  ) {
    super(`[BROWSER_BRIDGE_${code.toUpperCase()}] ${message}`);
    this.name = 'BrowserBridgeMailboxError';
  }
}

const TERMINAL_STATUSES: ReadonlySet<BrowserBridgeRequestStatus> = new Set([
  'completed',
  'declined',
  'failed',
  'paused',
  'expired',
]);

export function isTerminalBrowserBridgeStatus(status: BrowserBridgeRequestStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

let requestValidator: ValidateFunction | null = null;

function formatErrors(validate: ValidateFunction): string[] {
  return (validate.errors || []).map((error) =>
    `${error.instancePath || '/'} ${error.message || 'schema violation'}`.trim()
  );
}

export function canonicalHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Schema + semantic validation of a stored or new request record. */
export function validateBrowserBridgeRequest(input: unknown): {
  valid: boolean;
  errors: string[];
  value?: BrowserBridgeRequest;
} {
  requestValidator ??= compileSchema(SCHEMA_PATH);
  if (!requestValidator(input)) return { valid: false, errors: formatErrors(requestValidator) };
  const value = input as BrowserBridgeRequest;
  const errors: string[] = [];
  if (value.scope.tenant_slug && !isValidTenantSlug(value.scope.tenant_slug)) {
    errors.push('scope.tenant_slug must be a tenant slug (reserved scope names are not tenants)');
  }
  const created = Date.parse(value.created_at);
  const expires = Date.parse(value.expires_at);
  if (!(expires > created) || expires - created > BROWSER_BRIDGE_MAX_TTL_MS) {
    errors.push('expires_at must be after created_at and at most 60 minutes later');
  }
  if (value.request_kind === 'observe_tab') {
    const origins = (value.payload as BrowserBridgeObservePayload).allowed_origins ?? [];
    if (origins.some((origin) => canonicalHttpOrigin(origin) !== origin)) {
      errors.push('payload.allowed_origins must be canonical http(s) origins');
    }
    if (value.scope.tenant_slug && origins.length === 0) {
      errors.push(TENANT_OBSERVE_ORIGINS_ERROR);
    }
  }
  if (value.request_kind === 'control_step') {
    const payload = value.payload as BrowserBridgeControlStepPayload;
    if (canonicalHttpOrigin(payload.origin) !== payload.origin) {
      errors.push('payload.origin must be a canonical http(s) origin');
    }
  }
  if (value.request_kind === 'notify') {
    const payload = value.payload as BrowserBridgeNotifyPayload;
    if (payload.level === 'approval_pending' && !payload.approval_request_id) {
      errors.push('approval_pending notify requires payload.approval_request_id');
    }
    if (payload.level === 'handoff_pending') {
      const cmd = String(payload.resume_command ?? '').trim();
      if (!cmd || !/^pnpm kyberion browser delegate handoff resume /u.test(cmd)) {
        errors.push(
          'handoff_pending notify requires resume_command starting with pnpm kyberion browser delegate handoff resume'
        );
      }
    }
    if (payload.progress && payload.progress.done > payload.progress.total) {
      errors.push('payload.progress.done must not exceed total');
    }
  }
  if (value.request_kind === 'credential_capture') {
    const payload = value.payload as BrowserBridgeCredentialCapturePayload;
    if (canonicalHttpOrigin(payload.origin) !== payload.origin) {
      errors.push('payload.origin must be a canonical http(s) origin');
    }
  }
  return errors.length > 0 ? { valid: false, errors } : { valid: true, errors: [], value };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function partitionDir(scope: BrowserBridgeScope): string {
  return pathResolver.rootResolve(
    path.posix.join(
      BROWSER_BRIDGE_MAILBOX_ROOT,
      ...storagePartitionSegments({ kind: 'tier', tier: scope.tier, tenant: scope.tenant_slug })
    )
  );
}

function requestPath(scope: BrowserBridgeScope, requestId: string): string {
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new BrowserBridgeMailboxError('invalid_input', `invalid request id: ${requestId}`);
  }
  return assertSafeRepositoryPath(path.join(partitionDir(scope), `${requestId}.json`), {
    allowMissingLeaf: true,
  });
}

function lockId(requestId: string): string {
  return `browser-bridge-mailbox-${requestId}`;
}

function writeRequest(record: BrowserBridgeRequest): void {
  const check = validateBrowserBridgeRequest(record);
  if (!check.valid) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      `invalid request ${record.request_id}: ${check.errors.join('; ')}`
    );
  }
  const filePath = requestPath(record.scope, record.request_id);
  safeMkdir(path.dirname(filePath), { recursive: true });
  writeJson(filePath, record);
}

/** Read one stored record; null when missing, invalid or misplaced (fail closed). */
function readRequestAt(scope: BrowserBridgeScope, requestId: string): BrowserBridgeRequest | null {
  let raw: unknown;
  try {
    raw = readJsonIfPresent<unknown>(requestPath(scope, requestId));
  } catch {
    return null;
  }
  const check = validateBrowserBridgeRequest(raw);
  if (!check.valid || !check.value) return null;
  const record = check.value;
  if (
    record.request_id !== requestId ||
    record.scope.tier !== scope.tier ||
    (record.scope.tenant_slug ?? undefined) !== (scope.tenant_slug ?? undefined)
  ) {
    return null;
  }
  return record;
}

/** Unlocked, unvalidated peek: true only when the stored record says it is terminal. */
function hasTerminalStatusOnDisk(scope: BrowserBridgeScope, requestId: string): boolean {
  try {
    const raw = readJsonIfPresent<{ status?: unknown }>(requestPath(scope, requestId));
    return (
      typeof raw?.status === 'string' &&
      TERMINAL_STATUSES.has(raw.status as BrowserBridgeRequestStatus)
    );
  } catch {
    return false;
  }
}

/** Every partition (tier × tenant|shared) present on disk that this process may list. */
function mailboxPartitions(): BrowserBridgeScope[] {
  const scopes: BrowserBridgeScope[] = [];
  for (const tier of STORAGE_DATA_TIERS) {
    const tierDir = pathResolver.rootResolve(path.posix.join(BROWSER_BRIDGE_MAILBOX_ROOT, tier));
    let names: string[];
    try {
      if (!safeExistsSync(tierDir)) continue;
      names = safeReaddir(tierDir);
    } catch {
      continue; // a tier this identity may not read is skipped, not fatal
    }
    for (const name of names.sort()) {
      if (name === UNTENANTED_PARTITION_SEGMENT) scopes.push({ tier });
      else if (isValidTenantSlug(name)) scopes.push({ tier, tenant_slug: name });
    }
  }
  return scopes;
}

/**
 * Cheap change detector for the host's mailbox watcher: request count plus
 * the newest mtime across all readable partitions. A new request file or a
 * status rewrite bumps the signature without reading any request body.
 */
export function browserBridgeMailboxSignature(): string {
  let count = 0;
  let newest = 0;
  for (const scope of mailboxPartitions()) {
    const dir = partitionDir(scope);
    let names: string[];
    try {
      names = safeReaddir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const stat = safeLstat(path.posix.join(dir, name));
        count += 1;
        if (stat.mtimeMs > newest) newest = stat.mtimeMs;
      } catch {
        /* vanished between listing and stat — ignore */
      }
    }
  }
  return `${count}:${newest}`;
}

function requestIdsIn(scope: BrowserBridgeScope): string[] {
  try {
    const dir = partitionDir(scope);
    if (!safeExistsSync(dir)) return [];
    return safeReaddir(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((id) => REQUEST_ID_PATTERN.test(id))
      .sort();
  } catch {
    return [];
  }
}

function findRequestScope(requestId: string): BrowserBridgeScope | null {
  for (const scope of mailboxPartitions()) {
    if (requestIdsIn(scope).includes(requestId)) return scope;
  }
  return null;
}

function isExpiredAt(record: BrowserBridgeRequest, now: Date): boolean {
  return Date.parse(record.expires_at) <= now.getTime();
}

function expireRecord(record: BrowserBridgeRequest, now: Date): BrowserBridgeRequest {
  const expired: BrowserBridgeRequest = {
    ...record,
    status: 'expired',
    response: { status: 'expired', responded_at: now.toISOString() },
  };
  writeRequest(expired);
  return expired;
}

/**
 * Re-read under the per-request lock and expire a non-terminal record whose
 * lifetime has passed. Returns the current record (or null when gone).
 */
function settleExpiry(scope: BrowserBridgeScope, requestId: string, now: Date) {
  return withLockSync(lockId(requestId), () => {
    const current = readRequestAt(scope, requestId);
    if (!current) return null;
    if (!isTerminalBrowserBridgeStatus(current.status) && isExpiredAt(current, now)) {
      return expireRecord(current, now);
    }
    return current;
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function defaultAssertTenant(tenantSlug: string): void {
  resolveTenant(tenantSlug);
}

/**
 * Validate a tier/tenant scope: confidential needs a tenant, a tenant must be
 * a slug (never a reserved scope name) registered in the tenant registry.
 * Shared by the mailbox and the native host's send_page.
 */
export function normalizeBrowserBridgeScope(
  scope: BrowserBridgeScope,
  options: BrowserBridgeMailboxOptions = {}
): BrowserBridgeScope {
  if (!scope || !STORAGE_DATA_TIERS.includes(scope.tier)) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      'scope.tier must be personal|confidential|public'
    );
  }
  const tenant = scope.tenant_slug?.trim().toLowerCase();
  if (tenant !== undefined && tenant !== '' && !isValidTenantSlug(tenant)) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      `scope.tenant_slug '${scope.tenant_slug}' is not a tenant slug (reserved scope names are not tenants)`
    );
  }
  if (scope.tier === 'confidential' && !tenant) {
    throw new BrowserBridgeMailboxError('invalid_input', 'confidential scope requires tenant_slug');
  }
  if (tenant) {
    try {
      (options.assertTenant ?? defaultAssertTenant)(tenant);
    } catch {
      // The registry's own message names repository paths; keep it off the wire.
      throw new BrowserBridgeMailboxError(
        'invalid_input',
        `tenant '${tenant}' is not a registered, operational tenant`
      );
    }
  }
  return tenant ? { tier: scope.tier, tenant_slug: tenant } : { tier: scope.tier };
}

/**
 * Redact, then clamp to the schema maxLength: a redaction token
 * (`[redacted-email]`) can be longer than what it replaces, and an input that
 * was valid as given must not fail because of redaction. Never ends on a
 * lone high surrogate.
 */
function redactAndClamp(value: string, max: number): string {
  const redacted = redactObservationText(value);
  if (redacted.length <= max) return redacted;
  const clipped = redacted.slice(0, max);
  const last = clipped.charCodeAt(clipped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
}

/**
 * Redact the free-text fields of an already schema-validated payload (lengths
 * were checked on the raw input) and clamp them back under maxLength.
 */
function redactPayload(
  kind: BrowserBridgeRequestKind,
  payload: BrowserBridgePayload
): BrowserBridgePayload {
  if (kind === 'local_infer') {
    const local = payload as BrowserBridgeLocalInferPayload;
    // The caller already governs the input; redact again so no PII shape
    // leaves Kyberion through the mailbox even if the caller forgot.
    return { ...local, input: redactAndClamp(local.input, PAYLOAD_TEXT_LIMITS.input) };
  }
  if (kind === 'observe_tab') {
    const observe = payload as BrowserBridgeObservePayload;
    return { ...observe, purpose: redactAndClamp(observe.purpose, PAYLOAD_TEXT_LIMITS.purpose) };
  }
  if (kind === 'control_step') {
    // Bounded vocabulary only — free-text fields are redacted, the step
    // identity/binding fields pass through untouched. Secret fills never keep
    // `value` in the mailbox JSON (side-channel only).
    const control = payload as BrowserBridgeControlStepPayload;
    const step = control.step;
    const secretFill = step.op === 'fill_ref' && step.value_secret === true;
    return {
      ...control,
      step: {
        ...step,
        ...(step.name ? { name: redactAndClamp(step.name, 300) } : {}),
        ...(step.label ? { label: redactAndClamp(step.label, 200) } : {}),
        ...(secretFill ? { value: undefined, value_secret: true } : {}),
      },
    };
  }
  if (kind === 'credential_capture') {
    const capture = payload as BrowserBridgeCredentialCapturePayload;
    return {
      ...capture,
      purpose: redactAndClamp(capture.purpose, PAYLOAD_TEXT_LIMITS.purpose),
      ...(capture.username_hint
        ? { username_hint: redactAndClamp(capture.username_hint, 200) }
        : {}),
    };
  }
  // notify: only the declared display fields survive (schema rejects extras);
  // it never carries page data, so redact its free text as well.
  const notify = payload as BrowserBridgeNotifyPayload;
  return {
    ...notify,
    title: redactAndClamp(notify.title, PAYLOAD_TEXT_LIMITS.title),
    body: redactAndClamp(notify.body, PAYLOAD_TEXT_LIMITS.body),
  };
}

/** Where a step's captured secrets are moved before the response persists. */
export const BROWSER_CONTROL_SECRET_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/secrets`;
/** Outbound fill_ref secrets — never written into mailbox JSON. */
export const BROWSER_CONTROL_FILL_SECRET_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/fill-secrets`;

function controlSecretPath(requestId: string): string {
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(path.posix.join(BROWSER_CONTROL_SECRET_ROOT, `${requestId}.json`)),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

function controlFillSecretPath(requestId: string): string {
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(
      path.posix.join(BROWSER_CONTROL_FILL_SECRET_ROOT, `${requestId}.json`)
    ),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

/** Read (and optionally delete) a step's captured secrets after the response landed. */
export function readBrowserControlSecrets(
  requestId: string,
  options: { delete?: boolean } = {}
): Record<string, string> | null {
  if (!REQUEST_ID_PATTERN.test(requestId)) return null;
  const file = controlSecretPath(requestId);
  if (!safeExistsSync(file)) return null;
  const parsed = readJsonIfPresent<{ secrets?: Record<string, string> }>(file);
  if (options.delete) {
    try {
      safeUnlink(file);
    } catch {
      /* best-effort scrub */
    }
  }
  return parsed?.secrets ?? null;
}

/** Persist a fill_ref value beside the mailbox (password/username sealed fills). */
export function writeBrowserControlFillSecret(requestId: string, value: string): void {
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new BrowserBridgeMailboxError('invalid_input', `invalid request id: ${requestId}`);
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new BrowserBridgeMailboxError('invalid_input', 'fill secret value is required');
  }
  if (value.length > 4000) {
    throw new BrowserBridgeMailboxError('invalid_input', 'fill secret value exceeds 4000 chars');
  }
  const file = controlFillSecretPath(requestId);
  safeMkdir(path.dirname(file));
  writeJson(file, { request_id: requestId, value });
}

export function peekBrowserControlFillSecret(requestId: string): string | null {
  if (!REQUEST_ID_PATTERN.test(requestId)) return null;
  const file = controlFillSecretPath(requestId);
  if (!safeExistsSync(file)) return null;
  const parsed = readJsonIfPresent<{ value?: string }>(file);
  return typeof parsed?.value === 'string' ? parsed.value : null;
}

/** An outbound fill secret is consumed within a step's timeout; older ones are leftovers. */
export const BROWSER_CONTROL_FILL_SECRET_MAX_AGE_MS = 10 * 60_000;

/**
 * Delete outbound fill secrets older than `maxAgeMs` — leftovers of a step that
 * never polled or a crashed run. Captured-secret files (`secrets/`) are left
 * alone: they wait for the operator to drain them. Returns the number removed.
 * BR-P3-07.
 */
export function sweepBrowserControlFillSecrets(
  now: Date = new Date(),
  maxAgeMs: number = BROWSER_CONTROL_FILL_SECRET_MAX_AGE_MS
): number {
  let removed = 0;
  const dir = pathResolver.rootResolve(BROWSER_CONTROL_FILL_SECRET_ROOT);
  if (!safeExistsSync(dir)) return 0;
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      if (now.getTime() - safeLstat(file).mtimeMs <= maxAgeMs) continue;
      safeUnlink(file);
      removed += 1;
    } catch {
      /* best-effort scrub */
    }
  }
  return removed;
}

/** Read + delete outbound fill secret (after execute / respond). */
export function takeBrowserControlFillSecret(requestId: string): string | null {
  if (!REQUEST_ID_PATTERN.test(requestId)) return null;
  const file = controlFillSecretPath(requestId);
  if (!safeExistsSync(file)) return null;
  const parsed = readJsonIfPresent<{ value?: string }>(file);
  try {
    safeUnlink(file);
  } catch {
    /* best-effort scrub */
  }
  return typeof parsed?.value === 'string' ? parsed.value : null;
}

/**
 * Extension-facing view with fill_ref secrets materialized for this poll only.
 * Mailbox JSON on disk stays value-free when `value_secret` is set.
 */
export function toBrowserBridgeRequestViewWithFillSecrets(
  record: BrowserBridgeRequest
): BrowserBridgeRequestView {
  const view = toBrowserBridgeRequestView(record);
  if (view.request_kind !== 'control_step') return view;
  const payload = view.payload as BrowserBridgeControlStepPayload;
  if (payload.step.op !== 'fill_ref' || payload.step.value_secret !== true) return view;
  const secret = peekBrowserControlFillSecret(record.request_id);
  if (secret == null) return view;
  return {
    ...view,
    payload: {
      ...payload,
      step: {
        ...payload.step,
        value: secret,
        value_secret: true,
      },
    },
  };
}

/**
 * A control_step result may carry `secret_values` — token-shaped strings the
 * operator asked the page for (e.g. xapp-/xoxb- Slack tokens). They must not
 * persist in the mailbox record, the journal, or the audit chain, so they are
 * moved to a sibling secrets file and the record keeps only their names.
 */
function normalizeControlStepResult(
  record: BrowserBridgeRequest,
  result: Record<string, unknown>,
  origin: string | undefined
): { result: Record<string, unknown>; origin?: string } {
  const payload = record.payload as BrowserBridgeControlStepPayload;
  const step = result.step;
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      'control_step result needs a step echo'
    );
  }
  const echo = step as Record<string, unknown>;
  if (echo.step_id !== payload.step.step_id || echo.op !== payload.step.op) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      'control_step result step must echo the request step'
    );
  }
  if (origin !== undefined && origin !== payload.origin) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      `control_step origin ${origin} does not match the session origin`
    );
  }
  const secrets: Record<string, string> = {};
  const captured: string[] = [];
  const rawSecrets = result.secret_values;
  if (Array.isArray(rawSecrets)) {
    for (const entry of rawSecrets.slice(0, 8)) {
      const name = cleanString((entry as Record<string, unknown>)?.name, 60);
      const value = (entry as Record<string, unknown>)?.value;
      if (name && typeof value === 'string' && value.length > 0 && value.length <= 4096) {
        secrets[name] = value;
        captured.push(name);
      }
    }
  }
  const rest = { ...result };
  delete rest.secret_values;
  const normalized = redactDeep(rest) as Record<string, unknown>;
  if (captured.length > 0) {
    const file = controlSecretPath(record.request_id);
    safeMkdir(path.dirname(file));
    writeJson(file, { request_id: record.request_id, secrets });
    normalized.secret_capture = captured;
  }
  return { result: normalized, ...(origin ? { origin } : {}) };
}

/** Validate and store a new request; returns the stored record (status `pending`). */
export function enqueueBrowserBridgeRequest(
  input: EnqueueBrowserBridgeRequestInput,
  options: BrowserBridgeMailboxOptions = {}
): BrowserBridgeRequest {
  const now = options.now ?? new Date();
  const ttl = input.ttl_ms ?? BROWSER_BRIDGE_DEFAULT_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > BROWSER_BRIDGE_MAX_TTL_MS) {
    throw new BrowserBridgeMailboxError('invalid_input', 'ttl must be > 0 and at most 60 minutes');
  }
  const scope = normalizeBrowserBridgeScope(input.scope, options);
  if (!input.payload || typeof input.payload !== 'object') {
    throw new BrowserBridgeMailboxError('invalid_input', 'payload must be an object');
  }
  if (
    input.request_kind === 'observe_tab' &&
    scope.tenant_slug &&
    !((input.payload as BrowserBridgeObservePayload).allowed_origins?.length ?? 0)
  ) {
    throw new BrowserBridgeMailboxError('invalid_input', TENANT_OBSERVE_ORIGINS_ERROR);
  }
  const raw: BrowserBridgeRequest = {
    kind: BROWSER_BRIDGE_REQUEST_KIND,
    request_id: `BBR-${randomUUID()}`,
    request_kind: input.request_kind,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttl).toISOString(),
    requested_by: {
      actor_id: String(input.requested_by?.actor_id ?? '').trim(),
      ...(input.requested_by?.mission_id ? { mission_id: input.requested_by.mission_id } : {}),
    },
    scope,
    payload: input.payload,
    status: 'pending',
  };
  // Validate the caller's input as given (lengths included), then redact;
  // writeRequest re-validates the redacted, clamped record.
  const check = validateBrowserBridgeRequest(raw);
  if (!check.valid) throw new BrowserBridgeMailboxError('invalid_input', check.errors.join('; '));
  const record: BrowserBridgeRequest = {
    ...raw,
    payload: redactPayload(raw.request_kind, raw.payload),
  };
  writeRequest(record);
  try {
    auditChain.record({
      agentId: record.requested_by.actor_id,
      action: 'browser_bridge_request',
      operation: `browser:bridge:enqueue:${record.request_kind}`,
      result: 'completed',
      reason: `Queued ${record.request_kind} request for the Chrome extension`,
      metadata: {
        request_id: record.request_id,
        request_kind: record.request_kind,
        tier: scope.tier,
        ...(scope.tenant_slug ? { tenant_slug: scope.tenant_slug } : {}),
        ...(record.requested_by.mission_id ? { mission_id: record.requested_by.mission_id } : {}),
        expires_at: record.expires_at,
      },
    });
  } catch {
    /* audit enrichment is best-effort */
  }
  return record;
}

/** Load a request by id from any partition this process may read; expiry is settled first. */
export function loadBrowserBridgeRequest(
  requestId: string,
  options: { now?: Date } = {}
): BrowserBridgeRequest | null {
  if (!REQUEST_ID_PATTERN.test(requestId)) return null;
  const scope = findRequestScope(requestId);
  if (!scope) return null;
  return settleExpiry(scope, requestId, options.now ?? new Date());
}

/**
 * Requests the extension may show: pending or delivered and unexpired, oldest
 * first. Marks pending → delivered and sweeps lapsed requests to `expired`.
 */
export function listDeliverableBrowserBridgeRequests(
  options: { now?: Date } = {}
): BrowserBridgeRequest[] {
  const now = options.now ?? new Date();
  const out: BrowserBridgeRequest[] = [];
  for (const scope of mailboxPartitions()) {
    for (const id of requestIdsIn(scope)) {
      // Terminal is final (nothing moves a record out of it), so an unlocked
      // status peek is enough to skip it — no lock, no schema validation.
      // Anything else (or an unreadable file) takes the locked path below.
      if (hasTerminalStatusOnDisk(scope, id)) continue;
      let record: BrowserBridgeRequest | null;
      try {
        record = withLockSync(lockId(id), () => {
          const current = readRequestAt(scope, id);
          if (!current || isTerminalBrowserBridgeStatus(current.status)) return null;
          if (isExpiredAt(current, now)) {
            expireRecord(current, now);
            return null;
          }
          if (current.status === 'pending') {
            const delivered: BrowserBridgeRequest = {
              ...current,
              status: 'delivered',
              delivered_at: now.toISOString(),
            };
            writeRequest(delivered);
            return delivered;
          }
          return current;
        });
      } catch {
        continue; // one unreadable/locked record must not blind the whole poll
      }
      if (record) out.push(record);
    }
  }
  return out.sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.request_id.localeCompare(b.request_id)
  );
}

/** Extension-facing view (drops the response and delivery bookkeeping). */
export function toBrowserBridgeRequestView(record: BrowserBridgeRequest): BrowserBridgeRequestView {
  return {
    request_id: record.request_id,
    request_kind: record.request_kind,
    created_at: record.created_at,
    expires_at: record.expires_at,
    requested_by: { ...record.requested_by },
    scope: { ...record.scope },
    payload: record.payload,
    status: record.status === 'pending' ? 'pending' : 'delivered',
  };
}

/**
 * Redact every string — object keys included (an extraction keyed by an
 * email is still an email) — and clip below depth 8. Keys that collide after
 * redaction keep the first entry's key; later ones get ` (2)`, ` (3)`, … in
 * input order, so the output is deterministic and nothing is dropped.
 */
function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (typeof value === 'string') return redactObservationText(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const used = new Set<string>();
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const base = redactObservationText(key);
      let unique = base;
      for (let n = 2; used.has(unique); n += 1) unique = `${base} (${n})`;
      used.add(unique);
      Object.defineProperty(out, unique, {
        value: redactDeep(item, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function cleanString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? redactObservationText(trimmed).slice(0, max) : undefined;
}

function normalizeWebMcpTools(value: unknown): Array<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > BROWSER_BRIDGE_MAX_WEBMCP_TOOLS) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      `webmcp_tools must be an array of at most ${BROWSER_BRIDGE_MAX_WEBMCP_TOOLS} tools`
    );
  }
  return value.map((tool) => {
    const name = cleanString((tool as Record<string, unknown>)?.name, 120);
    if (!name) throw new BrowserBridgeMailboxError('invalid_response', 'webmcp tool needs a name');
    const description = cleanString((tool as Record<string, unknown>).description, 500);
    const keys = (tool as Record<string, unknown>).input_keys;
    const inputKeys = Array.isArray(keys)
      ? keys
          .slice(0, 32)
          .map((key) => cleanString(key, 80))
          .filter((key): key is string => Boolean(key))
      : [];
    // Names, descriptions and schema keys only — tools are never invoked.
    return { name, ...(description ? { description } : {}), input_keys: inputKeys };
  });
}

function normalizeObserveResult(
  record: BrowserBridgeRequest,
  result: Record<string, unknown>,
  origin: string | undefined
): { result: Record<string, unknown>; origin: string } {
  const validation = validateBrowserExtensionObservation(result.observation);
  if (!validation.value) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      `observation invalid: ${validation.errors.join('; ')}`
    );
  }
  const observation = validation.value;
  if (
    observation.procedure_id !== BROWSER_BRIDGE_OBSERVE_PROCEDURE_ID ||
    observation.recording_id !== record.request_id ||
    observation.lease_id !== `LEASE-${record.request_id}`
  ) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      `observation must be bound to the request (procedure_id=${BROWSER_BRIDGE_OBSERVE_PROCEDURE_ID}, recording_id=<request_id>, lease_id=LEASE-<request_id>)`
    );
  }
  const allowed = (record.payload as BrowserBridgeObservePayload).allowed_origins ?? [];
  if (allowed.length > 0 && !allowed.includes(observation.origin)) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      `observation origin ${observation.origin} is not in allowed_origins`
    );
  }
  if (origin !== undefined && origin !== observation.origin) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      'origin does not match observation.origin'
    );
  }
  const webmcpTools = normalizeWebMcpTools(result.webmcp_tools);
  return {
    origin: observation.origin,
    result: {
      observation: {
        ...observation,
        fields: observation.fields.map((field) => ({
          ...field,
          name: redactObservationText(field.name),
          text: redactObservationText(field.text),
        })),
      },
      ...(webmcpTools ? { webmcp_tools: webmcpTools } : {}),
    },
  };
}

function normalizeLocalInferResult(
  record: BrowserBridgeRequest,
  result: Record<string, unknown>
): Record<string, unknown> {
  if (result.executable !== false) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      'local_infer result must declare executable: false'
    );
  }
  const task = (record.payload as BrowserBridgeLocalInferPayload).task;
  if (result.task !== task) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      `local_infer result task must be '${task}'`
    );
  }
  const provider = cleanString(result.provider, 80);
  if (!provider)
    throw new BrowserBridgeMailboxError('invalid_response', 'local_infer result needs a provider');
  const output = result.output;
  if (
    typeof output !== 'string' &&
    (output === null || typeof output !== 'object' || Array.isArray(output))
  ) {
    throw new BrowserBridgeMailboxError(
      'invalid_response',
      'local_infer output must be a string or object'
    );
  }
  return {
    provider,
    task,
    output: redactDeep(output),
    truncated: result.truncated === true,
    executable: false,
  };
}

/**
 * Record the extension's answer. Rejects unknown, expired and already
 * terminal requests; validates and re-redacts the result per request kind.
 */
export function respondBrowserBridgeRequest(
  requestId: string,
  response: BrowserBridgeRespondInput,
  options: { now?: Date } = {}
): BrowserBridgeRequest {
  const now = options.now ?? new Date();
  if (!REQUEST_ID_PATTERN.test(String(requestId))) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      `invalid request id: ${String(requestId)}`
    );
  }
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(response ?? null), 'utf8');
  } catch {
    throw new BrowserBridgeMailboxError('invalid_response', 'response is not serializable');
  }
  if (size > BROWSER_BRIDGE_MAX_RESPONSE_BYTES) {
    throw new BrowserBridgeMailboxError(
      'too_large',
      `response is ${size} bytes; the cap is ${BROWSER_BRIDGE_MAX_RESPONSE_BYTES}`
    );
  }
  if (!response || !['completed', 'declined', 'failed', 'paused'].includes(response.status)) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      'status must be completed|declined|failed|paused'
    );
  }
  const scope = findRequestScope(requestId);
  if (!scope) throw new BrowserBridgeMailboxError('not_found', `unknown request ${requestId}`);

  return withLockSync(lockId(requestId), () => {
    const current = readRequestAt(scope, requestId);
    if (!current) throw new BrowserBridgeMailboxError('not_found', `unknown request ${requestId}`);
    if (isTerminalBrowserBridgeStatus(current.status)) {
      throw new BrowserBridgeMailboxError(
        current.status === 'expired' ? 'expired' : 'terminal',
        `request ${requestId} is already ${current.status}`
      );
    }
    if (isExpiredAt(current, now)) {
      expireRecord(current, now);
      throw new BrowserBridgeMailboxError('expired', `request ${requestId} has expired`);
    }

    const origin =
      response.origin === undefined ? undefined : canonicalHttpOrigin(String(response.origin));
    if (response.origin !== undefined && origin !== response.origin) {
      throw new BrowserBridgeMailboxError(
        'invalid_response',
        'origin must be a canonical http(s) origin'
      );
    }
    let record: BrowserBridgeResponseRecord;
    if (response.status === 'completed') {
      if (current.request_kind === 'credential_capture') {
        throw new BrowserBridgeMailboxError(
          'invalid_response',
          'credential_capture completes only via register_site_credential (password must not enter respond_request)'
        );
      }
      const raw = response.result;
      if (current.request_kind === 'notify') {
        if (raw !== undefined) {
          throw new BrowserBridgeMailboxError('invalid_response', 'notify takes no result');
        }
        record = { status: 'completed', responded_at: now.toISOString() };
      } else {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new BrowserBridgeMailboxError(
            'invalid_response',
            'completed response needs a result object'
          );
        }
        if (current.request_kind === 'observe_tab') {
          const normalized = normalizeObserveResult(
            current,
            raw as Record<string, unknown>,
            origin ?? undefined
          );
          record = {
            status: 'completed',
            result: normalized.result,
            responded_at: now.toISOString(),
            origin: normalized.origin,
          };
        } else if (current.request_kind === 'control_step') {
          const normalized = normalizeControlStepResult(
            current,
            raw as Record<string, unknown>,
            origin ?? undefined
          );
          record = {
            status: 'completed',
            result: normalized.result,
            responded_at: now.toISOString(),
            ...(normalized.origin ? { origin: normalized.origin } : {}),
          };
        } else {
          record = {
            status: 'completed',
            result: normalizeLocalInferResult(current, raw as Record<string, unknown>),
            responded_at: now.toISOString(),
            ...(origin ? { origin } : {}),
          };
        }
      }
    } else if (response.status === 'paused') {
      // Human gate (MFA / host permission) — not a hard failure; optional result
      // carries pause_kind / mfa for journal + drive branching.
      if (current.request_kind !== 'control_step') {
        throw new BrowserBridgeMailboxError(
          'invalid_response',
          'paused is only valid for control_step'
        );
      }
      const error = cleanString(response.error, 1000);
      const raw = response.result;
      let pauseResult: Record<string, unknown> | undefined;
      if (raw !== undefined) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new BrowserBridgeMailboxError(
            'invalid_response',
            'paused result must be an object when present'
          );
        }
        pauseResult = normalizeControlStepResult(
          current,
          raw as Record<string, unknown>,
          origin ?? undefined
        ).result;
      }
      record = {
        status: 'paused',
        ...(error ? { error } : {}),
        ...(pauseResult ? { result: pauseResult } : {}),
        responded_at: now.toISOString(),
        ...(origin ? { origin } : {}),
      };
    } else {
      if (response.result !== undefined) {
        throw new BrowserBridgeMailboxError(
          'invalid_response',
          `${response.status} takes no result`
        );
      }
      const error = cleanString(response.error, 1000);
      record = {
        status: response.status,
        ...(error ? { error } : {}),
        responded_at: now.toISOString(),
        ...(origin ? { origin } : {}),
      };
    }
    const updated: BrowserBridgeRequest = { ...current, status: record.status, response: record };
    writeRequest(updated);
    // Outbound fill secrets are single-use; scrub once the step terminals.
    takeBrowserControlFillSecret(requestId);
    return updated;
  });
}

/**
 * Enqueue a Muse-style credential capture: Side Panel shows a dialog; the
 * operator submits username/password through `registerBrowserBridgeCredentialCapture`.
 */
export function requestBrowserBridgeCredentialCapture(input: {
  origin: string;
  purpose?: string;
  username_hint?: string;
  job_id?: string;
  requested_by: { actor_id: string; mission_id?: string };
  scope?: BrowserBridgeScope;
  ttl_ms?: number;
}): BrowserBridgeRequest {
  const origin = canonicalHttpOrigin(input.origin);
  if (!origin) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      'origin must be a canonical http(s) origin'
    );
  }
  const purpose = (input.purpose ?? `Login credentials for ${origin}`).trim();
  if (!purpose) {
    throw new BrowserBridgeMailboxError('invalid_input', 'purpose is required');
  }
  // The captured card is bound to this job (BR-P3-05); a malformed id would
  // only surface after the operator typed the password, so refuse it here.
  if (input.job_id && !/^BOD-[0-9a-f-]{36}$/u.test(input.job_id)) {
    throw new BrowserBridgeMailboxError('invalid_input', 'job_id must be a BOD-… job id');
  }
  return enqueueBrowserBridgeRequest({
    request_kind: 'credential_capture',
    payload: {
      origin,
      purpose: purpose.slice(0, 300),
      ...(input.username_hint?.trim()
        ? { username_hint: input.username_hint.trim().slice(0, 200) }
        : {}),
      ...(input.job_id ? { job_id: input.job_id } : {}),
    },
    requested_by: input.requested_by,
    scope: input.scope ?? { tier: 'personal' },
    ttl_ms: input.ttl_ms,
  });
}

/**
 * Seal username/password into a BCRD card and complete the capture request.
 * Password is accepted only here (native-host path), never via respond_request.
 */
export function registerBrowserBridgeCredentialCapture(input: {
  request_id: string;
  username: string;
  password: string;
  created_by?: string;
  now?: Date;
}): {
  request: BrowserBridgeRequest;
  credential: BrowserSiteCredentialPublicView;
} {
  const now = input.now ?? new Date();
  const username = input.username.trim();
  const password = input.password;
  if (!username) {
    throw new BrowserBridgeMailboxError('invalid_input', 'username is required');
  }
  if (!password) {
    throw new BrowserBridgeMailboxError('invalid_input', 'password is required');
  }
  if (!REQUEST_ID_PATTERN.test(String(input.request_id))) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      `invalid request id: ${String(input.request_id)}`
    );
  }
  const scope = findRequestScope(input.request_id);
  if (!scope) {
    throw new BrowserBridgeMailboxError('not_found', `unknown request ${input.request_id}`);
  }

  return withLockSync(lockId(input.request_id), () => {
    const current = readRequestAt(scope, input.request_id);
    if (!current) {
      throw new BrowserBridgeMailboxError('not_found', `unknown request ${input.request_id}`);
    }
    if (current.request_kind !== 'credential_capture') {
      throw new BrowserBridgeMailboxError(
        'invalid_input',
        `request ${input.request_id} is ${current.request_kind}, not credential_capture`
      );
    }
    if (isTerminalBrowserBridgeStatus(current.status)) {
      throw new BrowserBridgeMailboxError(
        current.status === 'expired' ? 'expired' : 'terminal',
        `request ${input.request_id} is already ${current.status}`
      );
    }
    if (isExpiredAt(current, now)) {
      expireRecord(current, now);
      throw new BrowserBridgeMailboxError('expired', `request ${input.request_id} has expired`);
    }
    const payload = current.payload as BrowserBridgeCredentialCapturePayload;
    const credential = registerBrowserSiteCredential({
      origin: payload.origin,
      username,
      password,
      created_by: input.created_by ?? current.requested_by.actor_id,
      ...(payload.job_id ? { bound_job_id: payload.job_id } : {}),
      // The capture request's tenant scope carries over to the sealed card (BR-P3-02).
      ...(current.scope.tenant_slug ? { tenant_slug: current.scope.tenant_slug } : {}),
      now,
    });
    const response: BrowserBridgeResponseRecord = {
      status: 'completed',
      responded_at: now.toISOString(),
      origin: payload.origin,
      result: {
        handle_id: credential.handle_id,
        origin: credential.origin,
        username: credential.username,
        created_at: credential.created_at,
        ...(payload.job_id ? { job_id: payload.job_id } : {}),
      },
    };
    const updated: BrowserBridgeRequest = {
      ...current,
      status: 'completed',
      response,
    };
    writeRequest(updated);
    return { request: updated, credential };
  });
}

/**
 * Side Panel copyable handoff: MFA / host-permission / CAPTCHA resume command.
 */
export function requestBrowserBridgeHandoffNotify(input: {
  title: string;
  body: string;
  resume_command: string;
  requested_by: { actor_id: string; mission_id?: string };
  scope?: BrowserBridgeScope;
  ttl_ms?: number;
}): BrowserBridgeRequest {
  const resume = input.resume_command.trim();
  if (!/^pnpm kyberion browser delegate handoff resume /u.test(resume)) {
    throw new BrowserBridgeMailboxError(
      'invalid_input',
      'resume_command must start with pnpm kyberion browser delegate handoff resume'
    );
  }
  return enqueueBrowserBridgeRequest({
    request_kind: 'notify',
    payload: {
      level: 'handoff_pending',
      title: input.title.trim().slice(0, 120) || 'Human actuation required',
      body: input.body.trim().slice(0, 1000),
      resume_command: resume.slice(0, 400),
    },
    requested_by: input.requested_by,
    scope: input.scope ?? { tier: 'personal' },
    ttl_ms: input.ttl_ms,
  });
}

/**
 * Wait until the request reaches a terminal status (or its lifetime ends).
 * Returns the terminal record; on timeout returns the current, non-terminal one.
 */
export async function awaitBrowserBridgeResponse(
  requestId: string,
  options: {
    timeoutMs?: number;
    pollMs?: number;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<BrowserBridgeRequest> {
  const clock = options.now ?? (() => new Date());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = Math.max(0, options.timeoutMs ?? BROWSER_BRIDGE_DEFAULT_TTL_MS);
  const pollMs = Math.max(50, options.pollMs ?? 1000);
  const deadline = clock().getTime() + timeoutMs;
  for (;;) {
    const record = loadBrowserBridgeRequest(requestId, { now: clock() });
    if (!record) throw new BrowserBridgeMailboxError('not_found', `unknown request ${requestId}`);
    if (isTerminalBrowserBridgeStatus(record.status)) return record;
    const remaining = deadline - clock().getTime();
    if (remaining <= 0) return record;
    await sleep(Math.min(pollMs, remaining));
  }
}

/**
 * Pending approvals as a read-only summary for the extension's inbox. There is
 * no decision capability here: deciding stays on the authenticated approval
 * path (`pnpm kyberion approvals --approve <id>`).
 */
export function listPendingApprovalsForBridge(
  options: { now?: Date; limit?: number; list?: () => ApprovalRequestRecord[] } = {}
): BrowserBridgeApprovalSummary[] {
  const now = (options.now ?? new Date()).getTime();
  const limit = Math.min(
    MAX_APPROVAL_SUMMARIES,
    Math.max(1, options.limit ?? MAX_APPROVAL_SUMMARIES)
  );
  const records = (options.list ?? (() => listApprovalRequests({ status: 'pending' })))();
  return records
    .filter((record) => record.status === 'pending' && !isApprovalRequestExpired(record, now))
    .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))
    .slice(0, limit)
    .map((record) => ({
      request_id: record.id,
      title: redactObservationText(String(record.title ?? '')).slice(0, 200),
      risk: String(record.severity ?? 'medium'),
      requested_at: record.requestedAt,
      ...(record.expiresAt ? { expires_at: record.expiresAt } : {}),
      approve_command: `pnpm kyberion approvals --approve ${record.id}`,
      ...(record.channel === BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL ||
      record.storageChannel === BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL
        ? { gate_kind: 'browser_operator_confirm' as const }
        : {}),
    }));
}
