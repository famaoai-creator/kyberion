/**
 * Site-login credential cards for browser-operator login role.
 *
 * A BCRD card holds only the public login facts (origin, username) plus a
 * `material_handle_id` pointing at a sealed-material (SMAT) card that carries
 * the password (SEC-02). The password is decrypted only inside
 * `withSealedMaterial*`, which audits every open (SEC-04) and masks the value
 * in host logs while the sink runs (SEC-05). Planner status projections never
 * see values; checkout / browser roles cannot open the seal.
 *
 * Cards written before the migration carry an inline `sealed_password`; they
 * are re-sealed into sealed-material the first time they are opened.
 */
import { createDecipheriv, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { isValidTenantSlug } from '@agent/core/foundation/scope';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeReaddir,
  safeUnlinkSync,
} from '@agent/core/secure-io';
import { auditChain } from '@agent/core/governance/audit-chain';
import { resolveStandingGrant } from '@agent/core/governance/grant-resolver';
import {
  overrideSealedMaterialKeyForTests,
  overrideSealedMaterialRootForTests,
  revokeSealedMaterial,
  sealMaterial,
  withSealedMaterial,
  withSealedMaterialAsync,
} from '@agent/core/secret/sealed-material';

export const BROWSER_SITE_CREDENTIAL_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/site-credentials`;
const KEY_PATH = `${BROWSER_CONTROL_ROOT_PATH}/.site-credential-key`;
const HANDLE_PATTERN = /^BCRD-[0-9a-f-]{36}$/u;
const JOB_ID_PATTERN = /^BOD-[0-9a-f-]{36}$/u;
/**
 * BR-P3-06: standing-grant capability that lets a credential card captured for
 * one job be used by another job (`grant-capability-policy.json`; a human
 * approves the grant, tenant-scoped).
 */
export const BROWSER_CREDENTIAL_CROSS_JOB_GRANT_CAPABILITY = 'browser.credential.cross_job';
/** `scope.role` of the sealed card behind a BCRD login credential. */
const LOGIN_ROLE = 'login';

export interface BrowserSiteCredentialCard {
  handle_id: string;
  origin: string;
  username: string;
  created_at: string;
  created_by: string;
  /**
   * Tenant the card belongs to (BR-P3-02). Its sealed password lives in that
   * tenant's sealed-material partition and only a caller acting for the same
   * tenant may use it. Absent = shared (no tenant).
   */
  tenant_slug?: string;
  /**
   * Job the card was captured / registered for (BR-P3-05). Only that job may use
   * it, unless another job was allowed explicitly. Absent = unbound (legacy card).
   */
  bound_job_id?: string;
  /** Other jobs explicitly allowed to use this card (`allowBrowserSiteCredentialForJob`). */
  allowed_job_ids?: string[];
  /** Sealed-material (SMAT) handle holding the password; never returned on public APIs. */
  material_handle_id?: string;
  /** Pre-SEC-02 inline AES-256-GCM envelope; migrated into sealed-material on first open. */
  sealed_password?: {
    iv: string;
    tag: string;
    ciphertext: string;
  };
}

/** Seams for the cross-job standing-grant check (BR-P3-06). */
export interface BrowserSiteCredentialGrantOptions {
  /** Tenant the caller acts for; a tenant card's own tenant wins. */
  tenant_slug?: string;
  /** Grant lookup seam; defaults to the standing-grant resolver. */
  resolve_grant?: typeof resolveStandingGrant;
  now?: Date;
}

export interface BrowserSiteCredentialPublicView {
  handle_id: string;
  origin: string;
  username: string;
  created_at: string;
  tenant_slug?: string;
  bound_job_id?: string;
  allowed_job_ids?: string[];
}

/**
 * Audit event for credential use and allowance (BR-P3-04): handle / job /
 * origin / role only — never a username or password.
 */
export interface BrowserSiteCredentialAuditEvent {
  action: 'browser_operator.credential_use' | 'browser_operator.credential_allow';
  result: 'allowed' | 'denied';
  handle_id: string;
  job_id: string;
  origin?: string;
  role?: string;
  /** Error tag only (`[BROWSER_CREDENTIAL_JOB_BOUND]`, …). */
  reason?: string;
  bound_job_id?: string;
  allowed_by?: string;
  /** Standing grant (`GRT-…`) that backed a cross-job allow / use. */
  grant_id?: string;
}

let auditOverride: ((event: BrowserSiteCredentialAuditEvent) => void) | null = null;

/** Test hook: capture credential audit events instead of writing the audit chain. */
export function overrideBrowserSiteCredentialAuditForTests(
  sink: ((event: BrowserSiteCredentialAuditEvent) => void) | null
): void {
  auditOverride = sink;
}

/** Durable: a credential use whose audit record is lost must not proceed (fail closed). */
export function recordBrowserSiteCredentialAudit(event: BrowserSiteCredentialAuditEvent): void {
  if (auditOverride) {
    auditOverride(event);
    return;
  }
  const { action, result, handle_id, reason, ...rest } = event;
  auditChain.recordDurable({
    agentId: 'browser-operator',
    action,
    operation: handle_id,
    result,
    ...(reason ? { reason } : {}),
    metadata: { handle_id, ...rest },
  });
}

function assertJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!JOB_ID_PATTERN.test(trimmed)) {
    throw new Error(`[BROWSER_CREDENTIAL_INVALID] malformed job_id`);
  }
  return trimmed;
}

function normalizeTenantSlug(raw: string | undefined): string | undefined {
  const slug = raw?.trim().toLowerCase();
  if (!slug) return undefined;
  if (!isValidTenantSlug(slug)) {
    throw new Error(`[BROWSER_CREDENTIAL_INVALID] tenant_slug is not a tenant slug`);
  }
  return slug;
}

function normalizeOrigin(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`[BROWSER_CREDENTIAL_INVALID] origin must be http(s)`);
  }
  return `${url.protocol}//${url.host}`;
}

function keyFilePath(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(KEY_PATH), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

let testKeyOverride: Buffer | null = null;

/**
 * Test hook: inject a fixed seal key without touching process.env or disk.
 * Also redirects sealed-material storage under the credential root so test
 * cleanup of that directory removes the sealed cards too.
 */
export function overrideBrowserSiteCredentialKeyForTests(key: Buffer | null): void {
  testKeyOverride = key;
  overrideSealedMaterialKeyForTests(key);
  overrideSealedMaterialRootForTests(key ? `${BROWSER_SITE_CREDENTIAL_ROOT}/_sealed` : null);
}

/** Read-only: the legacy key is only ever used to migrate old cards, never created. */
function resolveLegacySealKey(): Buffer {
  if (testKeyOverride) {
    if (testKeyOverride.length !== 32) {
      throw new Error(`[BROWSER_CREDENTIAL_KEY] test override must be 32 bytes`);
    }
    return testKeyOverride;
  }
  const file = keyFilePath();
  if (safeExistsSync(file)) {
    const hex = String(safeReadFile(file, { encoding: 'utf8' })).trim();
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      throw new Error(`[BROWSER_CREDENTIAL_KEY] corrupt key file`);
    }
    return buf;
  }
  throw new Error(`[BROWSER_CREDENTIAL_KEY] legacy seal key missing; re-register the credential`);
}

function unsealLegacyPassword(
  sealed: NonNullable<BrowserSiteCredentialCard['sealed_password']>
): string {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    resolveLegacySealKey(),
    Buffer.from(sealed.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function cardPath(handleId: string): string {
  if (!HANDLE_PATTERN.test(handleId)) {
    throw new Error(`[BROWSER_CREDENTIAL_INVALID] malformed handle_id`);
  }
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(path.posix.join(BROWSER_SITE_CREDENTIAL_ROOT, `${handleId}.json`)),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

export function registerBrowserSiteCredential(input: {
  origin: string;
  username: string;
  password: string;
  created_by: string;
  /** Bind the card to one job at capture (BR-P3-05). */
  bound_job_id?: string;
  /** Tenant partition for the sealed password (BR-P3-02); omit for a shared card. */
  tenant_slug?: string;
  now?: Date;
}): BrowserSiteCredentialPublicView {
  const username = input.username.trim();
  const password = input.password;
  if (!username) throw new Error(`[BROWSER_CREDENTIAL_INVALID] username required`);
  if (!password) throw new Error(`[BROWSER_CREDENTIAL_INVALID] password required`);
  const origin = normalizeOrigin(input.origin);
  const handle_id = `BCRD-${randomUUID()}`;
  const now = (input.now ?? new Date()).toISOString();
  const boundJobId = input.bound_job_id ? assertJobId(input.bound_job_id) : undefined;
  const tenantSlug = normalizeTenantSlug(input.tenant_slug);
  const card: BrowserSiteCredentialCard = {
    handle_id,
    origin,
    username,
    created_at: now,
    created_by: input.created_by,
    ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
    ...(boundJobId ? { bound_job_id: boundJobId } : {}),
  };
  const material = sealMaterial({
    plaintext: password,
    scope: { target: origin, role: LOGIN_ROLE, ...(tenantSlug ? { tenant: tenantSlug } : {}) },
    created_by: input.created_by,
    public_meta: { username, bcrd: handle_id, ...(boundJobId ? { bound_job_id: boundJobId } : {}) },
    now: input.now,
  });
  card.material_handle_id = material.handle_id;
  try {
    safeMkdir(pathResolver.rootResolve(BROWSER_SITE_CREDENTIAL_ROOT));
    writeJson(cardPath(handle_id), card);
  } catch (error) {
    revokeSealedMaterial(material.handle_id);
    throw error;
  }
  return {
    handle_id,
    origin,
    username,
    created_at: now,
    ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
    ...(boundJobId ? { bound_job_id: boundJobId } : {}),
  };
}

/**
 * All registered site-login cards (public views only), oldest first. With
 * `tenant_slug`, only that tenant's cards and the shared ones (BR-P3-02);
 * without it, the operator view over every tenant.
 */
export function listBrowserSiteCredentials(
  options: { tenant_slug?: string } = {}
): BrowserSiteCredentialPublicView[] {
  const only =
    options.tenant_slug !== undefined ? normalizeTenantSlug(options.tenant_slug) : undefined;
  const dir = pathResolver.rootResolve(BROWSER_SITE_CREDENTIAL_ROOT);
  if (!safeExistsSync(dir)) return [];
  const views: BrowserSiteCredentialPublicView[] = [];
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith('.json')) continue;
    const handleId = name.slice(0, -'.json'.length);
    if (!HANDLE_PATTERN.test(handleId)) continue;
    const view = loadBrowserSiteCredentialPublic(handleId);
    if (!view) continue;
    if (options.tenant_slug !== undefined && view.tenant_slug && view.tenant_slug !== only)
      continue;
    views.push(view);
  }
  return views.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Remove the card and its sealed password. Returns false when the handle is unknown. */
export function revokeBrowserSiteCredential(handleId: string): boolean {
  const file = cardPath(handleId);
  const card = readJsonIfPresent<BrowserSiteCredentialCard>(file);
  if (!card || card.handle_id !== handleId) return false;
  if (card.material_handle_id) revokeSealedMaterial(card.material_handle_id);
  safeUnlinkSync(file);
  return true;
}

export function loadBrowserSiteCredentialPublic(
  handleId: string
): BrowserSiteCredentialPublicView | null {
  const card = readJsonIfPresent<BrowserSiteCredentialCard>(cardPath(handleId));
  if (!card || card.handle_id !== handleId) return null;
  return {
    handle_id: card.handle_id,
    origin: card.origin,
    username: card.username,
    created_at: card.created_at,
    ...(card.tenant_slug ? { tenant_slug: card.tenant_slug } : {}),
    ...(card.bound_job_id ? { bound_job_id: card.bound_job_id } : {}),
    ...(card.allowed_job_ids?.length ? { allowed_job_ids: [...card.allowed_job_ids] } : {}),
  };
}

/**
 * Live standing-grant decision for cross-job use of `card` (BR-P3-06). The
 * grant is tenant-scoped: the card's tenant, else the caller's.
 */
function resolveCrossJobGrant(
  card: BrowserSiteCredentialCard,
  options: BrowserSiteCredentialGrantOptions
): { allowed: boolean; grant_id?: string; reason: string } {
  const tenant = card.tenant_slug ?? normalizeTenantSlug(options.tenant_slug);
  const resolve = options.resolve_grant ?? resolveStandingGrant;
  const decision = resolve(BROWSER_CREDENTIAL_CROSS_JOB_GRANT_CAPABILITY, {
    ...(tenant ? { tenant_slug: tenant } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  if (decision.allowed && decision.grant_id) {
    return { allowed: true, grant_id: decision.grant_id, reason: '' };
  }
  return {
    allowed: false,
    reason:
      `[BROWSER_CREDENTIAL_GRANT_REQUIRED] using a credential across jobs needs a ` +
      `${BROWSER_CREDENTIAL_CROSS_JOB_GRANT_CAPABILITY} standing grant` +
      `${decision.reason ? `: ${decision.reason}` : ''}` +
      `${decision.remedy ? ` (${decision.remedy})` : ''}`,
  };
}

/**
 * BR-P3-05 / BR-P3-06: may `jobId` use this card? Unbound cards (registered
 * without a job) are open to any login-role job; a bound card is open to its
 * own job. Any other job is denied unless it was allowed explicitly AND a live
 * `browser.credential.cross_job` standing grant still covers the tenant — the
 * grant is re-read on every use, so revoking it stops the allowance.
 */
export function checkBrowserSiteCredentialJobUse(
  handleId: string,
  jobId: string,
  options: BrowserSiteCredentialGrantOptions = {}
): { allowed: boolean; reason?: string; grant_id?: string } {
  const card = readJsonIfPresent<BrowserSiteCredentialCard>(cardPath(handleId));
  if (!card || card.handle_id !== handleId) {
    return { allowed: false, reason: `[BROWSER_CREDENTIAL_NOT_FOUND] ${handleId}` };
  }
  if (!card.bound_job_id || card.bound_job_id === jobId) return { allowed: true };
  if (card.allowed_job_ids?.includes(jobId)) {
    const grant = resolveCrossJobGrant(card, options);
    return grant.allowed
      ? { allowed: true, grant_id: grant.grant_id }
      : { allowed: false, reason: grant.reason };
  }
  return {
    allowed: false,
    reason:
      `[BROWSER_CREDENTIAL_JOB_BOUND] ${handleId} is bound to job ${card.bound_job_id}, not ${jobId}; ` +
      `allow it explicitly (credential allow ${handleId} --job ${jobId})`,
  };
}

/**
 * BR-P3-02: may a caller acting for `tenantSlug` use this card? A shared card
 * (no tenant) is open to any caller; a tenant card only to its own tenant — a
 * caller that names no tenant, or another one, is denied.
 */
export function checkBrowserSiteCredentialTenantUse(
  handleId: string,
  tenantSlug: string | undefined
): { allowed: boolean; reason?: string } {
  const card = readJsonIfPresent<BrowserSiteCredentialCard>(cardPath(handleId));
  if (!card || card.handle_id !== handleId) {
    return { allowed: false, reason: `[BROWSER_CREDENTIAL_NOT_FOUND] ${handleId}` };
  }
  if (!card.tenant_slug) return { allowed: true };
  if (normalizeTenantSlug(tenantSlug) === card.tenant_slug) return { allowed: true };
  return {
    allowed: false,
    reason: `[BROWSER_CREDENTIAL_TENANT] ${handleId} belongs to another tenant; use it from that tenant's scope`,
  };
}

/**
 * Explicitly allow one more job to use a bound card (the "unless granted" door
 * of BR-P3-05). Cross-job use is a standing-grant decision (BR-P3-06): without
 * a live `browser.credential.cross_job` grant for the tenant this refuses, and
 * the refusal is audited. Audited by handle and job id; never by value.
 */
export function allowBrowserSiteCredentialForJob(
  handleId: string,
  jobId: string,
  allowedBy: string,
  options: BrowserSiteCredentialGrantOptions = {}
): BrowserSiteCredentialPublicView {
  const job = assertJobId(jobId);
  const file = cardPath(handleId);
  const card = readJsonIfPresent<BrowserSiteCredentialCard>(file);
  if (!card || card.handle_id !== handleId) {
    throw new Error(`[BROWSER_CREDENTIAL_NOT_FOUND] ${handleId}`);
  }
  if (!card.bound_job_id) {
    throw new Error(
      `[BROWSER_CREDENTIAL_INVALID] ${handleId} is not bound to a job; any login-role job may already use it`
    );
  }
  const tenantUse = checkBrowserSiteCredentialTenantUse(handleId, options.tenant_slug);
  const grant = tenantUse.allowed
    ? resolveCrossJobGrant(card, options)
    : {
        allowed: false,
        reason: tenantUse.reason ?? '[BROWSER_CREDENTIAL_TENANT]',
        grant_id: undefined,
      };
  if (!grant.allowed) {
    recordBrowserSiteCredentialAudit({
      action: 'browser_operator.credential_allow',
      result: 'denied',
      handle_id: handleId,
      job_id: job,
      origin: card.origin,
      bound_job_id: card.bound_job_id,
      allowed_by: allowedBy,
      reason: tenantUse.allowed
        ? '[BROWSER_CREDENTIAL_GRANT_REQUIRED]'
        : '[BROWSER_CREDENTIAL_TENANT]',
    });
    throw new Error(grant.reason);
  }
  const allowed = new Set(card.allowed_job_ids ?? []);
  if (!allowed.has(job)) {
    allowed.add(job);
    recordBrowserSiteCredentialAudit({
      action: 'browser_operator.credential_allow',
      result: 'allowed',
      handle_id: handleId,
      job_id: job,
      origin: card.origin,
      bound_job_id: card.bound_job_id,
      allowed_by: allowedBy,
      ...(grant.grant_id ? { grant_id: grant.grant_id } : {}),
    });
    writeJson(file, { ...card, allowed_job_ids: [...allowed].sort() });
  }
  return loadBrowserSiteCredentialPublic(handleId) as BrowserSiteCredentialPublicView;
}

type BrowserSiteCredentialMaterial = {
  username: string;
  password: string;
  origin: string;
};

/** Re-seal a pre-SEC-02 inline envelope into sealed-material, once. */
function migrateLegacyCard(card: BrowserSiteCredentialCard): string {
  if (!card.sealed_password) {
    throw new Error(`[BROWSER_CREDENTIAL_NOT_FOUND] ${card.handle_id} has no sealed material`);
  }
  const material = sealMaterial({
    plaintext: unsealLegacyPassword(card.sealed_password),
    scope: { target: card.origin, role: LOGIN_ROLE },
    created_by: card.created_by,
    public_meta: { username: card.username, bcrd: card.handle_id },
  });
  const { sealed_password: _legacy, ...rest } = card;
  writeJson(cardPath(card.handle_id), { ...rest, material_handle_id: material.handle_id });
  return material.handle_id;
}

/** Scope the sealed password was written under: origin, login role, the card's tenant. */
function sealedScopeOf(card: BrowserSiteCredentialCard, origin: string) {
  return {
    target: origin,
    role: LOGIN_ROLE,
    ...(card.tenant_slug ? { tenant: card.tenant_slug } : {}),
  };
}

function resolveCardForOrigin(
  handleId: string,
  expectedOrigin: string
): { card: BrowserSiteCredentialCard; materialHandleId: string; origin: string } {
  const card = readJsonIfPresent<BrowserSiteCredentialCard>(cardPath(handleId));
  if (!card || card.handle_id !== handleId) {
    throw new Error(`[BROWSER_CREDENTIAL_NOT_FOUND] ${handleId}`);
  }
  const origin = normalizeOrigin(expectedOrigin);
  if (card.origin !== origin) {
    throw new Error(
      `[BROWSER_CREDENTIAL_ORIGIN] handle ${handleId} is for ${card.origin}, not ${origin}`
    );
  }
  return {
    card,
    materialHandleId: card.material_handle_id ?? migrateLegacyCard(card),
    origin: card.origin,
  };
}

/**
 * Open the password only for the duration of `run` (inside `withSealedMaterial`:
 * audited, masked). Callers must not retain the material beyond the callback.
 * Never write the plaintext into job records.
 */
export function withBrowserSiteCredentialMaterial<T>(
  handleId: string,
  expectedOrigin: string,
  run: (material: BrowserSiteCredentialMaterial) => T
): T {
  const { card, materialHandleId, origin } = resolveCardForOrigin(handleId, expectedOrigin);
  return withSealedMaterial(materialHandleId, sealedScopeOf(card, origin), (password) => {
    const material: BrowserSiteCredentialMaterial = {
      username: card.username,
      password,
      origin,
    };
    try {
      return run(material);
    } finally {
      material.password = '';
    }
  });
}

/** Async sink variant — password still must not escape the callback. */
export async function withBrowserSiteCredentialMaterialAsync<T>(
  handleId: string,
  expectedOrigin: string,
  run: (material: BrowserSiteCredentialMaterial) => Promise<T>
): Promise<T> {
  const { card, materialHandleId, origin } = resolveCardForOrigin(handleId, expectedOrigin);
  return withSealedMaterialAsync(
    materialHandleId,
    sealedScopeOf(card, origin),
    async (password) => {
      const material: BrowserSiteCredentialMaterial = {
        username: card.username,
        password,
        origin,
      };
      try {
        return await run(material);
      } finally {
        material.password = '';
      }
    }
  );
}
