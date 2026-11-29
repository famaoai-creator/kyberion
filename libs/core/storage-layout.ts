import * as path from 'node:path';
import {
  PARTITIONED_RUNTIME_STATE_ROOTS,
  PARTITIONED_RUNTIME_LEDGER_ROOTS,
  STORAGE_FLOOR_ROOTS,
  SURFACE_MANAGEMENT_ROOT_PATH,
} from './foundation/runtime-state-roots.js';
import { createHash } from 'node:crypto';
import { rootDir } from './path-resolver.js';
import { isReservedScopeName, isValidTenantSlug } from './foundation/scope.js';
import type { KnowledgeTier } from './foundation/knowledge-tier.js';

export { PARTITIONED_RUNTIME_STATE_ROOTS, PARTITIONED_RUNTIME_LEDGER_ROOTS, STORAGE_FLOOR_ROOTS };

/**
 * Runtime storage layout — one governed place per storage purpose.
 *
 * Every runtime write is classified by PURPOSE (how long it lives and who may
 * delete it) and by PARTITION (who owns it: the platform, or a tier/tenant).
 * See knowledge/product/architecture/runtime-storage-layout.md for the
 * placement table; this module is the resolver for the shared "floors".
 *
 * Floor layout: `active/shared/<floor>/<partition>/<domain>/...` where
 * partition is `system` (platform-wide, carries no tenant or personal data)
 * or `<tier>/<tenant|shared>` (data-bearing, enforced by tier-guard and the
 * security-policy tenant_scope protected prefixes).
 *
 * Purposes that are NOT floors keep their dedicated owners:
 * - workspace → `createScratchWorkspace` (workforce/workspace-ledger.ts)
 * - artifact owned by a mission/project/session → `writeScopedArtifact`
 * - state → `active/shared/runtime/<domain>/` (+ physicalScopedPath)
 * - log → `active/shared/logs/`
 */

/**
 * The data tier (`personal` / `confidential` / `public`). The single source is
 * the `KNOWLEDGE_TIERS` tuple in foundation/knowledge-tier.ts; this alias is
 * the import surface for libs/core modules (concept model v2 D5, S1). Do not
 * redeclare the literal union — tests/tier-member-role-type-boundary.test.ts.
 */
export type StorageDataTier = KnowledgeTier;

export const STORAGE_DATA_TIERS: readonly StorageDataTier[] = [
  'personal',
  'confidential',
  'public',
] as const;

/**
 * Floors resolved by this module (roots are projected into the foundation map):
 * - scratch: consumable intermediates; 24h TTL, re-creatable by contract.
 * - staging: inbound files waiting for perception / ingest; short TTL.
 * - cache: derived, re-generable sidecars, build trees and models.
 * - artifact: deliverables owned by the platform or a tenant (no narrower scope).
 */
export type StorageFloor = keyof typeof STORAGE_FLOOR_ROOTS;

export const STORAGE_FLOORS = Object.keys(STORAGE_FLOOR_ROOTS) as StorageFloor[];

/** Partition segment for platform-wide data that belongs to no tenant. */
export const SYSTEM_PARTITION_SEGMENT = 'system';

/** Partition tenant segment for tier data with no tenant binding. */
export const UNTENANTED_PARTITION_SEGMENT = 'shared';

export type StoragePartition =
  { kind: 'system' } | { kind: 'tier'; tier: StorageDataTier; tenant?: string };

export const SYSTEM_PARTITION: StoragePartition = { kind: 'system' };

/** Live restore and scope offboarding must never mutate the checkout concurrently. */
export const LIVE_STORAGE_MAINTENANCE_LOCK = 'live-storage-maintenance';

const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function assertSegment(value: string, label: string): string {
  if (!SEGMENT_PATTERN.test(value) || /^\.+$/u.test(value)) {
    throw new Error(`[STORAGE_LAYOUT_SEGMENT_INVALID] ${label} '${value}'`);
  }
  return value;
}

/** Repo-relative partition segments: `['system']` or `[tier, tenant|shared]`. */
export function storagePartitionSegments(partition: StoragePartition): string[] {
  if (partition.kind === 'system') return [SYSTEM_PARTITION_SEGMENT];
  if (!STORAGE_DATA_TIERS.includes(partition.tier)) {
    throw new Error(`[STORAGE_LAYOUT_TIER_INVALID] '${String(partition.tier)}'`);
  }
  const tenant = partition.tenant?.trim().toLowerCase();
  if (!tenant) return [partition.tier, UNTENANTED_PARTITION_SEGMENT];
  if (!isValidTenantSlug(tenant)) {
    throw new Error(`[STORAGE_LAYOUT_TENANT_INVALID] '${partition.tenant}'`);
  }
  return [partition.tier, tenant];
}

/**
 * Repo-relative path on a floor: `<root>/<partition>/<domain>/<...parts>`.
 * `domain` names the owning subsystem (e.g. `voice`, `media-generation`) so
 * retention and offboarding can reason about one subtree at a time.
 */
export function storageFloorRelativePath(
  floor: StorageFloor,
  partition: StoragePartition,
  domain: string,
  ...parts: string[]
): string {
  const root = STORAGE_FLOOR_ROOTS[floor];
  if (!root) throw new Error(`[STORAGE_LAYOUT_FLOOR_INVALID] '${String(floor)}'`);
  const rest = parts
    .flatMap((part) => String(part).split(/[\\/]+/u))
    .filter((part) => part.length > 0)
    .map((part) => assertSegment(part, 'path segment'));
  return path.posix.join(
    root,
    ...storagePartitionSegments(partition),
    assertSegment(domain, 'domain'),
    ...rest
  );
}

/** Durable source work lists follow the tenant's confidential artifact floor. */
export function ingestSyncBatchRelativeRoot(tenant: string): string {
  return storageFloorRelativePath(
    'artifact',
    { kind: 'tier', tier: 'confidential', tenant },
    'ingest-sync'
  );
}

/** Absolute path on a floor. Callers still write through secure-io. */
export function resolveStorageFloor(
  floor: StorageFloor,
  partition: StoragePartition,
  domain: string,
  ...parts: string[]
): string {
  return path.join(
    rootDir(),
    ...storageFloorRelativePath(floor, partition, domain, ...parts).split('/')
  );
}

export interface StorageFloorClassification {
  floor: StorageFloor;
  /** `legacy` = directly under the floor root without a partition segment. */
  partition: StoragePartition | { kind: 'legacy' };
}

function toPosixRelative(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, '/');
  if (!path.isAbsolute(filePath)) return normalized.replace(/^\.\//u, '');
  const root = rootDir().replace(/\\/gu, '/').replace(/\/$/u, '');
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
}

/**
 * Classify a path against the floors. Returns null when the path is not on a
 * floor. A tier partition with a non-slug tenant segment (other than
 * `shared`) is still classified so tier-guard can fail closed on it.
 */
export function classifyStorageFloorPath(filePath: string): StorageFloorClassification | null {
  const relative = toPosixRelative(filePath);
  for (const floor of STORAGE_FLOORS) {
    const root = STORAGE_FLOOR_ROOTS[floor];
    if (relative !== root && !relative.startsWith(`${root}/`)) continue;
    const [first, second] = relative.slice(root.length + 1).split('/');
    if (first === SYSTEM_PARTITION_SEGMENT) return { floor, partition: SYSTEM_PARTITION };
    if (STORAGE_DATA_TIERS.includes(first as StorageDataTier)) {
      const tenant =
        second && second !== UNTENANTED_PARTITION_SEGMENT && !isReservedScopeName(second)
          ? second
          : undefined;
      return { floor, partition: { kind: 'tier', tier: first as StorageDataTier, tenant } };
    }
    return { floor, partition: { kind: 'legacy' } };
  }
  return null;
}

/** Data tier carried by a floor path, or undefined for system/legacy/non-floor paths. */
export function storageFloorTier(filePath: string): StorageDataTier | undefined {
  const classification = classifyStorageFloorPath(filePath);
  return classification?.partition.kind === 'tier' ? classification.partition.tier : undefined;
}

const FLOOR_TIER_SEGMENT = new RegExp(
  `(?:^|/)(?:${Object.values(STORAGE_FLOOR_ROOTS)
    .map((root) => root.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&'))
    .join('|')})/(personal|confidential|public)/`,
  'u'
);

/**
 * Tier of a floor partition found anywhere in a path, independent of the
 * project root (mirrors how tier-guard's detectTier matches `/knowledge/<tier>/`
 * by substring, so a path resolved against a different cwd still classifies).
 */
export function storageFloorTierInPath(filePath: string): StorageDataTier | undefined {
  // A checkout can itself reside on a floor. Only its contents describe the
  // current repository's data tier. Paths outside it still use the embedded floor.
  return toPosixRelative(filePath).match(FLOOR_TIER_SEGMENT)?.[1] as StorageDataTier | undefined;
}

/**
 * Repo-relative prefixes of the tenant-bearing floor partitions
 * (`<root>/<tier>/` for personal and confidential). Mirrored in
 * security-policy.json `tenant_scope.protected_prefixes`; a governance test
 * keeps the two in sync.
 */
export function protectedStorageFloorPrefixes(): string[] {
  return STORAGE_FLOORS.flatMap((floor) =>
    (['personal', 'confidential'] as const).map((tier) => `${STORAGE_FLOOR_ROOTS[floor]}/${tier}/`)
  );
}

/**
 * Tier/tenant-partitioned runtime ledgers (state purpose, runtime-storage-layout):
 * `<root>/<tier>/<tenant|shared>/<file>.jsonl`, written by `libs/core/analysis/metrics.ts`.
 * Their personal/confidential subtrees are tenant_scope protected prefixes in
 * security-policy.json; tier-guard gives reads of them the tenant check plus the
 * persona read rules of `knowledge/<tier>/`, and tenant offboarding purges them.
 *
 * Hash-chained tenant partitions of the hybrid ledger (`libs/core/governance/ledger.ts`):
 * `<personal|confidential>/<tenant>/ledger.jsonl`, written and verified as `tenant_ledger_store`.
 * Tenant records and tenant mission metadata never reach the system ledger.
 *
 * Per-tenant approval store partitions (`libs/core/governance/approval-store-location.ts`):
 * `<personal|confidential>/<tenant>/<channel>/` request records, passkey challenges and the
 * channel's `approvals.jsonl` event log, read and written as `tenant_approval_store`.
 * Untenanted records (and pre-activation tenant requests) stay in the system tree.
 *
 * Audit chain mirrors (`governance/audit-chain.ts`) use
 * `confidential/<tenant>/audit-<date>.jsonl`, appended as `audit_mirror_writer`.
 */

/**
 * Partitioned ledger roots whose tenant partitions belong to one dedicated,
 * tenant-bound store role (`<root>/<tier>/<tenant>/…`, every tier including
 * `public`, which the stores never use but must not leave open). These
 * partitions are authority evidence (hash-chained audit entries, approval
 * decisions) or tenant prose (delegation instructions and results), so
 * tier-guard does not let broad runtime defaults or other roles'
 * grants write them: only SUDO, a persona grant, or the store role's own grant
 * (bound to that tenant) may. The metrics ledgers are deliberately absent.
 */
export const TENANT_STORE_LEDGER_ROOTS = {
  tenant_ledger: {
    root: PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_ledger,
    storeRole: 'tenant_ledger_store',
  },
  tenant_approvals: {
    root: PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_approvals,
    storeRole: 'tenant_approval_store',
  },
  tenant_audit_mirror: {
    root: PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_audit_mirror,
    storeRole: 'audit_mirror_writer',
  },
  delegations: {
    root: PARTITIONED_RUNTIME_LEDGER_ROOTS.delegations,
    storeRole: 'delegation_record_store',
  },
} as const;

export interface TenantStoreLedgerPartition {
  root: string;
  storeRole: string;
  tier: StorageDataTier;
  /** Empty for the bare tier directory itself (`<root>/<tier>`). */
  tenant: string;
}

/**
 * The tenant partition of a dedicated-store ledger root a repo-relative (or
 * absolute, under this root) path lies in — the tenant directory itself or
 * anything below it, in any storage tier — or undefined. The bare tier
 * directory (`<root>/<tier>`) is reported with an empty `tenant`.
 */
export function tenantStoreLedgerPartitionOf(
  filePath: string
): TenantStoreLedgerPartition | undefined {
  const relative = toPosixRelative(filePath);
  for (const { root, storeRole } of Object.values(TENANT_STORE_LEDGER_ROOTS)) {
    if (!relative.startsWith(root + '/')) continue;
    const [tier, tenant = ''] = relative.slice(root.length + 1).split('/');
    if (STORAGE_DATA_TIERS.includes(tier as StorageDataTier)) {
      return { root, storeRole, tier: tier as StorageDataTier, tenant };
    }
  }
  return undefined;
}

/** Registry key of a tenant-partitioned runtime root (ledger or state registry). */
export type TenantRuntimePartitionKey =
  keyof typeof PARTITIONED_RUNTIME_LEDGER_ROOTS | keyof typeof PARTITIONED_RUNTIME_STATE_ROOTS;

export interface TenantRuntimePartitionRoot {
  key: TenantRuntimePartitionKey;
  /** Repo-relative root; tenant partitions live at `<root>/<tier>/<tenant>/`. */
  root: string;
  family: 'ledger' | 'state';
  /** Append-only files: an older copy over a longer live file is a silent rollback. */
  appendOnly: boolean;
  /** Hash-chained (verifiable with the audit chain key). */
  hashChained: boolean;
  /** Dedicated tenant-bound store role that alone may write the partition. */
  storeRole?: string;
  /**
   * Tiers under which this root's partitions are TENANT-keyed (default: all
   * storage tiers). The derivation ledger's `personal/` segment is
   * member-keyed, so only `confidential/` names a tenant there.
   */
  tenantTiers?: readonly StorageDataTier[];
}

function storeRoleOfRoot(root: string): string | undefined {
  return Object.values(TENANT_STORE_LEDGER_ROOTS).find((entry) => entry.root === root)?.storeRole;
}

/**
 * Roots whose non-confidential partitions are member- (or otherwise non-tenant-)
 * keyed. The derivation ledger's `personal/{ref}` partitions name MEMBERS, so
 * enumerating `personal/{slug}` as a tenant partition would make a tenant
 * offboarding sweep a member's lineage ledger.
 */
const ROOT_TENANT_TIERS: Readonly<Record<string, readonly StorageDataTier[]>> = {
  [PARTITIONED_RUNTIME_LEDGER_ROOTS.asset_derivations]: ['confidential'],
};

/**
 * Every tenant-partitioned runtime root, derived from the two registries —
 * the ONE enumeration backup, restore and tenant offboarding walk, so a root
 * registered later is covered by all three without another hand loop.
 */
export const TENANT_RUNTIME_PARTITION_ROOTS: readonly TenantRuntimePartitionRoot[] = [
  ...(
    Object.entries(PARTITIONED_RUNTIME_LEDGER_ROOTS) as [
      keyof typeof PARTITIONED_RUNTIME_LEDGER_ROOTS,
      string,
    ][]
  ).map(([key, root]) => ({
    key,
    root,
    family: 'ledger' as const,
    appendOnly: true,
    hashChained: key === 'tenant_ledger',
    ...(storeRoleOfRoot(root) ? { storeRole: storeRoleOfRoot(root) } : {}),
    ...(ROOT_TENANT_TIERS[root] ? { tenantTiers: ROOT_TENANT_TIERS[root] } : {}),
  })),
  ...(
    Object.entries(PARTITIONED_RUNTIME_STATE_ROOTS) as [
      keyof typeof PARTITIONED_RUNTIME_STATE_ROOTS,
      string,
    ][]
  ).map(([key, root]) => ({
    key,
    root,
    family: 'state' as const,
    appendOnly: false,
    hashChained: false,
    ...(storeRoleOfRoot(root) ? { storeRole: storeRoleOfRoot(root) } : {}),
    ...(ROOT_TENANT_TIERS[root] ? { tenantTiers: ROOT_TENANT_TIERS[root] } : {}),
  })),
];

export interface TenantRuntimePartitionPath extends TenantRuntimePartitionRoot {
  tier: StorageDataTier;
  tenant: string;
  /** Repo-relative `<root>/<tier>/<tenant>`. */
  path: string;
}

function assertPartitionTenant(tenant: string): string {
  const slug = tenant.trim().toLowerCase();
  if (
    slug !== tenant ||
    !isValidTenantSlug(slug) ||
    isReservedScopeName(slug) ||
    slug === SYSTEM_PARTITION_SEGMENT
  ) {
    throw new Error(`[STORAGE_LAYOUT_TENANT_INVALID] '${tenant}'`);
  }
  return slug;
}

/**
 * The tenant's partitions of every registered runtime root
 * (`<root>/<tier>/<tenant>` for each storage tier). `exists` (repo-relative
 * path → boolean) filters to partitions present on disk; this module does no
 * I/O itself. Throws `[STORAGE_LAYOUT_TENANT_INVALID]` for a non-slug or a
 * reserved name (`shared`, `system`, tier names are never tenants).
 */
export function tenantRuntimePartitionPaths(
  tenant: string,
  exists: (repoRelativePath: string) => boolean = () => true
): TenantRuntimePartitionPath[] {
  const slug = assertPartitionTenant(tenant);
  return TENANT_RUNTIME_PARTITION_ROOTS.flatMap((entry) =>
    (entry.tenantTiers ?? STORAGE_DATA_TIERS).map((tier) => ({
      ...entry,
      tier,
      tenant: slug,
      path: `${entry.root}/${tier}/${slug}`,
    }))
  ).filter((partition) => exists(partition.path));
}

/**
 * The tenant runtime partition a repo-relative (or absolute, under this root)
 * path lies in — the `<root>/<tier>/<tenant>` directory itself or anything
 * below it — or undefined. `system/`, `<tier>/shared` and other reserved or
 * non-slug segments are never reported as a tenant.
 */
export function tenantRuntimePartitionOf(
  filePath: string
):
  | { key: TenantRuntimePartitionKey; root: string; tier: StorageDataTier; tenant: string }
  | undefined {
  const relative = toPosixRelative(filePath);
  for (const entry of TENANT_RUNTIME_PARTITION_ROOTS) {
    const { key, root } = entry;
    if (!relative.startsWith(root + '/')) continue;
    const [tier, tenant = ''] = relative.slice(root.length + 1).split('/');
    if (!(entry.tenantTiers ?? STORAGE_DATA_TIERS).includes(tier as StorageDataTier))
      return undefined;
    if (
      !tenant ||
      !isValidTenantSlug(tenant) ||
      isReservedScopeName(tenant) ||
      tenant === SYSTEM_PARTITION_SEGMENT
    ) {
      return undefined;
    }
    return { key, root, tier: tier as StorageDataTier, tenant };
  }
  return undefined;
}

/** Knowledge permission path corresponding to a registered runtime state path. */
export function partitionedRuntimeStateKnowledgePath(filePath: string): string | undefined {
  const relative = toPosixRelative(filePath);
  for (const root of Object.values(PARTITIONED_RUNTIME_STATE_ROOTS)) {
    if (!relative.startsWith(root + '/')) continue;
    const partition = relative.slice(root.length + 1);
    if (STORAGE_DATA_TIERS.includes(partition.split('/')[0] as StorageDataTier)) {
      return 'knowledge/' + partition;
    }
  }
  return undefined;
}

/** Tier detection stays root-independent, matching storageFloorTierInPath. */
export function partitionedRuntimeStateTierInPath(filePath: string): StorageDataTier | undefined {
  const normalized = toPosixRelative(filePath);
  for (const root of Object.values(PARTITIONED_RUNTIME_STATE_ROOTS)) {
    const escaped = root.replace(/[.*+?^$()|[\]\\]/gu, '\\$&');
    const match = normalized.match(
      new RegExp('(?:^|/)' + escaped + '/(personal|confidential|public)(?:/|$)', 'u')
    );
    if (match) return match[1] as StorageDataTier;
  }
  return undefined;
}

/**
 * Tier-partitioned runtime roots that are neither state roots nor floors: the
 * authority-evidence ledger roots and the surface management partitions
 * (`<root>/<personal|confidential|public>/<tenant>/`). detectTier reads their
 * tier from the path so a confidential ledger partition is never reported as
 * public (egress and publication checks key on it). The metrics ledgers
 * (resource usage, execution metrics) keep their legacy public classification:
 * they hold counts, and their consumers rely on it.
 */
export const TIER_PARTITIONED_RUNTIME_ROOTS: readonly string[] = [
  PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_ledger,
  PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_approvals,
  PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_audit_mirror,
  PARTITIONED_RUNTIME_LEDGER_ROOTS.asset_derivations,
  SURFACE_MANAGEMENT_ROOT_PATH,
];

/** The tier segment of a path under a ledger or other tier-partitioned runtime root. */
export function partitionedRuntimeTierInPath(filePath: string): StorageDataTier | undefined {
  const normalized = filePath.replace(/\\/gu, '/');
  for (const root of TIER_PARTITIONED_RUNTIME_ROOTS) {
    const escaped = root.replace(/[.*+?^$()|[\]\\]/gu, '\\$&');
    const match = normalized.match(
      new RegExp('(?:^|/)' + escaped + '/(personal|confidential|public)(?:/|$)', 'u')
    );
    if (match) return match[1] as StorageDataTier;
  }
  return undefined;
}

/** Protected state partitions mirrored in security-policy.json, never shared exemptions. */
export function protectedRuntimeStatePrefixes(): string[] {
  return [
    ...Object.values(PARTITIONED_RUNTIME_STATE_ROOTS).flatMap((root) =>
      (['personal', 'confidential'] as const).map((tier) => root + '/' + tier + '/')
    ),
    // An explicit rating can carry a comment. Public-tier ratings still belong to their tenant.
    PARTITIONED_RUNTIME_STATE_ROOTS.model_performance + '/public/',
  ];
}

/**
 * Inter-process lock id of a metrics ledger file (foundation/lock-utils
 * withLockSync). Every append to a system ledger file and tenant offboarding's
 * read-filter-rewrite of it take the same lock, so a rewrite never loses an
 * append made while it ran.
 */
export function metricsLedgerLockId(filePath: string): string {
  const digest = createHash('sha256').update(path.resolve(filePath), 'utf8').digest('hex');
  return `metrics-ledger-${digest}`;
}

/** `<root>/<tier>/` prefixes of one partitioned runtime ledger (mirrored in security-policy.json). */
export function partitionedLedgerProtectedPrefixes(root: string): string[] {
  return (['personal', 'confidential'] as const).map((tier) => `${root}/${tier}/`);
}

function nonEmptyText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Tenant of a metrics-ledger row — the ONE resolver used for placement,
 * legacy-row gating, tenant offboarding and the budget governor: the
 * canonical `scope.tenant_slug` (legacy `scope.tenant_id`), then the
 * pre-canonical top-level `tenant_slug` / `tenant` / `tenant_id` fields.
 * Lower-cased; '' when the row names no tenant.
 */
export function metricsRowTenant(row: unknown): string {
  if (!row || typeof row !== 'object') return '';
  const record = row as Record<string, unknown>;
  const scope =
    record.scope && typeof record.scope === 'object'
      ? (record.scope as Record<string, unknown>)
      : {};
  return (
    nonEmptyText(scope.tenant_slug) ||
    nonEmptyText(scope.tenant_id) ||
    nonEmptyText(record.tenant_slug) ||
    nonEmptyText(record.tenant) ||
    nonEmptyText(record.tenant_id)
  ).toLowerCase();
}
