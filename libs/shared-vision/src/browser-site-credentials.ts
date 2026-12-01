/**
 * Site-login credential cards for browser-operator login role.
 *
 * Passwords are sealed at rest and only decrypted inside
 * `withLoginCredentialMaterial`. Planner status projections never see values.
 * Checkout / browser roles cannot open the seal.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeWriteFile,
} from '@agent/core/secure-io';

export const BROWSER_SITE_CREDENTIAL_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/site-credentials`;
const KEY_PATH = `${BROWSER_CONTROL_ROOT_PATH}/.site-credential-key`;
const HANDLE_PATTERN = /^BCRD-[0-9a-f-]{36}$/u;

export interface BrowserSiteCredentialCard {
  handle_id: string;
  origin: string;
  username: string;
  created_at: string;
  created_by: string;
  /** AES-256-GCM sealed password; never returned on public APIs. */
  sealed_password: {
    iv: string;
    tag: string;
    ciphertext: string;
  };
}

export interface BrowserSiteCredentialPublicView {
  handle_id: string;
  origin: string;
  username: string;
  created_at: string;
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

/** Test hook: inject a fixed seal key without touching process.env or disk. */
export function overrideBrowserSiteCredentialKeyForTests(key: Buffer | null): void {
  testKeyOverride = key;
}

function resolveSealKey(): Buffer {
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
  const key = randomBytes(32);
  safeMkdir(path.dirname(file));
  safeWriteFile(file, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

function sealPassword(password: string): BrowserSiteCredentialCard['sealed_password'] {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', resolveSealKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function unsealPassword(sealed: BrowserSiteCredentialCard['sealed_password']): string {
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
  now?: Date;
}): BrowserSiteCredentialPublicView {
  const username = input.username.trim();
  const password = input.password;
  if (!username) throw new Error(`[BROWSER_CREDENTIAL_INVALID] username required`);
  if (!password) throw new Error(`[BROWSER_CREDENTIAL_INVALID] password required`);
  const origin = normalizeOrigin(input.origin);
  const handle_id = `BCRD-${randomUUID()}`;
  const now = (input.now ?? new Date()).toISOString();
  const card: BrowserSiteCredentialCard = {
    handle_id,
    origin,
    username,
    created_at: now,
    created_by: input.created_by,
    sealed_password: sealPassword(password),
  };
  safeMkdir(pathResolver.rootResolve(BROWSER_SITE_CREDENTIAL_ROOT));
  writeJson(cardPath(handle_id), card);
  return { handle_id, origin, username, created_at: now };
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
  };
}

type BrowserSiteCredentialMaterial = {
  username: string;
  password: string;
  origin: string;
};

function loadMaterialForOrigin(
  handleId: string,
  expectedOrigin: string
): BrowserSiteCredentialMaterial {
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
    username: card.username,
    password: unsealPassword(card.sealed_password),
    origin: card.origin,
  };
}

/**
 * Decrypt password only for the duration of `run`. Callers must not retain the
 * material beyond the callback. Never write the plaintext into job records.
 */
export function withBrowserSiteCredentialMaterial<T>(
  handleId: string,
  expectedOrigin: string,
  run: (material: BrowserSiteCredentialMaterial) => T
): T {
  const material = loadMaterialForOrigin(handleId, expectedOrigin);
  try {
    return run(material);
  } finally {
    // Best-effort: overwrite local string retention is limited in JS; avoid logging.
    createHash('sha256').update(material.password).digest();
  }
}

/** Async sink variant — password still must not escape the callback. */
export async function withBrowserSiteCredentialMaterialAsync<T>(
  handleId: string,
  expectedOrigin: string,
  run: (material: BrowserSiteCredentialMaterial) => Promise<T>
): Promise<T> {
  const material = loadMaterialForOrigin(handleId, expectedOrigin);
  try {
    return await run(material);
  } finally {
    createHash('sha256').update(material.password).digest();
  }
}
