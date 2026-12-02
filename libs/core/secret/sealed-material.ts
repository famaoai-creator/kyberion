/**
 * Generic sealed-handle ceremony (SEC-01).
 *
 * Secrets are sealed at rest and opened only inside `withSealedMaterial` /
 * `withSealedMaterialAsync`. Callers must supply an `onMaterial` sink; the
 * plaintext never appears on the return path. Domain cards (BCRD, desktop
 * login, PTY passwords) specialize storage and scope checks on top of this.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '../foundation/json.js';
import { isValidTenantSlug } from '../foundation/scope.js';
import { SEALED_MATERIAL_ROOT_PATH } from '../foundation/runtime-state-roots.js';
import { auditChain } from '../governance/audit-chain.js';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeReaddir,
  safeUnlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import { UNTENANTED_PARTITION_SEGMENT } from '../storage-layout.js';
import { registerScopedActiveSecret } from './secret-guard.js';
import {
  resolveSecretEncryptionKeyForSeal,
  resolveSecretEncryptionMode,
} from './secret-encryption.js';

export const SEALED_MATERIAL_KIND = 'sealed-material.v1' as const;
export const SEALED_MATERIAL_ROOT = SEALED_MATERIAL_ROOT_PATH;

let rootOverride: string | null = null;

/** Test hook: redirect card storage under `active/shared/tmp/…`. */
export function overrideSealedMaterialRootForTests(root: string | null): void {
  rootOverride = root;
}

function materialRoot(): string {
  return rootOverride ?? SEALED_MATERIAL_ROOT;
}

function keyPathRel(): string {
  return `${materialRoot()}/.seal-key`;
}

export type SealedMaterialScope = {
  /** Logical target (origin, meeting URL, session id, …). */
  target: string;
  tenant?: string;
  role?: string;
};

export interface SealedEnvelope {
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface SealedMaterialCard {
  kind: typeof SEALED_MATERIAL_KIND;
  handle_id: string;
  scope: SealedMaterialScope;
  created_at: string;
  created_by: string;
  expires_at?: string;
  /** Opaque metadata safe to project (username label, prompt kind, …). */
  public_meta?: Record<string, string>;
  sealed: SealedEnvelope;
}

export interface SealedMaterialPublicView {
  handle_id: string;
  scope: SealedMaterialScope;
  created_at: string;
  expires_at?: string;
  public_meta?: Record<string, string>;
}

export type SealedMaterialSink<T> = (plaintext: string, card: SealedMaterialPublicView) => T;
export type SealedMaterialSinkAsync<T> = (
  plaintext: string,
  card: SealedMaterialPublicView
) => Promise<T>;

const HANDLE_PATTERN = /^SMAT-[0-9a-f-]{36}$/u;

let testKeyOverride: Buffer | null = null;

/** Test hook: inject a fixed seal key without touching disk. */
export function overrideSealedMaterialKeyForTests(key: Buffer | null): void {
  testKeyOverride = key;
}

function keyFilePath(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(keyPathRel()), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function resolveSealKey(): Buffer {
  if (testKeyOverride) {
    if (testKeyOverride.length !== 32) {
      throw new Error(`[SEALED_MATERIAL_KEY] test override must be 32 bytes`);
    }
    return testKeyOverride;
  }
  // When encryption mode is keychain, never fall back to the checkout file key
  // (P0 review): silent fallback would seal under a different key than the
  // operator expects, then fail to open once keychain recovers.
  if (resolveSecretEncryptionMode() === 'keychain') {
    const keychainKey = resolveSecretEncryptionKeyForSeal({ createIfMissing: true });
    if (!keychainKey || keychainKey.length !== 32) {
      throw new Error(
        `[SEALED_MATERIAL_KEY] KYBERION_SECRET_ENCRYPTION=keychain but no usable keychain key — refusing file-key fallback`
      );
    }
    return keychainKey;
  }
  const file = keyFilePath();
  if (safeExistsSync(file)) {
    const hex = String(safeReadFile(file, { encoding: 'utf8' })).trim();
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      throw new Error(`[SEALED_MATERIAL_KEY] corrupt key file`);
    }
    return buf;
  }
  const key = randomBytes(32);
  safeMkdir(path.dirname(file), { recursive: true });
  safeWriteFile(file, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

function sealPlaintext(plaintext: string): SealedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', resolveSealKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function unsealPlaintext(sealed: SealedEnvelope): string {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    resolveSealKey(),
    Buffer.from(sealed.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function assertHandle(handleId: string): void {
  if (!HANDLE_PATTERN.test(handleId)) {
    throw new Error(`[SEALED_MATERIAL_INVALID] malformed handle_id`);
  }
}

/**
 * Partition segment of a tenant (BR-P3-02 / SEC-02): `cards/<tenant>/` for a
 * tenant-scoped card, `cards/shared/` for one with no tenant. A tenant that is
 * not a valid tenant slug (a tier / partition name, a path fragment) is
 * refused — it can never name a directory.
 */
export function sealedMaterialPartition(tenant?: string): string {
  const slug = tenant?.trim().toLowerCase();
  if (!slug) return UNTENANTED_PARTITION_SEGMENT;
  if (!isValidTenantSlug(slug)) {
    throw new Error(`[SEALED_MATERIAL_INVALID] scope.tenant is not a tenant slug`);
  }
  return slug;
}

function cardsDirRel(): string {
  return path.posix.join(materialRoot(), 'cards');
}

function partitionCardPath(handleId: string, partition: string): string {
  assertHandle(handleId);
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(path.posix.join(cardsDirRel(), partition, `${handleId}.json`)),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

/** Pre-partition layout: `cards/<handle>.json` (read and migrated lazily, never written). */
function legacyCardPath(handleId: string): string {
  assertHandle(handleId);
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(path.posix.join(cardsDirRel(), `${handleId}.json`)),
    { rootDir: pathResolver.rootDir(), allowMissingLeaf: true }
  );
}

function partitionDirs(): string[] {
  const dir = pathResolver.rootResolve(cardsDirRel());
  if (!safeExistsSync(dir)) return [];
  return safeReaddir(dir).filter(
    (name) =>
      !name.endsWith('.json') && (name === UNTENANTED_PARTITION_SEGMENT || isValidTenantSlug(name))
  );
}

/** A card file and the partition it was found in (`null` = legacy flat layout). */
interface LocatedCard {
  file: string;
  partition: string | null;
}

/** Every location holding this handle, partitions first. Operator / admin lookups only. */
function locateCardAnywhere(handleId: string): LocatedCard | null {
  assertHandle(handleId);
  for (const partition of partitionDirs()) {
    const file = partitionCardPath(handleId, partition);
    if (safeExistsSync(file)) return { file, partition };
  }
  const legacy = legacyCardPath(handleId);
  return safeExistsSync(legacy) ? { file: legacy, partition: null } : null;
}

/**
 * Read a card for an open: only inside the caller's partition (`scope.tenant`,
 * or `shared` when it names none). A card of another tenant is never read on
 * the caller's behalf. A pre-partition card moves into its own partition the
 * first time it is touched, and only if that is the caller's.
 */
function readCardInPartition(handleId: string, partition: string): SealedMaterialCard | null {
  const file = partitionCardPath(handleId, partition);
  const card = readJsonIfPresent<SealedMaterialCard>(file);
  if (card) return card;
  const legacyFile = legacyCardPath(handleId);
  const legacy = readJsonIfPresent<SealedMaterialCard>(legacyFile);
  if (!legacy || legacy.kind !== SEALED_MATERIAL_KIND) return null;
  if (sealedMaterialPartition(legacy.scope.tenant) !== partition) return null;
  safeMkdir(path.dirname(file), { recursive: true });
  writeJson(file, legacy);
  safeUnlinkSync(legacyFile);
  return legacy;
}

function readCardAnywhere(handleId: string): SealedMaterialCard | null {
  const located = locateCardAnywhere(handleId);
  return located ? readJsonIfPresent<SealedMaterialCard>(located.file) : null;
}

function toPublic(card: SealedMaterialCard): SealedMaterialPublicView {
  return {
    handle_id: card.handle_id,
    scope: { ...card.scope },
    created_at: card.created_at,
    ...(card.expires_at ? { expires_at: card.expires_at } : {}),
    ...(card.public_meta ? { public_meta: { ...card.public_meta } } : {}),
  };
}

function assertScopeMatch(card: SealedMaterialCard, expected: SealedMaterialScope): void {
  if (card.scope.target !== expected.target) {
    throw new Error(
      `[SEALED_MATERIAL_SCOPE] handle ${card.handle_id} is for target ${card.scope.target}, not ${expected.target}`
    );
  }
  if (expected.tenant !== undefined && card.scope.tenant !== expected.tenant) {
    throw new Error(`[SEALED_MATERIAL_SCOPE] handle ${card.handle_id} tenant mismatch`);
  }
  if (expected.role !== undefined && card.scope.role !== expected.role) {
    throw new Error(`[SEALED_MATERIAL_SCOPE] handle ${card.handle_id} role mismatch`);
  }
}

function assertNotExpired(card: SealedMaterialCard, now: Date): void {
  if (!card.expires_at) return;
  const expiresMs = Date.parse(card.expires_at);
  if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
    throw new Error(
      `[SEALED_MATERIAL_EXPIRED] handle ${card.handle_id} expired at ${card.expires_at}`
    );
  }
}

export function sealMaterial(input: {
  plaintext: string;
  scope: SealedMaterialScope;
  created_by: string;
  public_meta?: Record<string, string>;
  ttl_ms?: number;
  now?: Date;
}): SealedMaterialPublicView {
  const plaintext = input.plaintext;
  if (!plaintext) throw new Error(`[SEALED_MATERIAL_INVALID] plaintext required`);
  if (!input.scope?.target?.trim()) {
    throw new Error(`[SEALED_MATERIAL_INVALID] scope.target required`);
  }
  sealedMaterialPartition(input.scope.tenant);
  const now = input.now ?? new Date();
  const handle_id = `SMAT-${randomUUID()}`;
  const created_at = now.toISOString();
  const expires_at =
    typeof input.ttl_ms === 'number' && Number.isFinite(input.ttl_ms) && input.ttl_ms > 0
      ? new Date(now.getTime() + input.ttl_ms).toISOString()
      : undefined;
  const card: SealedMaterialCard = {
    kind: SEALED_MATERIAL_KIND,
    handle_id,
    scope: {
      target: input.scope.target.trim(),
      ...(input.scope.tenant?.trim() ? { tenant: input.scope.tenant.trim().toLowerCase() } : {}),
      ...(input.scope.role ? { role: input.scope.role } : {}),
    },
    created_at,
    created_by: input.created_by,
    ...(expires_at ? { expires_at } : {}),
    ...(input.public_meta ? { public_meta: { ...input.public_meta } } : {}),
    sealed: sealPlaintext(plaintext),
  };
  const file = partitionCardPath(handle_id, sealedMaterialPartition(card.scope.tenant));
  safeMkdir(path.dirname(file), { recursive: true });
  writeJson(file, card);
  return toPublic(card);
}

export function loadSealedMaterialPublic(handleId: string): SealedMaterialPublicView | null {
  const card = readCardAnywhere(handleId);
  if (!card || card.kind !== SEALED_MATERIAL_KIND || card.handle_id !== handleId) return null;
  return toPublic(card);
}

/**
 * Public views of every sealed card (never the envelope), oldest first. SEC-07.
 * `tenant` narrows to that tenant's partition plus the `shared` one; without it
 * this is the operator view over every partition.
 */
export function listSealedMaterialPublic(
  options: { tenant?: string } = {}
): SealedMaterialPublicView[] {
  const only = options.tenant !== undefined ? sealedMaterialPartition(options.tenant) : undefined;
  const views: SealedMaterialPublicView[] = [];
  const seen = new Set<string>();
  const collect = (dirRel: string) => {
    const dir = pathResolver.rootResolve(dirRel);
    if (!safeExistsSync(dir)) return;
    for (const name of safeReaddir(dir)) {
      if (!name.endsWith('.json')) continue;
      const handleId = name.slice(0, -'.json'.length);
      if (!HANDLE_PATTERN.test(handleId) || seen.has(handleId)) continue;
      const card = readJsonIfPresent<SealedMaterialCard>(path.join(dir, name));
      if (!card || card.kind !== SEALED_MATERIAL_KIND || card.handle_id !== handleId) continue;
      if (only !== undefined) {
        const own = sealedMaterialPartition(card.scope.tenant);
        if (own !== only && own !== UNTENANTED_PARTITION_SEGMENT) continue;
      }
      seen.add(handleId);
      views.push(toPublic(card));
    }
  };
  for (const partition of partitionDirs()) collect(path.posix.join(cardsDirRel(), partition));
  collect(cardsDirRel());
  return views.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function revokeSealedMaterial(handleId: string): boolean {
  const located = locateCardAnywhere(handleId);
  if (!located) return false;
  safeUnlinkSync(located.file);
  recordMaterialAudit('sealed_material.revoke', handleId, 'completed');
  return true;
}

export type SealedMaterialAuditEvent = {
  action: 'sealed_material.open' | 'sealed_material.revoke';
  handle_id: string;
  result: 'allowed' | 'denied' | 'completed' | 'failed';
  /** Error tag only (`[SEALED_MATERIAL_SCOPE]`, …) — never a value. */
  reason?: string;
  scope?: SealedMaterialScope;
};

let auditOverride: ((event: SealedMaterialAuditEvent) => void) | null = null;

/** Test hook: capture audit events instead of writing the audit chain. */
export function overrideSealedMaterialAuditForTests(
  sink: ((event: SealedMaterialAuditEvent) => void) | null
): void {
  auditOverride = sink;
}

function recordMaterialAudit(
  action: SealedMaterialAuditEvent['action'],
  handleId: string,
  result: SealedMaterialAuditEvent['result'],
  extra: { reason?: string; scope?: SealedMaterialScope } = {}
): void {
  const event: SealedMaterialAuditEvent = {
    action,
    handle_id: handleId,
    result,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.scope ? { scope: extra.scope } : {}),
  };
  if (auditOverride) {
    auditOverride(event);
    return;
  }
  // Durable: an open whose audit record is lost must not proceed (fail closed).
  auditChain.recordDurable({
    agentId: 'sealed-material',
    action,
    operation: handleId,
    result,
    ...(extra.reason ? { reason: extra.reason } : {}),
    metadata: {
      handle_id: handleId,
      ...(extra.scope
        ? {
            target: extra.scope.target,
            ...(extra.scope.tenant ? { tenant: extra.scope.tenant } : {}),
            ...(extra.scope.role ? { role: extra.scope.role } : {}),
          }
        : {}),
    },
  });
}

function auditReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const tag = /^\[[A-Z_]+\]/u.exec(message);
  return tag ? tag[0] : 'error';
}

function openCard(
  handleId: string,
  scope: SealedMaterialScope,
  now: Date
): { card: SealedMaterialCard; plaintext: string; view: SealedMaterialPublicView } {
  const card = readCardInPartition(handleId, sealedMaterialPartition(scope.tenant));
  if (!card || card.kind !== SEALED_MATERIAL_KIND || card.handle_id !== handleId) {
    // Held by another partition: a tenant mismatch, never a read of that card.
    if (locateCardAnywhere(handleId)) {
      throw new Error(`[SEALED_MATERIAL_SCOPE] handle ${handleId} tenant mismatch`);
    }
    throw new Error(`[SEALED_MATERIAL_NOT_FOUND] ${handleId}`);
  }
  assertScopeMatch(card, scope);
  assertNotExpired(card, now);
  return { card, plaintext: unsealPlaintext(card.sealed), view: toPublic(card) };
}

/**
 * Open + audit (SEC-04) + mask (SEC-05). Every open — allowed or refused — is
 * audited by handle id and scope, never by value. The returned `release`
 * removes the plaintext from the active-secret masker when the sink ends.
 */
function openAudited(
  handleId: string,
  scope: SealedMaterialScope,
  now: Date
): { plaintext: string; view: SealedMaterialPublicView; release: () => void } {
  let opened: ReturnType<typeof openCard>;
  try {
    opened = openCard(handleId, scope, now);
  } catch (error) {
    recordMaterialAudit('sealed_material.open', handleId, 'denied', {
      reason: auditReason(error),
      scope,
    });
    throw error;
  }
  recordMaterialAudit('sealed_material.open', handleId, 'allowed', { scope: opened.view.scope });
  const release = registerScopedActiveSecret(`sealed:${handleId}`, opened.plaintext);
  return { plaintext: opened.plaintext, view: opened.view, release };
}

/**
 * Decrypt only for the duration of `onMaterial`. The plaintext is never
 * returned; callers that omit the sink cannot compile against this API.
 */
export function withSealedMaterial<T>(
  handleId: string,
  scope: SealedMaterialScope,
  onMaterial: SealedMaterialSink<T>,
  now: Date = new Date()
): T {
  const { plaintext, view, release } = openAudited(handleId, scope, now);
  try {
    return onMaterial(plaintext, view);
  } finally {
    // Leave the masker; JS strings are immutable so the binding cannot be wiped.
    release();
  }
}

export async function withSealedMaterialAsync<T>(
  handleId: string,
  scope: SealedMaterialScope,
  onMaterial: SealedMaterialSinkAsync<T>,
  now: Date = new Date()
): Promise<T> {
  const { plaintext, view, release } = openAudited(handleId, scope, now);
  try {
    return await onMaterial(plaintext, view);
  } finally {
    release();
  }
}
