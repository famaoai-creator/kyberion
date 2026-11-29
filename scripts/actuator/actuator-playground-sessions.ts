import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
} from '@agent/core/secure-io';
import { nowIso, readJson, readJsonIfPresent, writeJson } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import { resolveScopeContext } from '@agent/core/scope-context';
import {
  STORAGE_DATA_TIERS,
  classifyStorageFloorPath,
  resolveStorageFloor,
  type StorageDataTier,
} from '@agent/core/storage-layout';
import * as path from 'node:path';

const PLAYGROUND_SESSION_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PLAYGROUND_SCRATCH_DOMAIN = 'actuator-playground';
/** Param keys whose recorded values are replaced by {{placeholders}} on emit. */
const SENSITIVE_PARAM_KEY =
  /pass|secret|token|otp|credential|api[-_]?key|private[-_]?key|cookie|authorization/i;

export interface PlaygroundRecordedStep {
  id: string;
  actuator_id: string;
  domain: string;
  op: string;
  kind: string;
  params: Record<string, unknown>;
  recorded_at: string;
  /** Set when the step was recorded at the approval boundary — never executed. */
  gated?: boolean;
}

export interface PlaygroundSessionFile {
  session: string;
  created_at: string;
  steps: PlaygroundRecordedStep[];
  /** Set by listPlaygroundSessions when the file exists but cannot be parsed. */
  corrupt?: boolean;
}

export interface PlaygroundScratchLocation {
  absolutePath: string;
  /** Repo-relative POSIX path for printed commands. */
  repoPath: string;
  tier: StorageDataTier;
  /** Present when the active scope binds a tenant slug. */
  tenant?: string;
}

/** ADF domain prefix for an actuator (`browser-actuator` → `browser`). */
export function resolveActuatorDomain(actuatorId: string): string {
  return actuatorId.replace(/-actuator$/u, '');
}

/** Repo-relative POSIX path for printed commands. */
function playgroundRepoRelative(absolutePath: string): string {
  return path.relative(pathResolver.rootDir(), absolutePath).split(path.sep).join('/');
}

/**
 * Scratch root for playground sessions / ADF drafts / live input payloads.
 * Follows the active scope's storage partition so tenant trials stay tenant-owned.
 * Tests pass `scratchDir` to keep hermetic fixtures off the live floor.
 */
export function resolvePlaygroundScratchLocation(scratchDir?: string): PlaygroundScratchLocation {
  if (scratchDir) {
    const absolutePath = assertSafeRepositoryPath(scratchDir, { allowMissingLeaf: true });
    const classified = classifyStorageFloorPath(absolutePath);
    const partition = classified?.partition;
    if (partition && partition.kind === 'tier') {
      return {
        absolutePath,
        repoPath: playgroundRepoRelative(absolutePath),
        tier: partition.tier,
        ...(partition.tenant ? { tenant: partition.tenant } : {}),
      };
    }
    return {
      absolutePath,
      repoPath: playgroundRepoRelative(absolutePath),
      tier: 'public',
    };
  }
  const scope = resolveScopeContext();
  const candidateTier = scope.tier || 'public';
  const tier = (
    STORAGE_DATA_TIERS.includes(candidateTier as StorageDataTier) ? candidateTier : 'public'
  ) as StorageDataTier;
  const tenant = scope.tenant_slug?.trim() || undefined;
  const absolutePath = resolveStorageFloor(
    'scratch',
    { kind: 'tier', tier, ...(tenant ? { tenant } : {}) },
    PLAYGROUND_SCRATCH_DOMAIN
  );
  return {
    absolutePath,
    repoPath: playgroundRepoRelative(absolutePath),
    tier,
    ...(tenant ? { tenant } : {}),
  };
}

export function playgroundScratchDir(scratchDir?: string): string {
  return resolvePlaygroundScratchLocation(scratchDir).absolutePath;
}

/** Tenant slug when an ADF / scratch path sits on a confidential|personal tenant partition. */
export function playgroundTenantFromPath(filePath: string): string | undefined {
  const classified = classifyStorageFloorPath(filePath);
  const partition = classified?.partition;
  if (!partition || partition.kind !== 'tier' || !partition.tenant) return undefined;
  if (partition.tier === 'public') return undefined;
  return partition.tenant;
}

/**
 * Run `fn` under the tenant-bound `actuator_playground_worker` role when the
 * playground scratch sits on a protected tier. Writes on the tmp floor are
 * admitted by default_allow, but session / ADF / live-input reads — and child
 * actuators that inherit MISSION_ROLE through buildSafeExecEnv — need an
 * authorized identity on that partition. Public scratch stays grant-less.
 * A protected location without a tenant throws [ROLE_TENANT_SCOPE_REQUIRED]
 * rather than assuming unbound.
 */
export async function withPlaygroundScratchRole<T>(
  location: PlaygroundScratchLocation,
  fn: () => T | Promise<T>
): Promise<T> {
  if (location.tier === 'public') return fn();
  return withExecutionContextAsync('actuator_playground_worker', fn, 'worker', location.tenant);
}

function resolveProtectedPlaygroundLocation(filePath: string): PlaygroundScratchLocation | null {
  let absolute: string;
  try {
    absolute = assertSafeRepositoryPath(pathResolver.rootResolve(filePath), {
      allowMissingLeaf: true,
    });
  } catch {
    return null;
  }
  const classified = classifyStorageFloorPath(absolute);
  const partition = classified?.partition;
  if (!partition || partition.kind !== 'tier' || partition.tier === 'public') return null;
  const rel = playgroundRepoRelative(absolute);
  if (!/(?:^|\/)actuator-playground(?:\/|$)/.test(rel)) return null;
  return {
    absolutePath: absolute,
    repoPath: rel,
    tier: partition.tier,
    ...(partition.tenant ? { tenant: partition.tenant } : {}),
  };
}

/**
 * When `filePath` sits on a protected-tier `actuator-playground/` partition,
 * run `fn` under {@link withPlaygroundScratchRole}. Used by `pnpm pipeline`
 * so a tenant scratch draft can be hashed, loaded, and re-read for the run
 * journal without a broader confidential grant. Non-playground paths (catalog
 * pipelines, knowledge/confidential/.../pipelines/, public scratch) are
 * unchanged.
 */
export async function withPlaygroundPathRole<T>(
  filePath: string,
  fn: () => T | Promise<T>
): Promise<T> {
  const location = resolveProtectedPlaygroundLocation(filePath);
  if (!location) return fn();
  return withPlaygroundScratchRole(location, fn);
}

/** Sync counterpart of {@link withPlaygroundPathRole} for sync ADF loaders. */
export function withPlaygroundPathRoleSync<T>(filePath: string, fn: () => T): T {
  const location = resolveProtectedPlaygroundLocation(filePath);
  if (!location || location.tier === 'public') return fn();
  return withExecutionContext('actuator_playground_worker', fn, 'worker', location.tenant);
}

export function resolvePlaygroundSessionPath(session: string, scratchDir?: string): string {
  if (!PLAYGROUND_SESSION_NAME.test(session)) {
    throw new Error(`Invalid session name '${session}' (use letters, digits, ., _, -).`);
  }
  return assertSafeRepositoryPath(
    path.join(playgroundScratchDir(scratchDir), 'sessions', `${session}.json`),
    { allowMissingLeaf: true }
  );
}

export function loadPlaygroundSession(
  session: string,
  scratchDir?: string
): { filePath: string; file: PlaygroundSessionFile } {
  const filePath = resolvePlaygroundSessionPath(session, scratchDir);
  // A session file that exists but cannot be parsed is a corrupt artifact —
  // report it as such instead of misdiagnosing it as an empty session (which
  // would also let a later --record silently overwrite the broken content).
  if (safeExistsSync(filePath)) {
    try {
      const file = readJson<PlaygroundSessionFile>(filePath);
      if (!Array.isArray(file.steps)) file.steps = [];
      return { filePath, file };
    } catch (err) {
      throw new Error(
        `Playground session file exists but is unreadable/corrupt: ${playgroundRepoRelative(filePath)} (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }
  return {
    filePath,
    file: { session, created_at: nowIso(), steps: [] },
  };
}

export function writePlaygroundJson(filePath: string, value: unknown): void {
  safeMkdir(path.dirname(filePath), { recursive: true });
  writeJson(filePath, value);
}

export function resetPlaygroundSession(session: string, scratchDir?: string): void {
  // Resolve the path directly — reset is the repair path for a corrupt file,
  // so it must not load the content it is about to discard.
  const filePath = resolvePlaygroundSessionPath(session, scratchDir);
  writePlaygroundJson(filePath, { session, created_at: nowIso(), steps: [] });
}

export function recordPlaygroundStep(
  session: string,
  entry: Omit<PlaygroundRecordedStep, 'id' | 'recorded_at'>,
  scratchDir?: string
): PlaygroundSessionFile {
  const { filePath, file } = loadPlaygroundSession(session, scratchDir);
  const ordinal = file.steps.length + 1;
  file.steps.push({
    ...entry,
    // Mask secret-named values at rest — the session file is durable state on
    // disk and must never hold cleartext credentials. Emit re-sanitizes into
    // the same {{name}} placeholders, so adf.parameters output is unchanged.
    params: sanitizeRecordedParams(entry.params, new Map()) as Record<string, unknown>,
    id: `step-${ordinal}-${entry.op}`,
    recorded_at: nowIso(),
  });
  writePlaygroundJson(filePath, file);
  return file;
}

/** Read a recorded session for inspection (`--show`). */
export function readPlaygroundSession(session: string, scratchDir?: string): PlaygroundSessionFile {
  return loadPlaygroundSession(session, scratchDir).file;
}

/** List every recorded session on the scratch floor (`--sessions`). */
export function listPlaygroundSessions(scratchDir?: string): PlaygroundSessionFile[] {
  const sessionsDir = path.join(playgroundScratchDir(scratchDir), 'sessions');
  if (!safeExistsSync(sessionsDir)) return [];
  return safeReaddir(sessionsDir)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((entry) => {
      const filePath = path.join(sessionsDir, entry);
      const parsed = readJsonIfPresent<PlaygroundSessionFile>(filePath);
      if (parsed?.session) return parsed;
      // Present but unparseable — keep the session visible and marked rather
      // than silently dropping it from the listing.
      return {
        session: entry.replace(/\.json$/u, ''),
        created_at: '',
        steps: [],
        corrupt: true,
      };
    });
}

/**
 * Remove the most recent step from a session (`--drop-last`). A step that ran
 * successfully but did the wrong thing should not force a full --reset.
 */
export function dropLastPlaygroundStep(
  session: string,
  scratchDir?: string
): { removed: PlaygroundRecordedStep; remaining: number } {
  const { filePath, file } = loadPlaygroundSession(session, scratchDir);
  const removed = file.steps.pop();
  if (!removed) {
    throw new Error(`Playground session '${session}' has no recorded steps to drop.`);
  }
  writePlaygroundJson(filePath, file);
  return { removed, remaining: file.steps.length };
}

export function sanitizeRecordedParams(value: unknown, placeholders: Map<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRecordedParams(item, placeholders));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'string' && SENSITIVE_PARAM_KEY.test(key)) {
        const name = key.replace(/[^a-zA-Z0-9_]/g, '_');
        placeholders.set(name, key);
        out[key] = `{{${name}}}`;
      } else {
        out[key] = sanitizeRecordedParams(item, placeholders);
      }
    }
    return out;
  }
  return value;
}

/** Display-time secret mask for recorded params (--show / --drop-last). */
export function maskRecordedParamsForDisplay(
  params: Record<string, unknown>
): Record<string, unknown> {
  return sanitizeRecordedParams(params, new Map()) as Record<string, unknown>;
}
