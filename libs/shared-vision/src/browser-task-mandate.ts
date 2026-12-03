/**
 * Browser task mandates — one human approval that covers a set of origins for
 * a task, so the operator is not asked once per origin.
 *
 * A mandate is a pending/active/revoked record backed by ONE approval request
 * (channel `browser-mandate`). The approval store stays the source of truth for
 * whether the human said yes: `getBrowserTaskMandate` derives the effective
 * status from it and never writes approval state. Each origin in an active
 * mandate can mint its own `BrowserControlSession` (same approval_request_id,
 * different origin) via `mintSessionForMandate`; the sessions keep their own
 * lease/step-admission model, and Chrome host access per origin is still
 * granted once in the Side Panel.
 *
 * Storage: `active/shared/runtime/browser-control/mandates/<mandate_id>.json`
 * — flat, operator-local runtime state (same trust model as the sessions).
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import { createApprovalRequest } from '@agent/core/governance/approval-store';
import { loadApprovalRequest } from '@agent/core/governance/approval-store-reader';
import { approvalRequesterActorId } from '@agent/core/governance/approval-requester';
import { resolveCliApprovalRequester } from '@agent/core/governance/cli-operator-principal';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
} from '@agent/core/secure-io';
import { canonicalHttpOrigin } from './browser-bridge-mailbox.js';
import {
  appendBrowserControlJournal,
  BROWSER_CONTROL_MAX_TTL_MS,
  mintBrowserControlSession,
  type BrowserControlSession,
} from './browser-control-sessions.js';

export const BROWSER_TASK_MANDATE_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/mandates`;
export const BROWSER_MANDATE_APPROVAL_CHANNEL = 'browser-mandate';

export const BROWSER_MANDATE_MAX_ORIGINS = 10;
export const BROWSER_MANDATE_MAX_PAYEES = 20;
export const BROWSER_MANDATE_MAX_PAYEE_LENGTH = 120;
/** Overall ceiling on any mandate lifetime, whatever the profile allows. */
export const BROWSER_MANDATE_ABSOLUTE_MAX_TTL_MIN = 120;

export type BrowserMandateRiskProfile = 'convenience' | 'financial_strict';

const BROWSER_RISK_POLICY_PATH = 'knowledge/product/governance/browser-risk-policy.json';
/**
 * Fallback TTLs (minutes) — mirror `profiles.<name>.mandate.max_ttl_minutes` in
 * knowledge/product/governance/browser-risk-policy.json, which wins when readable.
 */
const FALLBACK_MAX_TTL_MIN: Record<BrowserMandateRiskProfile, number> = {
  convenience: 60,
  financial_strict: 30,
};

export interface BrowserTaskMandate {
  mandate_id: string;
  label?: string;
  origins: string[];
  payees?: string[];
  max_amount_jpy?: number;
  risk_profile: BrowserMandateRiskProfile;
  created_at: string;
  expires_at: string;
  requested_by: { actor_id: string; mission_id?: string };
  approval_request_id: string;
  status: 'pending' | 'active' | 'revoked';
  revoked_at?: string;
}

export type BrowserTaskMandateEffectiveStatus = 'pending' | 'active' | 'revoked' | 'expired';

/** A stored mandate carrying its effective (derived) status. */
export type BrowserTaskMandateView = Omit<BrowserTaskMandate, 'status'> & {
  status: BrowserTaskMandateEffectiveStatus;
};

const MANDATE_ID_PATTERN = /^MND-[0-9a-f-]{36}$/u;

function mandateDir(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(BROWSER_TASK_MANDATE_ROOT), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function mandatePath(mandateId: string): string {
  if (!MANDATE_ID_PATTERN.test(mandateId)) {
    throw new Error(`[BROWSER_MANDATE_INVALID] malformed mandate_id`);
  }
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(path.posix.join(BROWSER_TASK_MANDATE_ROOT, `${mandateId}.json`)),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

function saveMandate(mandate: BrowserTaskMandate): void {
  const file = mandatePath(mandate.mandate_id);
  safeMkdir(path.dirname(file));
  writeJson(file, mandate);
}

function loadStoredMandate(mandateId: string): BrowserTaskMandate | null {
  const record = readJsonIfPresent<BrowserTaskMandate>(mandatePath(mandateId));
  if (!record || record.mandate_id !== mandateId) return null;
  return record;
}

/** Max TTL (minutes) for a profile: the risk policy when readable, else the fallback. */
export function browserMandateMaxTtlMinutes(profile: BrowserMandateRiskProfile): number {
  let configured: unknown;
  try {
    const policy = readJsonIfPresent<{
      profiles?: Record<string, { mandate?: { max_ttl_minutes?: unknown } }>;
    }>(pathResolver.rootResolve(BROWSER_RISK_POLICY_PATH));
    configured = policy?.profiles?.[profile]?.mandate?.max_ttl_minutes;
  } catch {
    configured = undefined;
  }
  const minutes =
    typeof configured === 'number' && Number.isInteger(configured) && configured > 0
      ? configured
      : FALLBACK_MAX_TTL_MIN[profile];
  return Math.min(minutes, BROWSER_MANDATE_ABSOLUTE_MAX_TTL_MIN);
}

function invalid(message: string): never {
  throw new Error(`[BROWSER_MANDATE_INVALID] ${message}`);
}

function normalizeOrigins(raw: string[]): string[] {
  const origins: string[] = [];
  for (const entry of raw) {
    const origin = canonicalHttpOrigin(String(entry).trim());
    if (!origin) invalid(`"${entry}" is not a canonical http(s) origin`);
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (origins.length < 1 || origins.length > BROWSER_MANDATE_MAX_ORIGINS) {
    invalid(`a mandate needs 1..${BROWSER_MANDATE_MAX_ORIGINS} origins (got ${origins.length})`);
  }
  return origins;
}

function normalizePayees(raw: string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  const payees: string[] = [];
  for (const entry of raw) {
    const payee = String(entry).trim();
    if (!payee) continue;
    if (payee.length > BROWSER_MANDATE_MAX_PAYEE_LENGTH) {
      invalid(`payee exceeds ${BROWSER_MANDATE_MAX_PAYEE_LENGTH} characters`);
    }
    if (!payees.includes(payee)) payees.push(payee);
  }
  if (payees.length > BROWSER_MANDATE_MAX_PAYEES) {
    invalid(`at most ${BROWSER_MANDATE_MAX_PAYEES} payees are allowed`);
  }
  return payees.length > 0 ? payees : undefined;
}

/** Ask the operator for one approval covering a set of origins for a task. */
export function requestBrowserTaskMandate(input: {
  origins: string[];
  label?: string;
  payees?: string[];
  max_amount_jpy?: number;
  risk_profile?: BrowserMandateRiskProfile;
  ttl_min?: number;
  actor: { actor_id: string; mission_id?: string };
  now?: Date;
}): { mandate_id: string; approval_request_id: string; origins: string[]; expires_at: string } {
  const now = input.now ?? new Date();
  const risk_profile = input.risk_profile ?? 'convenience';
  if (risk_profile !== 'convenience' && risk_profile !== 'financial_strict') {
    invalid('risk_profile must be convenience|financial_strict');
  }
  const origins = normalizeOrigins(input.origins ?? []);
  const payees = normalizePayees(input.payees);
  if (
    input.max_amount_jpy !== undefined &&
    (!Number.isSafeInteger(input.max_amount_jpy) || input.max_amount_jpy <= 0)
  ) {
    invalid('max_amount_jpy must be a positive integer');
  }
  const maxTtlMin = browserMandateMaxTtlMinutes(risk_profile);
  const ttlMin = input.ttl_min ?? maxTtlMin;
  if (!Number.isInteger(ttlMin) || ttlMin <= 0) invalid('ttl_min must be a positive integer');
  if (ttlMin > maxTtlMin) {
    invalid(`ttl_min ${ttlMin} exceeds the ${risk_profile} maximum of ${maxTtlMin} minutes`);
  }
  const label = input.label?.trim() || undefined;

  const mandate_id = `MND-${randomUUID()}`;
  const expires_at = new Date(now.getTime() + ttlMin * 60_000).toISOString();
  const requester = resolveCliApprovalRequester({ legacy: input.actor.actor_id });
  const severity = risk_profile === 'financial_strict' || input.max_amount_jpy ? 'high' : 'medium';
  const record = createApprovalRequest('mission_controller', {
    channel: BROWSER_MANDATE_APPROVAL_CHANNEL,
    threadTs: `browser-mandate-${Date.now()}`,
    correlationId: `browser-mandate:${mandate_id}`,
    requestedBy: requester.requestedBy,
    ...(requester.displayName ? { requestedByDisplayName: requester.displayName } : {}),
    kind: 'mission_gate',
    draft: {
      title: `Browser task mandate: ${label ?? origins[0]}${origins.length > 1 ? ` (+${origins.length - 1})` : ''}`,
      summary:
        `Allow CLI-driven browser control of ${origins.length} origin(s) for one task ` +
        `(${origins.join(', ')})` +
        `${payees ? `; payees: ${payees.join(', ')}` : ''}` +
        `${input.max_amount_jpy ? `; max amount: ${input.max_amount_jpy} JPY` : ''}` +
        `; ${risk_profile}; up to ${ttlMin} minutes.`,
      details: [
        'Origins:',
        ...origins.map((origin) => `  ${origin}`),
        ...(payees ? ['Payees:', ...payees.map((payee) => `  ${payee}`)] : []),
        ...(input.max_amount_jpy ? [`Max amount: ${input.max_amount_jpy} JPY`] : []),
        `Profile: ${risk_profile}`,
        `TTL: ${ttlMin} minutes`,
        ...(label ? [`Label: ${label}`] : []),
        ...(input.actor.mission_id ? [`Mission: ${input.actor.mission_id}`] : []),
      ].join('\n'),
      severity,
    },
    requestedByContext: {
      surface: 'terminal',
      actorId: approvalRequesterActorId(requester),
      actorRole: 'browser-mandate-cli',
    },
    justification: {
      reason:
        'One approval covers all listed origins for this task; each origin still needs Chrome host access granted once in the Side Panel.',
      impactSummary:
        `Drives the operator's Chrome on ${origins.length} origin(s) for up to ${ttlMin} minutes ` +
        `with the schema-bounded step vocabulary; high-risk steps still ask individually.`,
      requestedEffects: origins.map((origin) => `browser-mandate-origin:${origin}`),
    },
  });

  saveMandate({
    mandate_id,
    ...(label ? { label } : {}),
    origins,
    ...(payees ? { payees } : {}),
    ...(input.max_amount_jpy ? { max_amount_jpy: input.max_amount_jpy } : {}),
    risk_profile,
    created_at: now.toISOString(),
    expires_at,
    requested_by: {
      actor_id: input.actor.actor_id,
      ...(input.actor.mission_id ? { mission_id: input.actor.mission_id } : {}),
    },
    approval_request_id: record.id,
    status: 'pending',
  });
  return { mandate_id, approval_request_id: record.id, origins, expires_at };
}

function effectiveStatus(
  mandate: BrowserTaskMandate,
  now: Date
): BrowserTaskMandateEffectiveStatus {
  if (mandate.status === 'revoked') return 'revoked';
  if (now.getTime() >= Date.parse(mandate.expires_at)) return 'expired';
  const approval = loadApprovalRequest(
    BROWSER_MANDATE_APPROVAL_CHANNEL,
    mandate.approval_request_id
  );
  return approval?.status === 'approved' ? 'active' : 'pending';
}

/** Read a mandate with its EFFECTIVE status; the approval store is the source of truth. */
export function getBrowserTaskMandate(
  mandateId: string,
  now: Date = new Date()
): BrowserTaskMandateView | null {
  const stored = loadStoredMandate(mandateId);
  if (!stored) return null;
  return { ...stored, status: effectiveStatus(stored, now) };
}

/** Mandates whose effective status is `active`; corrupt files are skipped. */
export function listActiveBrowserTaskMandates(now: Date = new Date()): BrowserTaskMandateView[] {
  const dir = mandateDir();
  if (!safeExistsSync(dir)) return [];
  const active: BrowserTaskMandateView[] = [];
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const view = getBrowserTaskMandate(name.slice(0, -'.json'.length), now);
      if (view?.status === 'active') active.push(view);
    } catch {
      // corrupt / foreign file — skip
    }
  }
  return active;
}

/** Exact canonical-origin membership in an active mandate (no subdomain/family matching). */
export function mandateAllowsOrigin(
  mandate: Pick<BrowserTaskMandateView, 'origins' | 'status' | 'expires_at'>,
  origin: string,
  now: Date = new Date()
): boolean {
  if (mandate.status !== 'active') return false;
  if (now.getTime() >= Date.parse(mandate.expires_at)) return false;
  const canonical = canonicalHttpOrigin(origin);
  return canonical !== null && mandate.origins.includes(canonical);
}

export function revokeBrowserTaskMandate(
  mandateId: string,
  now: Date = new Date()
): BrowserTaskMandate | null {
  const mandate = loadStoredMandate(mandateId);
  if (!mandate) return null;
  mandate.status = 'revoked';
  mandate.revoked_at = now.toISOString();
  saveMandate(mandate);
  return mandate;
}

/**
 * Mint a control session for ONE origin of an active mandate. Deliberately not
 * `mintSessionIfApproved`: that finds sessions by approval_request_id and would
 * hand back the first origin's session for every other origin of the mandate.
 */
export function mintSessionForMandate(input: {
  mandate_id: string;
  origin: string;
  actor: { actor_id: string; mission_id?: string };
  now?: Date;
}): BrowserControlSession {
  const now = input.now ?? new Date();
  const denied = (reason: string): never => {
    throw new Error(`[BROWSER_MANDATE_DENIED] ${reason}`);
  };
  const origin = canonicalHttpOrigin(input.origin);
  if (!origin) denied('origin must be a canonical http(s) origin');
  const mandate = getBrowserTaskMandate(input.mandate_id, now);
  if (!mandate) return denied(`mandate ${input.mandate_id} not found`);
  if (mandate.status === 'revoked') return denied(`mandate ${mandate.mandate_id} is revoked`);
  if (mandate.status === 'expired') return denied(`mandate ${mandate.mandate_id} has expired`);
  if (mandate.status !== 'active') {
    return denied(`mandate ${mandate.mandate_id} is not approved yet (status: pending)`);
  }
  if (!mandateAllowsOrigin(mandate, origin as string, now)) {
    return denied(`origin ${origin} is not in mandate ${mandate.mandate_id}`);
  }
  const remainingMs = Date.parse(mandate.expires_at) - now.getTime();
  const session = mintBrowserControlSession({
    origin: origin as string,
    risk_ceiling: 'low',
    requested_by: {
      actor_id: input.actor.actor_id,
      ...(input.actor.mission_id ? { mission_id: input.actor.mission_id } : {}),
    },
    approval_request_id: mandate.approval_request_id,
    label: `mandate:${mandate.mandate_id}`,
    mandate_id: mandate.mandate_id,
    ttl_ms: Math.min(remainingMs, BROWSER_CONTROL_MAX_TTL_MS),
    now,
  });
  appendBrowserControlJournal(session.session_id, {
    event: 'session.minted',
    origin: session.origin,
    risk_ceiling: session.risk_ceiling,
    mandate_id: mandate.mandate_id,
    actor: input.actor.actor_id,
    ...(input.actor.mission_id ? { mission_id: input.actor.mission_id } : {}),
  });
  return session;
}
