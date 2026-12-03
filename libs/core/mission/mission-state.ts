/**
 * libs/core/mission/mission-state.ts
 * State management and prerequisite validation for missions.
 */
import type { StorageDataTier } from '../storage-layout.js';
import { KNOWLEDGE_TIER_RANK } from '../foundation/knowledge-tier.js';
import {
  MISSION_IDENTITY_FILES,
  probeMissionPrerequisiteIdentity,
} from './mission-prerequisite-identity.js';

import * as path from 'node:path';
import { compileSchema } from '../foundation/ajv.js';
import { readJson } from '../foundation/json.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import * as pathResolver from '../path-resolver.js';
import {
  findMissionPath,
  missionDir as resolveMissionDir,
  tenantMissionDir,
} from '../path-resolver.js';
import { logger } from '../core.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
  safeWriteFile,
} from '../secure-io.js';
import { withLock } from '../foundation/lock-utils.js';
import { holdsMissionMutationLock } from './mission-mutation-snapshot.js';
import { withFencedWriterLease, writerLeaseResourceId } from '../lease/writer-lease.js';
import { resolveActiveProfileRoot } from '../authn/profile-root.js';
import { hasAuthority } from '../authority.js';
import { type MissionState, type MissionRelationships, ACTIVE_TIERS } from './mission-types.js';
import { loadMissionManagementConfig } from './mission-management-config.js';
// Registers the owner-scope mission locator behind findMissionPath, so every
// state lookup here resolves an existing mission from its own record.
import '../governance/owner-scope.js';
import { boundTenant, missionTierScanDirs } from '../governance/owner-scope.js';
import { readOrNullOnMissionRefusal } from './mission-lookup.js';
import {
  loadMissionStateAtPath,
  normalizeMissionStateRecord,
  writeMissionStateAtPath,
} from './mission-state-reader.js';
let missionStateValidate: ReturnType<typeof compileSchema> | undefined;
const MISSION_FOCUS_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/mission-focus.schema.json'
);

function missionFocusCatalog(filePath: string) {
  return defineCatalog<{ mission_id?: string; ts?: string }>({
    id: 'mission-focus',
    path: filePath,
    schema: MISSION_FOCUS_SCHEMA_PATH,
  });
}

function getMissionStateValidator() {
  return (missionStateValidate ??= compileSchema(
    pathResolver.rootResolve('knowledge/product/schemas/mission-state.schema.json')
  ));
}

function assertMissionStateSchema(state: MissionState): void {
  const validate = getMissionStateValidator();
  if (validate(state)) return;
  const errors = Array.isArray(validate.errors)
    ? validate.errors
        .map((entry: any) => `${entry.instancePath || '/'} ${entry.message || 'invalid'}`)
        .join('; ')
    : 'unknown schema error';
  throw new Error(`[MISSION_STATE_SCHEMA] Invalid mission state: ${errors}`);
}

export function assertCanGrantMissionAuthority(): void {
  if (!hasAuthority('SUDO')) {
    throw new Error('Sudo authority is required to grant mission access.');
  }
}

export function normalizeRelationships(
  input: any = {},
  overlays: Partial<MissionRelationships> = {}
): MissionRelationships {
  // project/track overlays merge field-by-field below; every other overlay key
  // (e.g. --prerequisites, --relationships-json) used to be dropped here.
  const { project: _project, track: _track, ...overlayRest } = overlays;
  const relationships: MissionRelationships = { ...(input || {}), ...overlayRest };
  for (const key of ['prerequisites', 'successors', 'blockers'] as const) {
    if (input?.[key] !== undefined || overlays[key] !== undefined) {
      relationships[key] = normalizeMissionIdList([
        ...normalizeMissionIdList(input?.[key]),
        ...normalizeMissionIdList(overlays[key]),
      ]);
    }
  }

  if (overlays.project) {
    relationships.project = {
      relationship_type:
        overlays.project.relationship_type ||
        relationships.project?.relationship_type ||
        'independent',
      project_id: overlays.project.project_id || relationships.project?.project_id,
      project_path: overlays.project.project_path || relationships.project?.project_path,
      affected_artifacts:
        overlays.project.affected_artifacts || relationships.project?.affected_artifacts || [],
      gate_impact: overlays.project.gate_impact || relationships.project?.gate_impact || 'none',
      traceability_refs:
        overlays.project.traceability_refs || relationships.project?.traceability_refs || [],
      note: overlays.project.note || relationships.project?.note,
    };
  }

  if (overlays.track) {
    relationships.track = {
      relationship_type:
        overlays.track.relationship_type || relationships.track?.relationship_type || 'belongs_to',
      track_id: overlays.track.track_id || relationships.track?.track_id,
      track_name: overlays.track.track_name || relationships.track?.track_name,
      track_type: overlays.track.track_type || relationships.track?.track_type,
      lifecycle_model: overlays.track.lifecycle_model || relationships.track?.lifecycle_model,
      traceability_refs:
        overlays.track.traceability_refs || relationships.track?.traceability_refs || [],
      note: overlays.track.note || relationships.track?.note,
    };
  }

  return relationships;
}

export function readFocusedMissionId(missionFocusPath: string): string | null {
  if (!safeExistsSync(missionFocusPath)) return null;
  try {
    const safePath = assertSafeRepositoryPath(missionFocusPath);
    const parsed = missionFocusCatalog(safePath).load();
    return typeof parsed?.mission_id === 'string' ? parsed.mission_id.toUpperCase() : null;
  } catch (_) {
    return null;
  }
}

export function writeFocusedMissionId(missionFocusPath: string, missionId: string): void {
  const safePath = assertSafeRepositoryPath(missionFocusPath, { allowMissingLeaf: true });
  const value = { mission_id: missionId.toUpperCase(), ts: nowIso() };
  const validated = missionFocusCatalog(safePath).validate(value, safePath);
  safeWriteFile(safePath, JSON.stringify(validated, null, 2));
}

/** The sovereign-identity issue alone, or null when the profile is complete. */
function inspectMissionIdentityPrerequisite(): string | null {
  const profileRoot = resolveActiveProfileRoot();
  const requiredFiles = MISSION_IDENTITY_FILES.map((name) => path.join(profileRoot, name));
  const missingFiles = requiredFiles.filter((filePath) => !safeExistsSync(filePath));
  const installationIdentity = missingFiles.length ? probeMissionPrerequisiteIdentity() : undefined;
  if (missingFiles.length === 0 || installationIdentity?.ready) return null;
  return (
    `CRITICAL: Sovereign profile incomplete. Missing: ${(installationIdentity?.missing_files ?? missingFiles.map((filePath) => path.basename(filePath))).join(', ')}. ` +
    (installationIdentity?.next ??
      'Please run "pnpm onboarding" (or complete customer onboarding) before creating missions.')
  );
}

export function inspectMissionPrerequisites(): string[] {
  const issues: string[] = [];
  const identityIssue = inspectMissionIdentityPrerequisite();
  if (identityIssue) issues.push(identityIssue);
  if (!safeExistsSync(pathResolver.rootResolve('node_modules'))) {
    issues.push("Missing dependencies. Run 'pnpm install' first.");
  }
  return issues;
}

/**
 * Harness accountability kernel D2: a missing sovereign identity does not
 * stop a public-tier mission — it starts in safe mode (reads, reversible
 * changes; `pnpm kyberion now` reports `not_onboarded`). Personal and
 * confidential tiers still require onboarding, and a missing install always
 * fails. Without an options argument the check stays strict.
 */
export function checkPrerequisites(options: { tier?: string } = {}): void {
  logger.info('🛡️ Validating Sovereign Prerequisites...');
  const identityIssue = inspectMissionIdentityPrerequisite();
  const issues = inspectMissionPrerequisites().filter(
    (issue) => !(identityIssue && issue === identityIssue && options.tier === 'public')
  );
  if (issues.length) throw new Error(issues.join('\n'));
  if (identityIssue && options.tier === 'public') {
    logger.warn(
      '[mission-state] Sovereign profile incomplete — starting this public-tier mission in safe mode (reads and reversible changes; escalate anything else) | next: `pnpm kyberion onboarding --json` names who becomes responsible | evidence: `pnpm kyberion now` mode_reason=not_onboarded'
    );
  }
  // When KYBERION_TENANT is set, confidential mission dirs are tenant-scoped
  // (`active/missions/confidential/{tenant}/`). Creating the bare confidential
  // prefix fails the tenant-segment path policy and breaks `mission kickoff`
  // / `mission start` — so skip confidential entirely until a tenant is bound.
  const tenantSlug = String(getRegisteredEnvText('KYBERION_TENANT') || '')
    .trim()
    .toLowerCase();
  const tiers = ['knowledge/personal/missions', 'active/missions/public'];
  if (tenantSlug) {
    tiers.push(`active/missions/confidential/${tenantSlug}`);
  }
  tiers.forEach((tier) => {
    const fullPath = pathResolver.rootResolve(tier);
    if (!safeExistsSync(fullPath)) {
      logger.warn(`Creating missing tier directory: ${tier}`);
      safeMkdir(fullPath, { recursive: true });
    }
  });

  logger.success('✅ Prerequisites satisfied.');
}

export interface KnowledgeInjectionDeclaration {
  tier: StorageDataTier;
  project?: string;
  domains?: string[];
  tags?: string[];
}

/**
 * Mission tier auto-elevation (KC: knowledge-protocol tier inheritance).
 * Each injection declares its own tier directly — no path-sniffing — so the
 * declaration survives knowledge/ directory reorganizations.
 */
export function calculateRequiredTier(
  injections: KnowledgeInjectionDeclaration[] = [],
  requestedTier?: string
): StorageDataTier {
  const tierWeight: Readonly<Record<string, number>> = KNOWLEDGE_TIER_RANK;

  let maxWeight = requestedTier ? (tierWeight[requestedTier] ?? 0) : 0;
  let currentTier: StorageDataTier = (requestedTier as any) || 'public';

  for (const injection of injections) {
    const tier = injection.tier;
    if (tierWeight[tier] > maxWeight) {
      maxWeight = tierWeight[tier];
      currentTier = tier;
    }
  }

  return currentTier;
}

function customMissionSearchDirs(rootDir: string): string[] {
  return [
    path.join(rootDir, 'knowledge/personal/missions'),
    path.join(rootDir, 'active/missions/confidential'),
    path.join(rootDir, 'active/missions/public'),
  ];
}

function resolveMissionStatePath(
  id: string,
  options: { rootDir?: string; directories?: string[] } = {}
): string | null {
  const missionPath = options.directories
    ? findMissionPathAtRoot(id, options.rootDir || pathResolver.rootDir(), options.directories)
    : options.rootDir
      ? findMissionPathAtRoot(id, options.rootDir)
      : findMissionPath(id);
  if (!missionPath) return null;
  let statePath: string;
  try {
    statePath = assertSafeRepositoryPath(path.join(missionPath, 'mission-state.json'));
  } catch {
    return null;
  }
  return safeExistsSync(statePath) ? statePath : null;
}

function findMissionPathAtRoot(
  id: string,
  rootDir: string,
  directories = customMissionSearchDirs(rootDir)
): string | null {
  for (const directory of directories) {
    let safeDirectory: string;
    try {
      safeDirectory = assertSafeRepositoryPath(directory, { allowMissingLeaf: true });
    } catch {
      continue;
    }
    try {
      const candidate = path.join(safeDirectory, id);
      if (
        safeExistsSync(candidate) &&
        safeLstat(candidate).isDirectory() &&
        safeHistoryPath(candidate)
      )
        return candidate;
      // A tenant-bound process cannot enumerate a tier root — probe its own
      // partition directly; other tenants are invisible by policy anyway.
      const bound = boundTenant();
      if (
        bound &&
        MISSION_TIER_ROOT_RE.test(
          path.relative(pathResolver.rootDir(), safeDirectory).split(path.sep).join('/')
        )
      ) {
        const scopedProbe = path.join(safeDirectory, bound, id);
        if (
          safeExistsSync(scopedProbe) &&
          safeLstat(scopedProbe).isDirectory() &&
          safeHistoryPath(scopedProbe)
        )
          return scopedProbe;
      }
      if (!safeExistsSync(safeDirectory) || !safeLstat(safeDirectory).isDirectory()) continue;
      for (const scopeEntry of safeReaddir(safeDirectory)) {
        const scopedCandidate = path.join(safeDirectory, scopeEntry, id);
        if (
          safeExistsSync(scopedCandidate) &&
          safeLstat(scopedCandidate).isDirectory() &&
          safeHistoryPath(scopedCandidate)
        ) {
          return scopedCandidate;
        }
      }
    } catch (err) {
      logger.warn(`[mission-state] suppressed error in findMissionPathAtRoot: ${err}`);
    }
  }
  return null;
}

function safeHistoryPath(filePath: string): boolean {
  try {
    assertSafeRepositoryPath(filePath);
    return true;
  } catch {
    return false;
  }
}

export function loadState(
  id: string,
  options: { rootDir?: string; directories?: string[] } = {}
): MissionState | null {
  const statePath = resolveMissionStatePath(id, options);
  if (!statePath) return null;
  return loadMissionStateAtPath(statePath);
}

/** Load a mission state from an already resolved repository path. */
export function loadStateAtPath(statePath: string): MissionState | null {
  return loadMissionStateAtPath(statePath);
}

/**
 * Read a legacy state for the explicit repair command. Normal mission
 * callers must use `loadState`, which rejects schema-invalid state before it
 * reaches lifecycle logic.
 */
/**
 * Locate a mission directory for the explicit repair command — the plain
 * directory scan, without the visibility locator. See loadStateForRepair.
 */
export function findMissionPathForRepair(
  id: string,
  options: { rootDir?: string; directories?: string[] } = {}
): string | null {
  const rootDir = options.rootDir || pathResolver.rootDir();
  return findMissionPathAtRoot(id, rootDir, options.directories);
}

export function loadStateForRepair(
  id: string,
  options: { rootDir?: string; directories?: string[] } = {}
): MissionState | null {
  // Repair exists precisely to fix states the visibility boundary can't
  // resolve (legacy ownerless/inconsistent state). Resolve the path with the
  // plain directory scan — going through findMissionPath's locator check
  // would report the repair target itself as OWNER_NOT_VISIBLE. The operator
  // invoked this command explicitly, so the scan is intentional; normal
  // callers keep using the visibility-checked loadState path.
  const rootDir = options.rootDir || pathResolver.rootDir();
  const missionPath = findMissionPathAtRoot(id, rootDir, options.directories);
  if (!missionPath) return null;
  let statePath: string;
  try {
    statePath = assertSafeRepositoryPath(path.join(missionPath, 'mission-state.json'));
  } catch {
    return null;
  }
  if (!safeExistsSync(statePath)) return null;
  try {
    if (!safeLstat(statePath).isFile()) return null;
    return normalizeMissionStateRecord(readJson<MissionState>(statePath));
  } catch (_) {
    return null;
  }
}

export async function saveState(
  id: string,
  state: MissionState,
  {
    alreadyLocked = false,
    missionDir,
  }: {
    alreadyLocked?: boolean;
    /**
     * Write to this mission directory instead of resolving it. finishMission
     * passes the archive copy so the post-archive state never recreates a
     * stub at the (deleted) active path.
     */
    missionDir?: string;
  } = {}
): Promise<void> {
  assertMissionStateSchema(state);
  const tenantDir = state.tenant_slug
    ? tenantMissionDir(id, state.tenant_slug, state.tier)
    : undefined;
  const dir =
    missionDir ||
    (tenantDir && safeExistsSync(tenantDir) ? tenantDir : undefined) ||
    findMissionPath(id) ||
    tenantDir ||
    resolveMissionDir(id, state.tier);
  const safeDir = assertSafeRepositoryPath(dir, { allowMissingLeaf: true });
  if (!safeExistsSync(safeDir)) safeMkdir(safeDir, { recursive: true });

  const doWrite = async () => {
    const statePath = assertSafeRepositoryPath(path.join(safeDir, 'mission-state.json'), {
      allowMissingLeaf: true,
    });
    writeMissionStateAtPath(statePath, state);
  };

  const leasePath = assertSafeRepositoryPath(
    path.join(safeDir, 'coordination', 'writer-lease.json'),
    {
      allowMissingLeaf: true,
    }
  );
  const doFencedWrite = () =>
    withFencedWriterLease({
      resourceId: writerLeaseResourceId(leasePath),
      ownerId: `process:${process.pid}`,
      leasePath,
      fn: doWrite,
    });

  if (alreadyLocked || holdsMissionMutationLock(id)) {
    await doFencedWrite();
  } else {
    await withLock(`mission-${id}`, doFencedWrite);
  }
}

/** Mission statuses that satisfy a dependent's prerequisite. */
export const SATISFIED_PREREQUISITE_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'archived',
]);

/**
 * Normalize a mission id list (prerequisites / successors / blockers):
 * trim, uppercase (mission ids are stored uppercase), drop empties, dedupe.
 * Accepts an array or a comma-separated string.
 */
export function normalizeMissionIdList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const ids = raw
    .map((entry) => (typeof entry === 'string' ? entry.trim().toUpperCase() : ''))
    .filter(Boolean);
  return [...new Set(ids)];
}

/**
 * Load a mission's state from the active tiers, falling back to the archive
 * (`finishMission` moves a mission there and ends it in status `archived`).
 */
export function loadMissionStateIncludingArchive(
  id: string,
  options: { tenantSlug?: string } = {}
): MissionState | null {
  const upperId = id.trim().toUpperCase();
  if (!isValidMissionId(upperId)) return null;
  const active = loadState(upperId);
  if (active) return active;
  const archived = loadArchivedMissionState(upperId);
  return archived && isArchivedMissionVisible(archived, options.tenantSlug) ? archived : null;
}

/**
 * The archive partitions by tier/tenant (`<root>/<tier>/<tenant|shared>/<id>`,
 * with legacy flat `<root>/<id>` still resolvable): apply the same visibility
 * as active lookup (findMissionPath) — a tenant mission is visible only to
 * that tenant (explicit `tenantSlug`, else the KYBERION_TENANT binding).
 */
function isArchivedMissionVisible(archived: MissionState, tenantSlug?: string): boolean {
  if (!archived.tenant_slug) return true;
  const boundTenant = String(tenantSlug || getRegisteredEnvText('KYBERION_TENANT') || '')
    .trim()
    .toLowerCase();
  return archived.tenant_slug.toLowerCase() === boundTenant;
}

function loadArchivedMissionState(upperId: string): MissionState | null {
  try {
    const statePath = findArchivedMissionStatePath(upperId);
    return statePath && safeExistsSync(statePath) ? loadMissionStateAtPath(statePath) : null;
  } catch {
    return null;
  }
}

/**
 * Where an archived mission's `mission-state.json` would be
 * (`<archive>/<tier>/<tenant|shared>/<id>` or the legacy flat `<archive>/<id>`),
 * or null when the mission has no archive directory. The path is returned even
 * when the directory holds no state file: locating it reads no state and does
 * not check the file, because the archive's confidential and personal tiers
 * are protected stores — the caller checks existence and reads it under an
 * authority that may (a missing file is then "not found").
 */
export function findArchivedMissionStatePath(missionId: string): string | null {
  const upperId = missionId.trim().toUpperCase();
  if (!isValidMissionId(upperId)) return null;
  const dir = pathResolver.findArchivedMissionDir(upperId);
  if (!dir) return null;
  return assertSafeRepositoryPath(path.join(dir, 'mission-state.json'), {
    allowMissingLeaf: true,
  });
}

function isValidMissionId(missionId: string): boolean {
  try {
    pathResolver.assertMissionIdArgument(missionId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate mission ids used as dependencies (CLI flag, queue). Throws a
 * `[MISSION_PREREQUISITES_INVALID]` error naming every malformed id.
 */
export function assertValidMissionIdList(ids: string[], label = 'prerequisites'): string[] {
  const invalid = ids.filter((missionId) => !isValidMissionId(missionId));
  if (invalid.length > 0) {
    throw new Error(
      `[MISSION_PREREQUISITES_INVALID] Invalid mission id(s) in ${label}: ${invalid.join(', ')}`
    );
  }
  return ids;
}

/**
 * Archived missions are read-only history. Re-creating one under the same id
 * would shadow it for dependents and, on its own finish, overwrite the
 * archive copy — so create/start refuse it.
 */
export function assertMissionNotArchived(
  missionId: string,
  options: { tenantSlug?: string } = {}
): void {
  const upperId = missionId.trim().toUpperCase();
  if (!isValidMissionId(upperId) || loadState(upperId)) return;
  const archived = loadArchivedMissionState(upperId);
  if (!archived) return;
  // The id is blocked either way (one flat archive), but another tenant's
  // archived mission must not be disclosed.
  if (!isArchivedMissionVisible(archived, options.tenantSlug)) {
    throw new Error(
      `[MISSION_ID_UNAVAILABLE] Mission id ${upperId} is unavailable. Choose a new mission id.`
    );
  }
  throw new Error(
    `[MISSION_ARCHIVED] Mission ${upperId} is archived at ` +
      `${pathResolver.toRepoRelative(
        pathResolver.findArchivedMissionDir(upperId) || pathResolver.archivedMissionDir(upperId)
      )}; archived missions ` +
      'are read-only history. Start a new mission with a new id.'
  );
}

export interface UnmetMissionPrerequisite {
  mission_id: string;
  reason: 'not_found' | 'not_finished' | 'invalid_id';
  status?: string;
}

/** Keep a prepared admission on its governed activation path. */
export function requirePreparedMissionAdmission(
  state: MissionState | null | undefined,
  admissionWorkItem?: string
): void {
  if (state?.status !== 'planned') return;
  const missionDir = findMissionPath(state.mission_id);
  if (!missionDir) return;
  const briefPath = path.join(missionDir, 'evidence', 'mission-brief.json');
  if (!safeExistsSync(briefPath)) return;
  const brief = readJson<{ source?: { kind?: string; ref?: string } }>(briefPath);
  if (
    brief?.source?.kind === 'dot_work_item' &&
    (!admissionWorkItem || brief.source.ref !== admissionWorkItem)
  ) {
    throw new Error(
      '[MISSION_ADMISSION_REQUIRED] Activate this prepared Mission through its governed WorkItem admission.'
    );
  }
}

export function requireMissionDependencies(args: {
  id: string;
  state?: MissionState | null;
  tenantSlug?: string;
  prerequisites?: string[];
  force?: boolean;
}): string[] {
  const { state } = args;
  if (state?.status === 'active') return [];
  const prerequisites = normalizeMissionIdList([
    ...normalizeMissionIdList(state?.relationships?.prerequisites),
    ...normalizeMissionIdList(args.prerequisites),
  ]);
  if (!args.force && prerequisites.length > 0) {
    const { ok, missing } = evaluateMissionPrerequisites(prerequisites, {
      tenantSlug: state?.tenant_slug || args.tenantSlug,
    });
    if (!ok) {
      throw new Error(
        `[MISSION_PREREQUISITES_UNMET] Mission ${args.id.toUpperCase()} cannot start: ` +
          `${describeUnmetPrerequisites(missing)}. Finish them first or rerun with --force.`
      );
    }
  }

  return prerequisites;
}

/**
 * Evaluate mission prerequisites. A prerequisite is satisfied once its mission
 * is completed or archived, wherever its state lives (active tier or archive).
 */
export function evaluateMissionPrerequisites(
  prerequisites: unknown,
  options: { tenantSlug?: string } = {}
): {
  ok: boolean;
  missing: UnmetMissionPrerequisite[];
} {
  const missing: UnmetMissionPrerequisite[] = [];
  for (const missionId of normalizeMissionIdList(prerequisites)) {
    if (!isValidMissionId(missionId)) {
      missing.push({ mission_id: missionId, reason: 'invalid_id' });
      continue;
    }
    const preState = loadMissionStateIncludingArchive(missionId, options);
    if (!preState) missing.push({ mission_id: missionId, reason: 'not_found' });
    else if (!SATISFIED_PREREQUISITE_STATUSES.has(preState.status)) {
      missing.push({ mission_id: missionId, reason: 'not_finished', status: preState.status });
    }
  }
  return { ok: missing.length === 0, missing };
}

/** Human-readable `<ID> (not found)` / `<ID> (status=active)` list. */
export function describeUnmetPrerequisites(missing: UnmetMissionPrerequisite[]): string {
  return missing
    .map((entry) =>
      entry.reason === 'not_found'
        ? `${entry.mission_id} (not found)`
        : entry.reason === 'invalid_id'
          ? `${entry.mission_id} (invalid id)`
          : `${entry.mission_id} (status=${entry.status})`
    )
    .join(', ');
}

/**
 * Dependency check used by the mission queue: the mission's declared
 * prerequisites plus any extra ids (e.g. a queue entry's `dependencies`).
 */
export function checkDependencies(
  missionId: string,
  extraPrerequisites: unknown = []
): { ok: boolean; missing: string[] } {
  const state = loadState(missionId);
  const { ok, missing } = evaluateMissionPrerequisites(
    [
      ...normalizeMissionIdList(state?.relationships?.prerequisites),
      ...normalizeMissionIdList(extraPrerequisites),
    ],
    { tenantSlug: state?.tenant_slug }
  );
  return { ok, missing: missing.map((entry) => entry.mission_id) };
}

export function getActiveMissionSearchDirs(rootDir = pathResolver.rootDir()): string[] {
  if (rootDir !== pathResolver.rootDir()) return customMissionSearchDirs(rootDir);
  const config = loadMissionManagementConfig();
  if (config) {
    return ACTIVE_TIERS.map((tier) => config.directories[tier])
      .filter((d): d is string => !!d)
      .map((d) => pathResolver.rootResolve(d));
  }
  return [pathResolver.active('missions')];
}

/** Tier root under the mission trees (active + archive) — the levels a
 * tenant-bound process may not enumerate because the tenant list itself is
 * out of its io scope. */
const MISSION_TIER_ROOT_RE = /^active\/(?:archive\/)?missions\/(?:personal|confidential|public)$/;

export function listMissionsInSearchDirs(
  options: { rootDir?: string; directories?: string[] } = {}
): Array<{ missionId: string; missionPath: string }> {
  const missions: Array<{ missionId: string; missionPath: string }> = [];
  const scan = (directory: string, depth: number): void => {
    let safeDirectory: string;
    try {
      safeDirectory = assertSafeRepositoryPath(directory, { allowMissingLeaf: true });
    } catch {
      return;
    }
    // A tenant-bound process cannot enumerate a tier root — the tenant list
    // is out of its io scope (the lstat/existsSync denial reads as
    // "missing"). Probe its own partition instead; other tenants are
    // invisible by policy anyway.
    const probeBoundPartition = (): boolean => {
      const rel = path.relative(pathResolver.rootDir(), safeDirectory).split(path.sep).join('/');
      if (!MISSION_TIER_ROOT_RE.test(rel)) return false;
      const probe = missionTierScanDirs(safeDirectory)[0];
      if (probe === safeDirectory) return false; // unbound or public root
      scan(probe, depth + 1);
      return true;
    };
    try {
      if (!safeExistsSync(safeDirectory) || !safeLstat(safeDirectory).isDirectory()) {
        probeBoundPartition();
        return;
      }
    } catch (err) {
      if (!probeBoundPartition()) {
        logger.warn(`[mission-state] suppressed error in listMissionsInSearchDirs: ${err}`);
      }
      return;
    }
    try {
      if (safeExistsSync(path.join(safeDirectory, 'mission-state.json'))) {
        missions.push({
          missionId: path.basename(safeDirectory),
          missionPath: safeDirectory,
        });
        return;
      }
      // Depth 3 covers the partitioned archive layout
      // (active/archive/missions/<tier>/<tenant|shared>/<id>).
      if (depth >= 3) return;
      for (const entry of safeReaddir(safeDirectory)) {
        try {
          const candidate = path.join(safeDirectory, entry);
          if (safeLstat(candidate).isDirectory() && safeHistoryPath(candidate)) {
            scan(candidate, depth + 1);
          }
        } catch (err) {
          logger.warn(`[mission-state] suppressed error in listMissionsInSearchDirs: ${err}`);
        }
      }
    } catch (err) {
      if (!probeBoundPartition()) {
        logger.warn(`[mission-state] suppressed error in listMissionsInSearchDirs: ${err}`);
      }
    }
  };
  for (const dir of options.directories || getActiveMissionSearchDirs(options.rootDir)) {
    scan(dir, 0);
  }
  return missions;
}

export function listActiveMissions(
  options: { rootDir?: string } = {}
): Array<{ missionId: string; missionPath: string }> {
  return listMissionsInSearchDirs(options).filter(
    ({ missionId }) =>
      readOrNullOnMissionRefusal(() => loadState(missionId, options))?.status === 'active'
  );
}
