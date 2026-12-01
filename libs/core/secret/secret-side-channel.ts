/**
 * Write-once / take-once secret side-channel (SEC-03).
 *
 * Used when a secret must cross a process boundary (browser fill_ref, PTY
 * write, desktop type) without riding planner-visible JSON. Entries are
 * mode 0600, TTL-swept, and deleted on take.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '../foundation/json.js';
import { SECRET_SIDE_CHANNEL_ROOT_PATH } from '../foundation/runtime-state-roots.js';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
  safeUnlinkSync,
} from '../secure-io.js';

export const SECRET_SIDE_CHANNEL_KIND = 'secret-side-channel.v1' as const;
export const SECRET_SIDE_CHANNEL_ROOT = SECRET_SIDE_CHANNEL_ROOT_PATH;
export const SECRET_SIDE_CHANNEL_DEFAULT_TTL_MS = 120_000;

let rootOverride: string | null = null;

/** Test hook: redirect channel storage under `active/shared/tmp/…`. */
export function overrideSecretSideChannelRootForTests(root: string | null): void {
  rootOverride = root;
}

function channelRootRel(): string {
  return rootOverride ?? SECRET_SIDE_CHANNEL_ROOT;
}

export interface SecretSideChannelRecord {
  kind: typeof SECRET_SIDE_CHANNEL_KIND;
  channel_id: string;
  purpose: string;
  created_at: string;
  expires_at: string;
  value: string;
}

function channelDir(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(channelRootRel()), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function channelPath(channelId: string): string {
  if (!/^SCH-[0-9a-f-]{36}$/u.test(channelId)) {
    throw new Error(`[SECRET_SIDE_CHANNEL] malformed channel_id`);
  }
  return assertSafeRepositoryPath(path.join(channelDir(), `${channelId}.json`), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

export function writeSecretSideChannel(input: {
  purpose: string;
  value: string;
  ttl_ms?: number;
  now?: Date;
}): { channel_id: string; expires_at: string } {
  const value = input.value;
  if (!value) throw new Error(`[SECRET_SIDE_CHANNEL] value required`);
  const purpose = input.purpose.trim();
  if (!purpose) throw new Error(`[SECRET_SIDE_CHANNEL] purpose required`);
  const now = input.now ?? new Date();
  const ttl =
    typeof input.ttl_ms === 'number' && Number.isFinite(input.ttl_ms) && input.ttl_ms > 0
      ? input.ttl_ms
      : SECRET_SIDE_CHANNEL_DEFAULT_TTL_MS;
  const channel_id = `SCH-${randomUUID()}`;
  const created_at = now.toISOString();
  const expires_at = new Date(now.getTime() + ttl).toISOString();
  const record: SecretSideChannelRecord = {
    kind: SECRET_SIDE_CHANNEL_KIND,
    channel_id,
    purpose,
    created_at,
    expires_at,
    value,
  };
  safeMkdir(channelDir(), { recursive: true });
  writeJson(channelPath(channel_id), record, { mode: 0o600 });
  return { channel_id, expires_at };
}

/**
 * Take-once: returns the value and deletes the file only on success.
 * Wrong purpose / expired leaves the file for a correct retry or sweep (P1 review).
 */
export function takeSecretSideChannel(
  channelId: string,
  expectedPurpose?: string,
  now: Date = new Date()
): string {
  const file = channelPath(channelId);
  const record = readJsonIfPresent<SecretSideChannelRecord>(file);
  if (!record || record.kind !== SECRET_SIDE_CHANNEL_KIND || record.channel_id !== channelId) {
    throw new Error(`[SECRET_SIDE_CHANNEL_NOT_FOUND] ${channelId}`);
  }
  if (expectedPurpose && record.purpose !== expectedPurpose) {
    throw new Error(
      `[SECRET_SIDE_CHANNEL_PURPOSE] ${channelId} is for ${record.purpose}, not ${expectedPurpose}`
    );
  }
  const expiresMs = Date.parse(record.expires_at);
  if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
    throw new Error(`[SECRET_SIDE_CHANNEL_EXPIRED] ${channelId}`);
  }
  const value = record.value;
  if (safeExistsSync(file)) safeUnlinkSync(file);
  return value;
}

/** Delete expired channel files. Returns the number removed. */
export function sweepSecretSideChannel(now: Date = new Date()): number {
  const dir = channelDir();
  if (!safeExistsSync(dir)) return 0;
  let removed = 0;
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const record = readJsonIfPresent<SecretSideChannelRecord>(file);
    if (!record || record.kind !== SECRET_SIDE_CHANNEL_KIND) continue;
    const expiresMs = Date.parse(record.expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
      safeUnlinkSync(file);
      removed += 1;
    }
  }
  return removed;
}
