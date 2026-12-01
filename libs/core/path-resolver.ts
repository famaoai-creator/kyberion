import { KNOWLEDGE_TIERS } from './foundation/knowledge-tier.js';
import type { StorageDataTier } from './storage-layout.js';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rawExistsSync, rawReadTextFile, rawReaddir } from './fs-primitives.js';
import { assertSafeRepositoryPath as assertRepositoryPath } from '#repository-path-boundary';
import { isValidTenantSlug } from './foundation/scope.js';
import { getProcessEnv } from './foundation/process-env.js';
import { parseSafeJsonInput } from './foundation/safe-json.js';

/**
 * Path Resolver Utility v4.0 (Protected VFS Edition)
 * Robust directory mapping with metadata for Deep Sandboxing.
 */

function findProjectRoot(startDir: string): string {
  // (d) Explicit override wins — robust for sub-directory / non-standard cwd execution.
  const envRoot = getProcessEnv('KYBERION_ROOT');
  if (envRoot && rawExistsSync(path.join(envRoot, 'package.json'))) {
    return path.resolve(envRoot);
  }
  return findRepositoryRoot(startDir) ?? process.cwd();
}

function findRepositoryRoot(startDir: string): string | undefined {
  let current = startDir;
  while (current !== path.parse(current).root) {
    const hasRootMarker =
      rawExistsSync(path.join(current, 'AGENTS.md')) ||
      rawExistsSync(path.join(current, 'pnpm-workspace.yaml'));
    if (
      rawExistsSync(path.join(current, 'package.json')) &&
      hasRootMarker &&
      (rawExistsSync(path.join(current, 'libs/actuators')) ||
        rawExistsSync(path.join(current, 'knowledge')))
    ) {
      return current;
    }
    current = path.dirname(current);
  }
  return undefined;
}

const PROJECT_ROOT_DIR = findProjectRoot(process.cwd());
/** The checkout that contains this module (source or bundled dist), independent of KYBERION_ROOT. */
const CODE_REPOSITORY_ROOT = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return findRepositoryRoot(here) ?? '';
  } catch {
    return '';
  }
})();

/**
 * The checkout that owns shared authority state. Delegated authority
 * (charters, approval decisions) is state about the person/tenant — one store
 * per repository, or a grant made through one surface silently stops applying
 * to governed commands run from a linked worktree. A linked worktree's `.git`
 * is a *file* (`gitdir: <main>/.git/worktrees/<name>`); the primary checkout
 * root is the parent of the `.git` dir named by that entry's `commondir`
 * (falling back to two levels up). Reading `.git` as a file throws EISDIR on
 * a real checkout and ENOENT on fixture roots — both mean "already primary",
 * so this is a no-op anywhere but a linked worktree.
 */
function detectPrimaryCheckoutRoot(root: string): string {
  try {
    const marker = rawReadTextFile(path.join(root, '.git'));
    const gitdirLine = /^gitdir:\s*(.+?)\s*$/m.exec(marker);
    if (!gitdirLine) return root;
    const worktreeGitDir = path.resolve(root, gitdirLine[1]);
    const commondirFile = path.join(worktreeGitDir, 'commondir');
    const common = rawExistsSync(commondirFile)
      ? path.resolve(worktreeGitDir, rawReadTextFile(commondirFile).trim())
      : path.resolve(worktreeGitDir, '..', '..');
    if (path.basename(common) !== '.git' || !rawExistsSync(common)) return root;
    const primary = path.dirname(common);
    return primary === root ? root : primary;
  } catch {
    return root;
  }
}

const PRIMARY_CHECKOUT_ROOT_DIR = detectPrimaryCheckoutRoot(PROJECT_ROOT_DIR);

/** The checkout holding the shared authority store — the primary checkout in
 * a linked worktree, otherwise the process root itself. */
export function primaryCheckoutRootDir(): string {
  return PRIMARY_CHECKOUT_ROOT_DIR;
}

/**
 * Repo-relative subtrees that are authority state about the person/tenant
 * rather than checkout content: delegated charters, approval request records,
 * passkey challenges, the approval event log, and tenant approval partitions.
 * In a linked worktree they resolve under the primary checkout so authority
 * is one store per repository.
 */
const AUTHORITY_STORE_PATTERNS: readonly RegExp[] = [
  /^knowledge\/personal\/charters(?:\/|$)/,
  /^knowledge\/confidential\/[^/]+\/charters(?:\/|$)/,
  // The channels root itself is the enumeration point for approval storage
  // channels — without it a linked worktree lists its own (empty) dir and
  // every system-partition request becomes invisible to `kyberion approvals`.
  /^active\/shared\/coordination\/channels$/,
  // The per-channel directory itself (exact, not its contents): the first
  // approval in a fresh primary checkout must create it there, and the
  // missing-ancestor probe walks through it — without it both are refused
  // as "outside the repository" from a linked worktree.
  /^active\/shared\/(?:coordination|observability)\/channels\/[^/]+$/,
  /^active\/shared\/coordination\/channels\/[^/]+\/approvals(?:\/|$)/,
  /^active\/shared\/observability\/channels$/,
  /^active\/shared\/observability\/channels\/[^/]+\/approvals\.jsonl(?:\/|$)/,
  /^active\/shared\/runtime\/tenant-approvals(?:\/|$)/,
];

/** True when a repo-relative path names shared authority state. */
export function isAuthorityStoreRelativePath(repoRelative: string): boolean {
  const rel = repoRelative.split(path.sep).join('/');
  return AUTHORITY_STORE_PATTERNS.some((pattern) => pattern.test(rel));
}

/**
 * The fixed directories above the authority stores (`active`, `active/shared`,
 * `active/shared/coordination`, `knowledge/confidential/<tenant>`, …). They are
 * NOT authority state and grant nothing; secure-io's missing-ancestor probe may
 * only test that they exist, so the first approval in a primary checkout that
 * has no `channels/` yet can still be created from a linked worktree.
 */
const AUTHORITY_STORE_ANCESTOR_PATTERNS: readonly RegExp[] = [
  /^active(?:\/shared(?:\/(?:coordination|observability|runtime))?)?$/,
  /^knowledge(?:\/personal|\/confidential(?:\/[^/]+)?)?$/,
];

/** True when a repo-relative path is a strict ancestor directory of an authority store. */
export function isAuthorityStoreAncestorRelativePath(repoRelative: string): boolean {
  const rel = repoRelative.split(path.sep).join('/');
  return AUTHORITY_STORE_ANCESTOR_PATTERNS.some((pattern) => pattern.test(rel));
}

/**
 * Redirect a resolved absolute path to the primary checkout when it names
 * shared authority state. Applied AFTER vitestLivePath() so test sandboxing
 * wins (its output is a `vitest-live/` path that matches no authority
 * prefix); skipped entirely under Vitest so authority writes in tests stay
 * checkout-local exactly as they did before the remap existed.
 */
function authorityStoreResolved(absolutePath: string): string {
  if (PRIMARY_CHECKOUT_ROOT_DIR === PROJECT_ROOT_DIR) return absolutePath;
  if (getProcessEnv('VITEST')) return absolutePath;
  const rel = path.relative(PROJECT_ROOT_DIR, absolutePath).split(path.sep).join('/');
  if (isAuthorityStoreRelativePath(rel)) return path.join(PRIMARY_CHECKOUT_ROOT_DIR, rel);
  return absolutePath;
}

/**
 * Repo-relative spelling of an absolute path for policy/scope checks.
 * Authority-store paths under the primary checkout keep their canonical
 * repo-relative form; every other path stays process-root-relative (outside
 * the root it still relativizes to `../…` = denied, as before).
 */
export function storeRelativePath(absolutePath: string): string {
  const abs = path.resolve(absolutePath);
  if (PRIMARY_CHECKOUT_ROOT_DIR !== PROJECT_ROOT_DIR) {
    const relPrimary = path.relative(PRIMARY_CHECKOUT_ROOT_DIR, abs).split(path.sep).join('/');
    if (isAuthorityStoreRelativePath(relPrimary)) return relPrimary;
  }
  return path.relative(PROJECT_ROOT_DIR, abs).split(path.sep).join('/');
}

/**
 * True when an absolute path is governed by this process's policy model:
 * inside the process root, or an authority-store path under the primary
 * checkout. Used by the secure-io boundary where "inside root" previously
 * meant exactly one root.
 */
export function isWithinGovernedRoots(absolutePath: string): boolean {
  const abs = path.resolve(absolutePath);
  const rel = path.relative(PROJECT_ROOT_DIR, abs).split(path.sep).join('/');
  if (rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)) return true;
  if (PRIMARY_CHECKOUT_ROOT_DIR === PROJECT_ROOT_DIR) return false;
  const relPrimary = path.relative(PRIMARY_CHECKOUT_ROOT_DIR, abs).split(path.sep).join('/');
  return isAuthorityStoreRelativePath(relPrimary);
}
const ACTIVE_ROOT = path.join(PROJECT_ROOT_DIR, 'active');
const ACTIVE_SHARED_ROOT = path.join(ACTIVE_ROOT, 'shared');
const KNOWLEDGE_ROOT = path.join(PROJECT_ROOT_DIR, 'knowledge');
const SCRIPTS_ROOT = path.join(PROJECT_ROOT_DIR, 'scripts');
const VAULT_ROOT = path.join(PROJECT_ROOT_DIR, 'vault');
const VISION_ROOT = path.join(PROJECT_ROOT_DIR, 'vision');
const INDEX_PATHS = [path.join(KNOWLEDGE_ROOT, 'product/orchestration/global_actuator_index.json')];
const MISSION_MANAGEMENT_CONFIG_PATH = path.join(
  KNOWLEDGE_ROOT,
  'product/governance/mission-management-config.json'
);

export function assertSafeRepositoryPath(
  filePath: string,
  options: {
    allowMissingLeaf?: boolean;
    allowSymlinkLeaf?: boolean;
    rootDir?: string;
  } = {}
): string {
  let rootDir = options.rootDir ?? PROJECT_ROOT_DIR;
  if (
    !options.rootDir &&
    PRIMARY_CHECKOUT_ROOT_DIR !== PROJECT_ROOT_DIR &&
    path.isAbsolute(filePath)
  ) {
    // Authority-store paths live under the primary checkout; they are judged
    // against that root instead of failing the single-root containment check.
    const relPrimary = path
      .relative(PRIMARY_CHECKOUT_ROOT_DIR, path.resolve(filePath))
      .split(path.sep)
      .join('/');
    if (isAuthorityStoreRelativePath(relPrimary)) rootDir = PRIMARY_CHECKOUT_ROOT_DIR;
  }
  return assertRepositoryPath(filePath, { ...options, rootDir });
}

/**
 * Path-resolver bootstrap cannot import secure-io or the governed catalog
 * without recreating their initialization cycle. Keep its raw config probe
 * narrow and apply the same repo-relative path contract as the governed
 * mission-management loader before using any directory value.
 */
export function isSafeMissionManagementPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value)) return false;
  if (value.split(/[\\/]/u).some((segment) => segment === '..')) return false;
  const resolved = path.resolve(PROJECT_ROOT_DIR, value);
  const relative = path.relative(PROJECT_ROOT_DIR, resolved);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

type MissionTier = StorageDataTier;

function readConfiguredMissionSubPath(tier: MissionTier | 'archive'): string | undefined {
  if (!rawExistsSync(MISSION_MANAGEMENT_CONFIG_PATH)) return undefined;
  try {
    const config = parseSafeJsonInput(
      rawReadTextFile(MISSION_MANAGEMENT_CONFIG_PATH),
      'mission management config'
    ) as {
      directories?: Record<string, unknown>;
    };
    const candidate = config.directories?.[tier];
    return isSafeMissionManagementPath(candidate) ? candidate : undefined;
  } catch (_) {
    return undefined;
  }
}

export function rootDir() {
  return PROJECT_ROOT_DIR;
}

/**
 * Validate a repository-local resource without allowing an existing path
 * component to be a symbolic link. This lives with the bootstrap path
 * resolver so policy-engine can validate its own input without importing
 * secure-io (which imports policy-engine during secure-io bootstrap).
 */
export function knowledge(subPath = '') {
  return authorityStoreResolved(path.join(KNOWLEDGE_ROOT, subPath));
}
export function active(subPath = '') {
  return authorityStoreResolved(path.join(ACTIVE_ROOT, subPath));
}
export function scripts(subPath = '') {
  return path.join(SCRIPTS_ROOT, subPath);
}
export function vault(subPath = '') {
  return path.join(VAULT_ROOT, subPath);
}
export function vision(subPath = '') {
  return path.join(VISION_ROOT, subPath);
}
export function capabilityAssets(subPath = '') {
  return path.join(KNOWLEDGE_ROOT, 'product/capability-assets', subPath);
}
/**
 * Live operational subtrees a Vitest run must never write to: delivery
 * outboxes (a running daemon would send fixture messages), audit evidence,
 * ops alerts, inboxes and peer mailboxes. Under Vitest, paths below these
 * prefixes resolve into a per-worker sandbox instead — reads and writes
 * alike, so code under test still round-trips through the same API.
 * Same pattern as approvalStoreRoots(); tests/vitest-active-leak-guard.ts
 * reports anything still leaking.
 */
const VITEST_LIVE_SUBTREES = [
  'shared/coordination/channels/',
  'shared/observability/channels/',
  'shared/logs/audit/',
  'audit/',
  'shared/observability/ops-alerts.jsonl',
  'shared/inbox/',
  'shared/runtime/dot-inbox.jsonl',
  'shared/runtime/peer-messaging/',
  // Internal runtime state a full test run would otherwise leave in the
  // operator's tree.
  'shared/runtime/task-sessions/',
  'shared/runtime/realtime-voice-conversations/',
  'shared/runtime/work-coordination/',
  'shared/observability/work-coordination/',
  'shared/runtime/feedback-loop/',
  // D8 runtime hint store partitions (knowledge/hint-store.ts).
  'shared/runtime/hints/',
  'shared/runtime/tenants/',
  'shared/runtime/tenant-ledger/',
  'shared/runtime/audit-mirror/',
  // Per-tenant approval store partitions (governance/approval-store-location.ts); a
  // safety net — approvalStoreRoots() already isolates them per Vitest run and pool.
  'shared/runtime/tenant-approvals/',
  'shared/runtime/service-receipts/',
  // R5 delegation idempotency reservations (delegation-idempotency.ts).
  'shared/runtime/delegation-idempotency/',
  // Active delegation-child registry (mission/delegation-child-registry.ts):
  // register/unregister during a spawned-CLI test must not touch the
  // operator's live registry.
  'shared/runtime/delegation-children.json',
  'shared/logs/traces/',
  'shared/coordination/orchestration/',
  'shared/coordination/agent-runtime/',
  'shared/coordination/connection-reviews/',
  'shared/coordination/deliverable-reviews/',
  'shared/coordination/chronos/',
  'shared/observability/chronos/',
  'shared/observability/peer-messaging/',
  'shared/observability/mission-control/',
  'shared/observability/protocol-services/',
  'shared/logs/worker-events/',
  'shared/logs/agent-runtime-supervisor/',
  'shared/exports/intent-contract-memory-sync/',
  'shared/runtime/pipeline-runs/',
  'shared/runtime/pipeline-library-runs/',
  'shared/runtime/autonomy-learning/',
  'shared/runtime/run-graphs/',
  'shared/runtime/artifacts/',
  'shared/runtime/distill-candidates/',
  'shared/runtime/reports/',
  'shared/runtime/service-bindings/',
  'shared/runtime/health/',
  'shared/runtime/state/',
  // Browser-operator / sealed-material runtime state: several suites create and
  // wipe these roots, so they must be per-pool or concurrent files delete each
  // other's sessions, jobs and cards (and leak into the operator's tree).
  'shared/runtime/browser-control/',
  'shared/runtime/sealed-material/',
  'shared/runtime/secret-side-channel/',
  // Cross-surface Concierge gate ledger (operator-gate-store.ts): consent /
  // TCC / lobby / terminal pauses record here from many suites.
  'shared/runtime/operator-gates/',
  'shared/runtime/reasoning-failover-events.jsonl',
  // Learned intent→contract outcomes; task-session completion and intent
  // reconciliation record into it from many suites.
  'shared/runtime/intent-contract-memory.json',
  // Audit hash-chain key (chain-integrity.ts); pairs with the sandboxed
  // shared/logs/audit/ so a test chain is keyed and verified inside the sandbox.
  'shared/runtime/audit/',
  // Provider discovery disk cache: suites that probe or seed it must not
  // rewrite the operator's cache (and a fresh CI checkout must stay clean).
  'shared/runtime/provider-cache.json',
  // Tenant token-bucket state and its lock (tenant-rate-limiter.ts).
  'shared/runtime/tenant-rate-limit-state.json',
  'shared/runtime/tenant-rate-limit-state.json.lock',
  // Found by a strict full run on a fresh tree (files the run created).
  'shared/runtime/agent-supervisor/a2a-secret',
  'shared/runtime/current_mission_focus.json',
  'shared/runtime/external-service-registry.json',
  'shared/runtime/oauth/',
  'shared/runtime/voice-loopback-receipts/',
  'shared/runtime/background-review/nudge/',
  // Per-session prompt/tool counters for the long-session hook nudge (provider/session-length-nudge.ts).
  'shared/runtime/session-length/',
  'shared/runtime/mesh-hub/',
  'shared/observability/mesh-hub/',
  // Durable hearing session/receipt state is always isolated during tests.
  'shared/runtime/hearing/',
  // Standing grants (governance/grant-store.ts), tier/tenant partitioned.
  'shared/runtime/grants/',
  // Browser bridge pull mailbox (browser/browser-bridge-mailbox.ts), tier/tenant partitioned.
  'shared/runtime/browser-bridge-mailbox/',
  // Saved seam provider defaults (seam-selection-defaults.ts): operator file and tier/tenant partitions.
  'shared/runtime/seam-selection/defaults.json',
  'shared/runtime/seam-selection-defaults/',
  // System / person custody provider attestations (provider/custody-provider-attestation-store.ts).
  'shared/runtime/provider-attestations/',
  // Customer decision invite links (customer-decision/invite.ts), tier/tenant partitioned.
  'shared/runtime/customer-decision-invites/',
  // Tier/tenant-partitioned resource-usage ledgers (metrics.ts
  // RESOURCE_USAGE_LEDGER_ROOT); the shared `metrics` collector appends to them.
  'shared/runtime/usage-ledger/',
  // Tier/tenant-partitioned execution-metrics ledgers (metrics.ts
  // EXECUTION_METRICS_LEDGER_ROOT); the shared collector's `record` appends to them.
  'shared/runtime/execution-metrics/',
  // Mission history FTS indexes (history-search-index.ts).
  'shared/runtime/history-search/',
  // swiftc output and module cache of the Apple FM bridge (macOS only; a test
  // that compiles it must not populate the operator's binary cache).
  'shared/runtime/apple-intelligence/',
  // Latest skill response for the reflex-terminal feedback loop (skill-wrapper).
  'shared/last_response.json',
];
export const VITEST_LIVE_SANDBOX_ROOT = 'active/shared/runtime/vitest-live';
/**
 * Live stores OUTSIDE `active/` (repo-root-relative). Same sandbox, under a
 * `repo/` segment so they cannot collide with the active-relative subtrees.
 * `work/metrics/` holds the execution-metrics and resource-usage ledgers that
 * the shared `metrics` collector appends to from many code paths.
 */
const VITEST_LIVE_REPO_SUBTREES = ['work/metrics/'];

/**
 * Whether the project root (KYBERION_ROOT / cwd) is the checkout this code runs
 * from. A fixture root (a temp tree) is already isolated, so Vitest sandbox
 * remaps (vitestLivePath, approvalStoreRoots' tenant partitions) skip it.
 */
export function isCodeRepositoryRoot(): boolean {
  return PROJECT_ROOT_DIR === CODE_REPOSITORY_ROOT;
}

/** Map an absolute path inside a live subtree to the Vitest sandbox; other paths pass through. */
export function vitestLivePath(absolutePath: string): string {
  if (!getProcessEnv('VITEST')) return absolutePath;
  // Only the checkout this code runs from holds live state; a fixture root
  // (KYBERION_ROOT pointed at a temp tree, in this process or a spawned child)
  // is already isolated and must resolve identically in parent and child.
  if (PROJECT_ROOT_DIR !== CODE_REPOSITORY_ROOT) return absolutePath;
  const pool = (getProcessEnv('VITEST_POOL_ID') || '0').replace(/[^\w-]/g, '');
  const run = getProcessEnv('KYBERION_VITEST_RUN_ID')?.replace(/[^\w-]/g, '');
  const poolPartition = run ? `pool-${pool}-run-${run}` : `pool-${pool}`;
  const sandbox = path.join(PROJECT_ROOT_DIR, VITEST_LIVE_SANDBOX_ROOT, poolPartition);
  const repoRelative = path.relative(PROJECT_ROOT_DIR, absolutePath).split(path.sep).join('/');
  if (VITEST_LIVE_REPO_SUBTREES.some((prefix) => `${repoRelative}/`.startsWith(prefix))) {
    return path.join(sandbox, 'repo', repoRelative);
  }
  const relative = path.relative(ACTIVE_ROOT, absolutePath).split(path.sep).join('/');
  if (!isPathInsideOrEqual(ACTIVE_ROOT, absolutePath)) return absolutePath;
  const hit = VITEST_LIVE_SUBTREES.some((prefix) =>
    prefix.endsWith('/') ? `${relative}/`.startsWith(prefix) : relative === prefix
  );
  return hit ? path.join(sandbox, relative) : absolutePath;
}

export function shared(subPath = '') {
  return authorityStoreResolved(vitestLivePath(path.join(ACTIVE_SHARED_ROOT, subPath)));
}
export function sharedTmp(subPath = '') {
  const base = path.join(ACTIVE_SHARED_ROOT, 'tmp');
  return path.join(base, subPath);
}

export type VolatileScope = 'session' | 'mission' | 'project' | 'personal' | 'tenant' | 'global';
export type VolatileCadence = 'resident' | 'daily' | 'weekly' | 'adhoc-ttl';

/**
 * Resolves the physical path for a volatile knowledge face.
 * Scope × cadence determine the canonical location under active/.
 *
 * @param scope   - Volatile scope (session/mission/project/personal/tenant/global)
 * @param ref     - Scope reference: mission-id, project-id, tenant-slug, session-id, or null
 * @param opts    - Optional: cadence and periodKey (YYYY-MM-DD or YYYY-Www)
 * @param opts.cadence   - Temporal cycle (defaults to 'resident')
 * @param opts.periodKey - Period key for daily/weekly faces
 * @param opts.tier      - Data tier (defaults to 'confidential')
 */
export function volatile(
  scope: VolatileScope,
  ref: string | null = null,
  opts: {
    cadence?: VolatileCadence;
    periodKey?: string;
    tier?: StorageDataTier;
  } = {}
): string {
  const cadence = opts.cadence ?? 'resident';
  const tier = opts.tier ?? 'confidential';
  const normalRef = ref ? normalizePathSegment(ref, 'shared') : null;

  switch (scope) {
    case 'session': {
      const sessionId = normalRef || 'default-session';
      return path.join(ACTIVE_SHARED_ROOT, 'runtime', 'session', sessionId);
    }
    case 'mission': {
      if (!normalRef) throw new Error('volatile(mission) requires a mission ref');
      const missionPath =
        findMissionPath(normalRef) ?? path.join(ACTIVE_ROOT, 'missions', tier, normalRef);
      return missionPath;
    }
    case 'project': {
      if (!normalRef) throw new Error('volatile(project) requires a project ref');
      return path.join(ACTIVE_ROOT, 'projects', tier, normalRef);
    }
    case 'personal': {
      const personalBase = path.join(ACTIVE_ROOT, 'personal');
      if (cadence === 'daily' && opts.periodKey) {
        return path.join(personalBase, 'journal', opts.periodKey + '.md');
      }
      if (cadence === 'weekly' && opts.periodKey) {
        return path.join(personalBase, 'weekly', opts.periodKey + '.md');
      }
      if (cadence === 'daily') {
        return path.join(personalBase, 'today', 'TODO.md');
      }
      return personalBase;
    }
    case 'tenant': {
      if (!normalRef) throw new Error('volatile(tenant) requires a tenant slug ref');
      return path.join(ACTIVE_ROOT, 'projects', tier, normalRef);
    }
    case 'global': {
      return ACTIVE_SHARED_ROOT;
    }
    default:
      throw new Error(`Unknown volatile scope: ${scope}`);
  }
}
export function sharedExports(subPath = '') {
  const base = path.join(ACTIVE_SHARED_ROOT, 'exports');
  return path.join(base, subPath);
}

export function sharedLogsAudit(subPath = '') {
  const base = path.join(ACTIVE_SHARED_ROOT, 'logs', 'audit');
  return path.join(base, subPath);
}

export function sharedLogsProcess(subPath = '') {
  const base = path.join(ACTIVE_SHARED_ROOT, 'logs', 'process');
  return path.join(base, subPath);
}

export function sharedLogsSurfaces(subPath = '') {
  const base = path.join(ACTIVE_SHARED_ROOT, 'logs', 'surfaces');
  return path.join(base, subPath);
}

export function sharedLogsTraces(subPath = '') {
  const base = path.join(ACTIVE_SHARED_ROOT, 'logs', 'traces');
  return path.join(base, subPath);
}

export function isProtected(filePath: string) {
  const resolved = path.resolve(filePath);
  if (resolved.startsWith(KNOWLEDGE_ROOT)) return true;
  if (resolved.startsWith(VAULT_ROOT)) return true;
  if (resolved.startsWith(VISION_ROOT)) return true;
  if (resolved.startsWith(SCRIPTS_ROOT) && !resolved.includes('active')) return true;
  return false;
}

export function capabilityDir(capabilityName: string) {
  const indexPath = INDEX_PATHS.find((candidate) => rawExistsSync(candidate));
  if (!indexPath) return path.join(PROJECT_ROOT_DIR, 'libs/actuators', capabilityName);
  const index = parseSafeJsonInput(rawReadTextFile(indexPath), 'actuator index') as {
    actuators?: unknown;
    s?: unknown;
    skills?: unknown;
  };
  const capabilityList = [index.actuators, index.s, index.skills].find(Array.isArray) ?? [];
  const capability = capabilityList.find((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    return (record.n || record.name) === capabilityName;
  });

  if (
    capability &&
    typeof capability === 'object' &&
    !Array.isArray(capability) &&
    typeof (capability as Record<string, unknown>).path === 'string'
  ) {
    return path.join(PROJECT_ROOT_DIR, (capability as Record<string, unknown>).path as string);
  }

  // Actuator fallback
  const actuatorPath = path.join(PROJECT_ROOT_DIR, 'libs/actuators', capabilityName);
  if (rawExistsSync(actuatorPath)) return actuatorPath;

  return path.join(PROJECT_ROOT_DIR, capabilityName);
}

export const skillDir = capabilityDir;

export function capabilityEntry(capabilityName: string) {
  return path.join(
    PROJECT_ROOT_DIR,
    'dist',
    'libs',
    'actuators',
    capabilityName,
    'src',
    'index.js'
  );
}

export function missionDir(
  missionId: string,
  tier: StorageDataTier = 'confidential',
  tenantSlug?: string
) {
  assertMissionIdArgument(missionId);
  const subPath = readConfiguredMissionSubPath(tier) || 'active/missions';

  const dir = tenantSlug
    ? path.join(PROJECT_ROOT_DIR, subPath, normalizeTenantWorkspaceSegment(tenantSlug), missionId)
    : path.join(PROJECT_ROOT_DIR, subPath, missionId);
  return dir;
}

/**
 * Validate identifiers before they become filesystem segments. In particular,
 * CLI flags such as `--HELP` must never materialize as mission directories.
 * This resolver is intentionally read-only; writers must create the returned
 * parent through secure-io after their own authority check.
 */
export function assertMissionIdArgument(missionId: string): void {
  const value = String(missionId || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/.test(value) || value.startsWith('--')) {
    throw new Error(`[path-resolver] invalid mission id '${missionId}'`);
  }
}

const VOLATILE_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9._])?$/;

/**
 * Strict id check for state keyed by a session or mission id. volatile()
 * normalizes refs for backward compatibility, so `a/b` and `a-b` share a
 * directory; callers keying sensitive state must validate and reject instead.
 */
const VOLATILE_ID_ASSERTS: Record<'session' | 'mission', (id: string, raw: unknown) => void> = {
  session: (id, raw) => {
    if (!VOLATILE_SESSION_ID.test(id) || id.includes('..'))
      throw new Error(`[path-resolver] invalid session id '${String(raw)}'`);
  },
  mission: (id) => assertMissionIdArgument(id),
};

export function assertVolatileId(kind: 'session' | 'mission', value: unknown): string {
  if (!Object.hasOwn(VOLATILE_ID_ASSERTS, kind))
    throw new Error(`[path-resolver] unknown volatile id kind '${String(kind)}'`);
  const id = typeof value === 'string' ? value.trim() : '';
  VOLATILE_ID_ASSERTS[kind](id, value);
  return id;
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

function normalizePathSegment(value: string, fallback = 'shared') {
  return (
    trimDashes(
      String(value || '')
        .trim()
        .replace(/[\\/]+/g, '-')
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
    ) || fallback
  );
}

function normalizeTenantWorkspaceSegment(value = 'shared'): string {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  if (normalized === 'shared') return normalized;
  if (!isValidTenantSlug(normalized)) {
    throw new Error(`[path-resolver] invalid tenant slug '${value}'`);
  }
  return normalized;
}

/**
 * Returns the workspace directory for a project.
 * Path: active/projects/{tier}/{tenantOrShared}/{projectId}/
 */
export function projectWorkspaceDir(
  projectId: string,
  tier: StorageDataTier = 'public',
  tenantSlug = 'shared',
  rootDir = PROJECT_ROOT_DIR
): string {
  const dir = path.join(
    path.resolve(rootDir, 'active'),
    'projects',
    tier,
    normalizeTenantWorkspaceSegment(tenantSlug),
    normalizePathSegment(projectId, 'project')
  );
  return dir;
}

/**
 * Returns the project OS scaffold directory for a project.
 * Path: active/projects/{tier}/{tenantOrShared}/{projectId}/project-os/
 */
export function projectOsDir(
  projectId: string,
  tier: StorageDataTier = 'public',
  tenantSlug = 'shared',
  rootDir = PROJECT_ROOT_DIR
): string {
  const dir = path.join(projectWorkspaceDir(projectId, tier, tenantSlug, rootDir), 'project-os');
  return dir;
}

/**
 * Returns the live project operational state directory.
 * Path: active/projects/{tier}/{tenantOrShared}/{projectId}/state/
 */
export function projectStateDir(
  projectId: string,
  tier: StorageDataTier = 'public',
  tenantSlug = 'shared',
  rootDir = PROJECT_ROOT_DIR
): string {
  const dir = path.join(projectWorkspaceDir(projectId, tier, tenantSlug, rootDir), 'state');
  return dir;
}

/**
 * Returns the workspace directory for an organization operating model.
 * Path: active/organizations/{tier}/{tenantOrShared}/{organizationId}/
 */
export function organizationWorkspaceDir(
  organizationId: string,
  tier: StorageDataTier = 'public',
  tenantSlug = 'shared',
  rootDir = PROJECT_ROOT_DIR
): string {
  const dir = path.join(
    path.resolve(rootDir, 'active'),
    'organizations',
    tier,
    normalizeTenantWorkspaceSegment(tenantSlug),
    normalizePathSegment(organizationId, 'organization')
  );
  return dir;
}

/**
 * Returns the live organization operational state directory.
 * Path: active/organizations/{tier}/{tenantOrShared}/{organizationId}/state/
 */
export function organizationStateDir(
  organizationId: string,
  tier: StorageDataTier = 'public',
  tenantSlug = 'shared',
  rootDir = PROJECT_ROOT_DIR
): string {
  const dir = path.join(
    organizationWorkspaceDir(organizationId, tier, tenantSlug, rootDir),
    'state'
  );
  return dir;
}

/**
 * Returns where a finished mission lives once archived
 * (mission-management-config.json `directories.archive`, default
 * `active/archive/missions/<ID>`). `findMissionPath` deliberately does not
 * search here: archived missions are read-only history, looked up explicitly.
 */
export function archivedMissionsRoot(): string {
  return path.join(
    PROJECT_ROOT_DIR,
    readConfiguredMissionSubPath('archive') || 'active/archive/missions'
  );
}

/**
 * Where a finished mission's directory is moved at archive time. The canonical
 * layout mirrors the active one — `archiveRoot/<tier>/<tenant|shared>/<ID>` —
 * so archived confidential/personal content falls under the same
 * `tenant_scope.protected_prefixes` as active missions. Without `options`, the
 * legacy flat `<root>/<ID>` location is returned (pre-partition archives).
 */
export function archivedMissionDir(
  missionId: string,
  options: { tier?: string; tenant?: string } | undefined = undefined
): string {
  assertMissionIdArgument(missionId);
  const id = missionId.toUpperCase();
  if (options === undefined) return path.join(archivedMissionsRoot(), id);
  const tier = options.tier && ARCHIVE_TIER_DIRS.has(options.tier) ? options.tier : 'public';
  return path.join(
    archivedMissionsRoot(),
    tier,
    normalizeTenantWorkspaceSegment(options.tenant || 'shared'),
    id
  );
}

/** Tier directories under the mission archive root (storage tiers plus `ephemeral`). */
export const ARCHIVE_TIER_DIRS: ReadonlySet<string> = new Set([
  'public',
  'confidential',
  'personal',
  'ephemeral',
]);

/** Tenant partition names inside an archive tier dir — slugs plus `shared`. */
function archiveTenantSegments(tierDir: string): string[] {
  if (!rawExistsSync(tierDir)) return [];
  try {
    return rawReaddir(tierDir)
      .filter((entry) => entry === 'shared' || isValidTenantSlug(entry))
      .sort();
  } catch (_) {
    return [];
  }
}

/**
 * Locates an archived mission directory across both layouts:
 * `<root>/<tier>/<tenant|shared>/<id>` (canonical) and `<root>/<id>`
 * (pre-partition legacy). Prefers a dir carrying mission-state.json when both
 * exist; several stated dirs throw OWNER_AMBIGUOUS. Returns undefined when
 * nothing matches — archived missions are looked up explicitly, never found
 * through findMissionPath.
 */
export function findArchivedMissionDir(
  missionId: string,
  options: { archiveRoot?: string } = {}
): string | undefined {
  const root = options.archiveRoot ?? archivedMissionsRoot();
  const id = missionId.toUpperCase();
  const candidates: string[] = [];
  const consider = (dir: string) => {
    if (isMissionDirectory(dir)) candidates.push(dir);
  };
  consider(path.join(root, id));
  try {
    for (const tier of rawReaddir(root).filter((entry) => ARCHIVE_TIER_DIRS.has(entry))) {
      for (const segment of archiveTenantSegments(path.join(root, tier))) {
        consider(path.join(root, tier, segment, id));
      }
    }
  } catch (_) {
    // An unreadable archive root still reports whatever the flat probe saw.
  }
  if (candidates.length === 0) return undefined;
  const stated = candidates.filter((candidate) =>
    rawExistsSync(path.join(candidate, 'mission-state.json'))
  );
  if (stated.length === 1) return stated[0];
  if (stated.length > 1) throw missionAmbiguousError(id, stated);
  return candidates[0];
}

/**
 * Returns the path to the audit directory for a given mission (tier-aware).
 */
export function missionAuditDir(missionId: string, tier: StorageDataTier = 'confidential') {
  const missionPath =
    findMissionPath(missionId) ?? path.join(ACTIVE_ROOT, 'missions', tier, missionId);
  const dir = path.join(missionPath, 'audit');
  return dir;
}

/**
 * Returns the path to the evidence directory for a given mission.
 */
export function missionEvidenceDir(missionId: string) {
  const missionPath = findMissionPath(missionId);
  if (!missionPath) return null;
  const dir = path.join(missionPath, 'evidence');
  return dir;
}

/**
 * Returns the mission directory scoped to a specific tenant.
 * Path: active/missions/{tier}/{tenantSlug}/{missionId}/
 * Used when creating tenant-bound missions to make tenant ownership
 * visible in the filesystem (not just inside mission-state.json).
 */
export function tenantMissionDir(
  missionId: string,
  tenantSlug: string,
  tier: StorageDataTier = 'confidential'
): string {
  assertMissionIdArgument(missionId);
  const subPath = readConfiguredMissionSubPath(tier) || 'active/missions';
  const dir = path.join(
    PROJECT_ROOT_DIR,
    subPath,
    normalizeTenantWorkspaceSegment(tenantSlug),
    missionId
  );
  return dir;
}

function currentTenantSlug(): string | undefined {
  const value = String(getProcessEnv('KYBERION_TENANT') || '')
    .trim()
    .toLowerCase();
  return isValidTenantSlug(value) ? value : undefined;
}

function isMissionDirectory(candidate: string): boolean {
  // A mission-local .git alone is not sufficient: archived/exported shells can
  // retain .git while lacking mission state and must not shadow a real mission
  // path. Tests and early lifecycle phases may legitimately create the mission
  // directory before mission-state.json is materialized, so do not require the
  // state file here; reject only the git-only shell shape.
  if (!rawExistsSync(candidate)) return false;
  try {
    const entries = rawReaddir(candidate);
    return !entries.includes('.git') || entries.some((entry) => entry !== '.git');
  } catch (_) {
    return false;
  }
}

/**
 * Locates an existing mission from its own record (registered by owner-scope,
 * which sits above this module). Returns the mission directory, or undefined
 * when no mission state is visible; throws when the id is ambiguous.
 */
export type MissionLocator = (missionId: string) => string | undefined;

const MISSION_LOCATOR = Symbol.for('kyberion.pathResolver.missionLocator');

export function registerMissionLocator(locator: MissionLocator): void {
  (globalThis as Record<symbol, unknown>)[MISSION_LOCATOR] = locator;
}

function registeredMissionLocator(): MissionLocator | undefined {
  return (globalThis as Record<symbol, unknown>)[MISSION_LOCATOR] as MissionLocator | undefined;
}

/**
 * Finds a mission directory. An existing mission (one with mission-state.json)
 * is located from its own record via the registered locator: the same answer
 * as resolveOwnerScope, across tiers and tenant partitions. The directory scan
 * below then only finds a pre-materialized mission (no state yet), searching
 * personal -> confidential -> public.
 */
let locatingMission = false;

/** Same `[CODE] what — why | next: remedy` shape as OwnerScopeError. */
function missionNotVisibleError(missionId: string): Error {
  const error = new Error(
    `[OWNER_NOT_VISIBLE] mission ${missionId} exists but is not resolvable by this process — ` +
      'its state belongs to another tenant or disagrees with its directory | ' +
      'next: run under the owning tenant, or repair the mission state'
  );
  (error as Error & { code: string }).code = 'OWNER_NOT_VISIBLE';
  return error;
}

/** The same id exists under several tenant partitions — callers must not pick one. */
function missionAmbiguousError(missionId: string, candidates: string[]): Error {
  const error = new Error(
    `[OWNER_AMBIGUOUS] mission ${missionId} matches ${candidates.length} tenant partitions — ` +
      'a plain scan cannot tell them apart | ' +
      'next: resolve through the registered mission locator or scope the process to a tenant'
  );
  (error as Error & { code: string }).code = 'OWNER_AMBIGUOUS';
  (error as Error & { candidates: string[] }).candidates = candidates;
  return error;
}

/** Tenant partitions under a mission tier dir (`missions/<tier>/<tenant>/`). */
function missionTenantPartitions(tierDir: string): string[] {
  if (!rawExistsSync(tierDir)) return [];
  try {
    return rawReaddir(tierDir)
      .filter((entry) => isValidTenantSlug(entry))
      .sort();
  } catch (_) {
    return [];
  }
}

export function findMissionPath(missionId: string): string | null {
  assertMissionIdArgument(missionId);
  // The locator reads through secure-io, whose permission check resolves the
  // caller identity, which may look a mission up again. That nested lookup
  // takes the plain scan (the behavior before the locator existed) instead
  // of re-entering the locator, which would recurse without bound.
  const locator = locatingMission ? undefined : registeredMissionLocator();
  if (locator) {
    locatingMission = true;
    let located: string | undefined;
    try {
      located = locator(missionId);
    } finally {
      locatingMission = false;
    }
    if (located) return located;
  }
  // With a locator, a canonical (upper-case) directory holding a state the
  // locator did not resolve belongs to a scope this process may not see, or is
  // inconsistent. Returning null would let a caller create a second copy, so
  // it fails closed. A stateless (pre-materialized) directory, a non-canonical
  // (lower-case) name the locator does not search, and the legacy unpartitioned
  // root keep the plain-scan behavior.
  const canonical = missionId.toUpperCase();
  const accept = (candidate: string, legacy = false): boolean => {
    if (!isMissionDirectory(candidate)) return false;
    if (!locator || legacy || path.basename(candidate) !== canonical) return true;
    if (!rawExistsSync(path.join(candidate, 'mission-state.json'))) return true;
    throw missionNotVisibleError(missionId);
  };
  const tiers: MissionTier[] = [...KNOWLEDGE_TIERS];

  for (const tier of tiers) {
    const subPath = readConfiguredMissionSubPath(tier);
    if (subPath) {
      const tenant = currentTenantSlug();
      if (tenant) {
        const scopedPath = path.join(PROJECT_ROOT_DIR, subPath, tenant, missionId);
        if (accept(scopedPath)) return scopedPath;
      }
      // Tenant-bound missions live at `missions/<tier>/<tenant>/<id>`: an
      // UNBOUND process must still find them, else a caller falls back to the
      // unqualified `<tier>/<id>` layout and materializes a skeleton that
      // shadows the real mission. A tenant-bound process sees only its own
      // partition — another tenant's missions are invisible, never ambiguous.
      // Bare and tenant-qualified hits for the same id are ambiguous unless
      // exactly one carries a state — never pick silently.
      const barePath = path.join(PROJECT_ROOT_DIR, subPath, missionId);
      const tierMatches: string[] = [];
      if (isMissionDirectory(barePath)) tierMatches.push(barePath);
      if (!tenant) {
        for (const partition of missionTenantPartitions(path.join(PROJECT_ROOT_DIR, subPath))) {
          const candidate = path.join(PROJECT_ROOT_DIR, subPath, partition, missionId);
          if (isMissionDirectory(candidate)) tierMatches.push(candidate);
        }
      }
      if (tierMatches.length > 1) {
        // A dir holding mission-state.json outranks stateless shells (e.g. a
        // skeleton left by a failed kickoff or a volatile-face write): exactly
        // one stated dir resolves, several stated dirs are genuinely ambiguous.
        const stated = tierMatches.filter((candidate) =>
          rawExistsSync(path.join(candidate, 'mission-state.json'))
        );
        if (stated.length === 1) {
          if (accept(stated[0])) return stated[0];
        } else {
          throw missionAmbiguousError(missionId, tierMatches);
        }
      } else if (tierMatches.length === 1 && accept(tierMatches[0])) {
        return tierMatches[0];
      }
    }
  }

  // Legacy fallback
  const legacyPath = path.join(ACTIVE_ROOT, 'missions', missionId);
  if (accept(legacyPath, true)) return legacyPath;

  return null;
}

export function resolve(logicalPath: string) {
  if (!logicalPath) return PROJECT_ROOT_DIR;
  if (logicalPath.startsWith('capability://')) {
    const parts = logicalPath.slice(13).split('/');
    return path.join(capabilityDir(parts[0]), parts.slice(1).join('/'));
  }
  if (logicalPath.startsWith('skill://')) {
    const parts = logicalPath.slice(8).split('/');
    return path.join(capabilityDir(parts[0]), parts.slice(1).join('/'));
  }
  if (logicalPath.startsWith('active/shared/')) {
    return shared(logicalPath.replace('active/shared/', ''));
  }
  return authorityStoreResolved(
    vitestLivePath(
      path.isAbsolute(logicalPath) ? logicalPath : path.resolve(PROJECT_ROOT_DIR, logicalPath)
    )
  );
}

export function rootResolve(relativePath: string) {
  return authorityStoreResolved(
    vitestLivePath(
      path.isAbsolute(relativePath) ? relativePath : path.join(PROJECT_ROOT_DIR, relativePath)
    )
  );
}

/**
 * (a) Convert an absolute path under the project root to a portable, repo-relative path.
 * Call this BEFORE persisting any path into a registry / ADF / JSON so stored paths never
 * embed a machine-specific prefix (e.g. a `<home>/<user>/...` absolute path). A path that is
 * already relative, or absolute but OUTSIDE the project root, is returned unchanged.
 */
export function toRepoRelative(targetPath: string): string {
  if (!targetPath || !path.isAbsolute(targetPath)) return targetPath;
  const rel = path.relative(PROJECT_ROOT_DIR, targetPath).split(path.sep).join('/');
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  // An authority-store path under the primary checkout is repository state,
  // not a foreign absolute path: persist its canonical repo-relative form.
  const relPrimary = path.relative(PRIMARY_CHECKOUT_ROOT_DIR, targetPath).split(path.sep).join('/');
  if (isAuthorityStoreRelativePath(relPrimary)) return relPrimary;
  return targetPath;
}

/**
 * (b) Normalize a stored path for portability. Relativizes an absolute path that lives
 * under the project root; flags a foreign absolute path (outside the root) so callers can
 * warn instead of silently persisting a machine-specific path. Relative paths pass through.
 */
export function normalizeStoredPath(targetPath: string): { path: string; foreign: boolean } {
  if (!targetPath || !path.isAbsolute(targetPath)) return { path: targetPath, foreign: false };
  const rel = path.relative(PROJECT_ROOT_DIR, targetPath).split(path.sep).join('/');
  if (isPathInside(PROJECT_ROOT_DIR, targetPath)) return { path: rel, foreign: false };
  return { path: targetPath, foreign: true };
}

/** Whether `candidate` is strictly inside `parent` (equality is not inside). */
export function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** Whether `candidate` is inside `parent` or equal to it (containment, not strict-inside). */
export function isPathInsideOrEqual(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

// Named export for older scripts that import * as pathResolver
export const pathResolver = {
  rootDir: () => PROJECT_ROOT_DIR,
  activeRoot: () => ACTIVE_ROOT,
  knowledgeRoot: () => KNOWLEDGE_ROOT,
  scriptsRoot: () => SCRIPTS_ROOT,
  vaultRoot: () => VAULT_ROOT,
  visionRoot: () => VISION_ROOT,
  knowledge,
  active,
  scripts,
  vault,
  vision,
  capabilityAssets,
  shared,
  sharedTmp,
  sharedExports,
  sharedLogsAudit,
  sharedLogsProcess,
  sharedLogsSurfaces,
  sharedLogsTraces,
  isProtected,
  capabilityEntry,
  capabilityDir,
  skillDir,
  missionDir,
  assertMissionIdArgument,
  assertVolatileId,
  projectWorkspaceDir,
  projectOsDir,
  projectStateDir,
  organizationWorkspaceDir,
  organizationStateDir,
  missionAuditDir,
  missionEvidenceDir,
  tenantMissionDir,
  findMissionPath,
  archivedMissionsRoot,
  archivedMissionDir,
  findArchivedMissionDir,
  volatile,
  resolve,
  rootResolve,
  vitestLivePath,
  toRepoRelative,
  normalizeStoredPath,
  isPathInside,
  isPathInsideOrEqual,
  primaryCheckoutRootDir,
  isAuthorityStoreRelativePath,
  isAuthorityStoreAncestorRelativePath,
  storeRelativePath,
  isWithinGovernedRoots,
};
