import { createEntryLedger } from '../entry-ledger.js';
import { isRecord } from '../foundation/text.js';
/**
 * DA-05 Hybrid Sovereign Ledger — per-tenant information-asset ledger.
 *
 * Implements the "情報資産台帳" half of 案7 (Hybrid Sovereign Ledger,
 * knowledge/product/architecture/analysis-multi-tenant-governance-20260304.md):
 * every knowledge-card that enters knowledge/confidential/{tenant}/ through
 * the explicit ingest ceremony gets an append-only JSONL ledger record with
 * who / when / why / visible-to provenance, so lineage (source → transform
 * chain → approval) is reconstructible for any card. The auto-classifying
 * funnel (案6 Sovereign Funnel) stays rejected — nothing in this module
 * ingests anything by itself; it only records and queries.
 *
 * Ledger location: knowledge/confidential/{tenant}/_ledger/assets.jsonl
 * (derived via resolveTenant; `common` is the profile-less shared tenant at
 * knowledge/confidential/common). Append-only: a re-ingest (supersede) is a
 * NEW record with version+1 and a `supersedes` ref — history lines are never
 * rewritten. The stored `status` of an old line stays 'active'; the RESOLVED
 * status (everything but the highest version is superseded) is computed at
 * read time by assetLineage/listAssets, mirroring the KM-03 supersede-record
 * pattern of memory-promotion-queue.ts.
 */

import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as pathResolver from '../path-resolver.js';
import { defineCatalog, type GovernedCatalog } from '../foundation/governed-catalog.js';
import { resolveTenant, type TenantRegistryPathOptions } from '../organization/tenant-registry.js';
import { isValidTenantSlug } from '../entity-scope.js';
import type { ContextSecurityScope } from '../governance/context-security-scope.js';
import { assertSafeRepositoryPath, safeLstat, safeReadFile } from '../secure-io.js';

const SHA256_RE = /^[a-f0-9]{64}$/;

/** Shared (cross-tenant) confidential namespace — has no tenant profile. */
export const COMMON_TENANT_SLUG = 'common';

/** Ledger directory name under the tenant knowledge root. */
export const INGEST_LEDGER_DIRNAME = '_ledger';

export type IngestAssetStatus = 'active' | 'superseded';

/** One append-only ledger line (DA-05 record shape). */
export interface IngestAssetRecord {
  /** Stable id: 'ing-' + sha256(source_system + '::' + source_id)[0..16]. */
  asset_id: string;
  source_system: string;
  source_id: string;
  source_url?: string;
  source_version?: string;
  content_sha256: string;
  /** Digest of the exact scrubbed card landed by the commit ceremony. */
  card_sha256?: string;
  retrieved_at: string;
  ingested_at: string;
  /** Who performed the ingest ceremony (KYBERION_BASE_ROLE / MISSION_ROLE). */
  ingested_by: string;
  approval_id?: string;
  /** DA-06: KM-03 steward approval that authorized a common/public landing. */
  steward_approval_id?: string;
  /** Tenant slugs allowed to see this asset. Default: [tenant slug]. */
  visible_to: string[];
  /** e.g. ['parse_document:docx', 'pii_scrub', 'normalize_card']. */
  transform_chain: string[];
  /** Repo-relative landing path of the knowledge card. */
  target_path: string;
  /** 1-based, increments per re-ingest of the same source. */
  version: number;
  /** Previous version ref ('{asset_id}@v{n}') or dedup-registry hash ref ('sha256:{hash}'). */
  supersedes?: string;
  status: IngestAssetStatus;
}

const INGEST_ASSET_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/ingest-asset-record.schema.json'
);

function ingestAssetCatalog(filePath: string): GovernedCatalog<IngestAssetRecord> {
  return defineCatalog<IngestAssetRecord>({
    id: 'ingest-asset-record',
    path: filePath,
    schema: INGEST_ASSET_SCHEMA_PATH,
  });
}

/**
 * Path seam mirroring TenantRegistryPathOptions (hermetic tests pass a fixture rootDir/env).
 *
 * `knowledgeRoot` carries a tenant knowledge root the caller already resolved
 * through the tenant registry. A narrowly-scoped writer (ingest:commit runs
 * under the `ingest_knowledge_store` declared grant, which cannot read the
 * personal-tier tenant profiles) passes it so ledger access never re-reads
 * the registry.
 */
export type IngestLedgerPathOptions = TenantRegistryPathOptions & { knowledgeRoot?: string };

function assertTenantSlug(slug: string): void {
  if (!isValidTenantSlug(slug) && slug !== COMMON_TENANT_SLUG) {
    throw new Error(`[ingest-asset-ledger] invalid tenant slug '${slug}'`);
  }
}

/** Deterministic asset id: re-ingesting the same source maps to the same asset. */
export function deriveAssetId(sourceSystem: string, sourceId: string): string {
  const system = String(sourceSystem || '').trim();
  const id = String(sourceId || '').trim();
  if (!system || !id) {
    throw new Error('[ingest-asset-ledger] source_system and source_id are required');
  }
  return `ing-${createHash('sha256').update(`${system}::${id}`).digest('hex').slice(0, 16)}`;
}

/** Provenance ref for KKP provenance[] entries (DA-05 KKP connection). */
export function assetProvenanceRef(
  record: Pick<IngestAssetRecord, 'asset_id' | 'version'>
): string {
  return `asset:${record.asset_id}@v${record.version}`;
}

/**
 * Repo-relative knowledge root for a tenant. `common` is the profile-less
 * shared confidential namespace; every other slug must be registered
 * (resolveTenant throws otherwise — fail-closed, DA-01).
 */
export function tenantIngestKnowledgeRoot(
  tenantSlug: string,
  options: IngestLedgerPathOptions = {}
): string {
  assertTenantSlug(tenantSlug);
  const knowledgeRoot =
    tenantSlug === COMMON_TENANT_SLUG
      ? `knowledge/confidential/${COMMON_TENANT_SLUG}`
      : options.knowledgeRoot || resolveTenant(tenantSlug, options).knowledge_root;
  const repositoryRoot = options.rootDir ?? pathResolver.rootDir();
  assertSafeRepositoryPath(path.resolve(repositoryRoot, knowledgeRoot), {
    allowMissingLeaf: true,
  });
  return knowledgeRoot;
}

/** Absolute path of the tenant's assets.jsonl ledger. */
export function assetLedgerPath(tenantSlug: string, options: IngestLedgerPathOptions = {}): string {
  // The repository root itself is not a "repository-local resource" (its
  // relative path is empty), so only a fixture rootDir is validated here.
  const rootDir = options.rootDir
    ? assertSafeRepositoryPath(options.rootDir, { allowMissingLeaf: true })
    : pathResolver.rootDir();
  const knowledgeRoot = tenantIngestKnowledgeRoot(tenantSlug, options);
  return assertSafeRepositoryPath(
    path.join(rootDir, knowledgeRoot, INGEST_LEDGER_DIRNAME, 'assets.jsonl'),
    { allowMissingLeaf: true }
  );
}

function assertAssetRecord(record: IngestAssetRecord): void {
  const problems: string[] = [];
  if (!record || typeof record !== 'object') {
    throw new Error('[ingest-asset-ledger] record must be an object');
  }
  if (typeof record.asset_id !== 'string' || !record.asset_id.startsWith('ing-')) {
    problems.push('asset_id must be an ing-* id');
  }
  if (!String(record.source_system || '').trim()) problems.push('source_system is required');
  if (!String(record.source_id || '').trim()) problems.push('source_id is required');
  if (!SHA256_RE.test(String(record.content_sha256 || ''))) {
    problems.push('content_sha256 must be a sha256 hex digest');
  }
  if (record.card_sha256 !== undefined && !SHA256_RE.test(record.card_sha256)) {
    problems.push('card_sha256 must be a sha256 hex digest');
  }
  if (!String(record.retrieved_at || '').trim()) problems.push('retrieved_at is required');
  if (!String(record.ingested_at || '').trim()) problems.push('ingested_at is required');
  if (!String(record.ingested_by || '').trim()) problems.push('ingested_by is required');
  if (!Array.isArray(record.visible_to) || record.visible_to.length === 0) {
    problems.push('visible_to must be a non-empty array');
  }
  if (!Array.isArray(record.transform_chain) || record.transform_chain.length === 0) {
    problems.push('transform_chain must be a non-empty array');
  }
  if (!String(record.target_path || '').trim()) problems.push('target_path is required');
  if (!Number.isInteger(record.version) || record.version < 1) {
    problems.push('version must be a positive integer');
  }
  if (record.status !== 'active' && record.status !== 'superseded') {
    problems.push("status must be 'active' or 'superseded'");
  }
  if (problems.length > 0) {
    throw new Error(
      `[ingest-asset-ledger] invalid asset record (nothing appended): ${problems.join('; ')}`
    );
  }
  const expectedAssetId = deriveAssetId(record.source_system, record.source_id);
  if (record.asset_id !== expectedAssetId) {
    throw new Error(
      `[ingest-asset-ledger] asset_id '${record.asset_id}' does not match ` +
        `deriveAssetId('${record.source_system}', '${record.source_id}') = '${expectedAssetId}'`
    );
  }
}

function requiredString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : typeof value === 'string' ? value : undefined;
}

/** Normalize persisted ledger data before it participates in lineage or dedup. */
export function normalizeIngestAssetRecord(
  value: unknown,
  options: IngestLedgerPathOptions = {}
): IngestAssetRecord | null {
  if (!isRecord(value)) return null;
  const assetId = requiredString(value.asset_id);
  const sourceSystem = requiredString(value.source_system);
  const sourceId = requiredString(value.source_id);
  const contentSha256 = requiredString(value.content_sha256);
  const cardSha256 = value.card_sha256;
  if (cardSha256 !== undefined && (typeof cardSha256 !== 'string' || !SHA256_RE.test(cardSha256)))
    return null;
  const retrievedAt = requiredString(value.retrieved_at);
  const ingestedAt = requiredString(value.ingested_at);
  const ingestedBy = requiredString(value.ingested_by);
  const targetPath = requiredString(value.target_path);
  const version =
    typeof value.version === 'number' && Number.isInteger(value.version) && value.version >= 1
      ? value.version
      : null;
  if (
    !assetId ||
    !sourceSystem ||
    !sourceId ||
    !contentSha256 ||
    !retrievedAt ||
    !ingestedAt ||
    !ingestedBy ||
    !targetPath ||
    !SHA256_RE.test(contentSha256) ||
    version === null ||
    (value.status !== 'active' && value.status !== 'superseded') ||
    !Array.isArray(value.visible_to) ||
    value.visible_to.length === 0 ||
    value.visible_to.some((entry) => typeof entry !== 'string' || !entry.trim()) ||
    !Array.isArray(value.transform_chain) ||
    value.transform_chain.length === 0 ||
    value.transform_chain.some((entry) => typeof entry !== 'string' || !entry.trim())
  ) {
    return null;
  }
  if (assetId !== deriveAssetId(sourceSystem, sourceId)) return null;
  if (path.isAbsolute(targetPath) || targetPath.split(/[\\/]/u).includes('..')) return null;
  for (const key of [
    'source_url',
    'source_version',
    'approval_id',
    'steward_approval_id',
    'supersedes',
  ]) {
    if (Object.hasOwn(value, key) && optionalString(value[key]) === undefined) return null;
  }
  try {
    assertSafeRepositoryPath(path.resolve(options.rootDir ?? pathResolver.rootDir(), targetPath), {
      allowMissingLeaf: true,
    });
  } catch {
    return null;
  }
  return {
    asset_id: assetId,
    source_system: sourceSystem,
    source_id: sourceId,
    ...(optionalString(value.source_url) === undefined
      ? {}
      : { source_url: optionalString(value.source_url) }),
    ...(optionalString(value.source_version) === undefined
      ? {}
      : { source_version: optionalString(value.source_version) }),
    content_sha256: contentSha256,
    ...(typeof cardSha256 === 'string' ? { card_sha256: cardSha256 } : {}),
    retrieved_at: retrievedAt,
    ingested_at: ingestedAt,
    ingested_by: ingestedBy,
    ...(optionalString(value.approval_id) === undefined
      ? {}
      : { approval_id: optionalString(value.approval_id) }),
    ...(optionalString(value.steward_approval_id) === undefined
      ? {}
      : { steward_approval_id: optionalString(value.steward_approval_id) }),
    visible_to: value.visible_to,
    transform_chain: value.transform_chain,
    target_path: targetPath,
    version,
    ...(optionalString(value.supersedes) === undefined
      ? {}
      : { supersedes: optionalString(value.supersedes) }),
    status: value.status,
  };
}

function assertTargetPath(record: IngestAssetRecord, options: IngestLedgerPathOptions): void {
  if (path.isAbsolute(record.target_path)) {
    throw new Error('[ingest-asset-ledger] target_path must be repository-relative');
  }
  assertSafeRepositoryPath(
    path.resolve(options.rootDir ?? pathResolver.rootDir(), record.target_path),
    { allowMissingLeaf: true }
  );
}

/**
 * Reads every ledger line in append order. Corrupt lines are skipped (the
 * ledger is append-only evidence — one bad line must not block ingestion),
 * mirroring the ingest dedup registry reader.
 */
export async function readAssetLedger(
  tenantSlug: string,
  options: IngestLedgerPathOptions = {}
): Promise<IngestAssetRecord[]> {
  const ledgerFile = assetLedgerPath(tenantSlug, options);
  const catalog = ingestAssetCatalog(ledgerFile);
  return await createEntryLedger<IngestAssetRecord>(ledgerFile).readAll((value, lineNumber) =>
    normalizeIngestAssetRecord(catalog.validate(value, `${ledgerFile}:${lineNumber}`), options)
  );
}

/**
 * Appends one validated record. Append-only by construction: there is no
 * update/delete API in this module — a supersede is a new record.
 */
export async function appendAssetRecord(
  tenantSlug: string,
  record: IngestAssetRecord,
  options: IngestLedgerPathOptions = {}
): Promise<IngestAssetRecord> {
  assertTenantSlug(tenantSlug);
  assertAssetRecord(record);
  assertTargetPath(record, options);
  const ledgerFile = assetLedgerPath(tenantSlug, options);
  await createEntryLedger<IngestAssetRecord>(ledgerFile).append(
    ingestAssetCatalog(ledgerFile).validate(record, ledgerFile)
  );
  return record;
}

function latestPerAsset(records: IngestAssetRecord[]): Map<string, IngestAssetRecord> {
  const latest = new Map<string, IngestAssetRecord>();
  for (const record of records) {
    const current = latest.get(record.asset_id);
    if (!current || record.version > current.version) latest.set(record.asset_id, record);
  }
  return latest;
}

/** Latest ledger record for a source (highest version), or null. */
export async function findAssetBySource(
  tenantSlug: string,
  sourceSystem: string,
  sourceId: string,
  options: IngestLedgerPathOptions = {}
): Promise<IngestAssetRecord | null> {
  const assetId = deriveAssetId(sourceSystem, sourceId);
  const records = (await readAssetLedger(tenantSlug, options)).filter(
    (record) => record.asset_id === assetId
  );
  if (records.length === 0) return null;
  return records.reduce((best, record) => (record.version > best.version ? record : best));
}

/** Latest ledger record whose content_sha256 matches, or null. */
export async function findAssetByContentHash(
  tenantSlug: string,
  contentSha256: string,
  options: IngestLedgerPathOptions = {}
): Promise<IngestAssetRecord | null> {
  const hash = String(contentSha256 || '').trim();
  if (!SHA256_RE.test(hash)) return null;
  const matches = (await readAssetLedger(tenantSlug, options)).filter(
    (record) => record.content_sha256 === hash
  );
  if (matches.length === 0) return null;
  return matches[matches.length - 1];
}

/**
 * Latest record per asset with the RESOLVED status view: an asset whose
 * stored latest line says 'active' stays active; older versions are never
 * returned here. Codepoint-sorted by asset_id (deterministic across
 * platforms — no localeCompare).
 */
export async function listAssets(
  tenantSlug: string,
  options: IngestLedgerPathOptions = {}
): Promise<IngestAssetRecord[]> {
  return [...latestPerAsset(await readAssetLedger(tenantSlug, options)).values()].sort(
    (left, right) => (left.asset_id < right.asset_id ? -1 : left.asset_id > right.asset_id ? 1 : 0)
  );
}

/**
 * Full version chain of one asset, sorted by version ascending, with the
 * RESOLVED status: every record except the highest version is reported as
 * 'superseded' (the stored line keeps whatever status it was appended with —
 * history is never rewritten). This is how "台帳から任意カードの lineage
 * (源泉→変換列→承認) が復元できる" is answered: each returned record carries
 * source_*, transform_chain, approval_id and supersedes.
 */
export async function assetLineage(
  tenantSlug: string,
  assetId: string,
  options: IngestLedgerPathOptions = {}
): Promise<IngestAssetRecord[]> {
  const chain = (await readAssetLedger(tenantSlug, options))
    .filter((record) => record.asset_id === assetId)
    .sort((left, right) => left.version - right.version);
  if (chain.length === 0) return [];
  const maxVersion = chain[chain.length - 1].version;
  return chain.map((record) =>
    record.version === maxVersion ? record : { ...record, status: 'superseded' as const }
  );
}

/**
 * Resolve the exact currently active landed card through the trusted ledger.
 * Scope comes from the caller's issued work envelope, never the asset input.
 */
export async function readIngestedCardRevision(
  scope: ContextSecurityScope,
  input: { assetId: string; version: number },
  options: IngestLedgerPathOptions = {}
): Promise<{ text: string; sourceRef: string; digest: string; ingestedAt: string }> {
  const tenant = scope.tenant_slug;
  const unavailable = () => new Error('[ONTOLOGY_EVIDENCE] Ingested card revision is unavailable');
  if (
    !tenant ||
    tenant === COMMON_TENANT_SLUG ||
    !scope.read_tiers.includes('confidential') ||
    !/^ing-[a-f0-9]{16}$/u.test(input.assetId) ||
    !Number.isSafeInteger(input.version) ||
    input.version < 1
  )
    throw unavailable();
  const chain = await assetLineage(tenant, input.assetId, options);
  const active = chain.at(-1);
  if (
    !active?.card_sha256 ||
    active.status !== 'active' ||
    active.version !== input.version ||
    !active.visible_to.includes(tenant) ||
    chain.filter(({ version }) => version === input.version).length !== 1
  )
    throw unavailable();

  const root = tenantIngestKnowledgeRoot(tenant, options).split(path.sep).join('/');
  const segments = active.target_path.split('/');
  if (
    root !== 'knowledge/confidential/' + tenant ||
    !active.target_path.startsWith(root + '/') ||
    active.target_path.includes('\\') ||
    segments.some((segment) => !segment || segment === '.' || segment === '..') ||
    !active.target_path.endsWith('.md')
  )
    throw unavailable();

  const ownerFields = new Map([
    ['organizations', scope.organization_id],
    ['projects', scope.project_id],
    ['missions', scope.mission_id],
    ['tasks', scope.task_id],
    ['sessions', scope.session_id],
  ]);
  const relativeSegments = segments.slice(root.split('/').length);
  for (let i = 0; i < relativeSegments.length - 1; i++) {
    const directory = relativeSegments[i].toLowerCase();
    if (!ownerFields.has(directory)) continue;
    if (directory !== relativeSegments[i]) throw unavailable();
    if (ownerFields.get(directory) !== relativeSegments[i + 1] || i + 2 >= relativeSegments.length)
      throw unavailable();
    i++;
  }

  const file = assertSafeRepositoryPath(
    path.resolve(options.rootDir ?? pathResolver.rootDir(), active.target_path)
  );
  const stat = safeLstat(file);
  if (!stat.isFile() || stat.size > 128_000) throw unavailable();
  const text = safeReadFile(file, { encoding: 'utf8' }).toString();
  if (createHash('sha256').update(text).digest('hex') !== active.card_sha256) throw unavailable();
  return {
    text,
    sourceRef: assetProvenanceRef(active),
    digest: active.card_sha256,
    ingestedAt: active.ingested_at,
  };
}

/** One current-source observation supplied by the caller for staleness comparison. */
export interface IngestSourceObservation {
  source_system: string;
  source_id: string;
  source_version?: string;
  content_sha256?: string;
}

export interface IngestStalenessEntry {
  asset_id: string;
  source_system: string;
  source_id: string;
  target_path: string;
  version: number;
  ledger_content_sha256: string;
  ledger_source_version?: string;
  current_content_sha256?: string;
  current_source_version?: string;
  reason: 'content_hash_mismatch' | 'source_version_mismatch';
}

export interface IngestStalenessReport {
  tenant_slug: string;
  /** Active (latest-version) assets, codepoint-sorted by asset_id. */
  assets: IngestAssetRecord[];
  /** Assets whose supplied current source differs from the ledger. Empty when no observations given. */
  stale: IngestStalenessEntry[];
}

/**
 * DA-05 陳腐化検出 — deterministic and side-effect free. Given the current
 * state of the sources (as observed by the caller), lists every active asset
 * whose ledger content_sha256 / source_version no longer matches. With no
 * observations it just dumps the active assets for external comparison.
 */
export async function stalenessReport(
  tenantSlug: string,
  currentSources: IngestSourceObservation[] = [],
  options: IngestLedgerPathOptions = {}
): Promise<IngestStalenessReport> {
  const assets = await listAssets(tenantSlug, options);
  const stale: IngestStalenessEntry[] = [];
  for (const asset of assets) {
    const observed = currentSources.find(
      (source) =>
        String(source.source_system || '') === asset.source_system &&
        String(source.source_id || '') === asset.source_id
    );
    if (!observed) continue;
    const observedHash = String(observed.content_sha256 || '').trim();
    const observedVersion = String(observed.source_version || '').trim();
    let reason: IngestStalenessEntry['reason'] | null = null;
    if (observedHash && observedHash !== asset.content_sha256) {
      reason = 'content_hash_mismatch';
    } else if (
      observedVersion &&
      asset.source_version !== undefined &&
      observedVersion !== asset.source_version
    ) {
      reason = 'source_version_mismatch';
    }
    if (!reason) continue;
    stale.push({
      asset_id: asset.asset_id,
      source_system: asset.source_system,
      source_id: asset.source_id,
      target_path: asset.target_path,
      version: asset.version,
      ledger_content_sha256: asset.content_sha256,
      ...(asset.source_version !== undefined
        ? { ledger_source_version: asset.source_version }
        : {}),
      ...(observedHash ? { current_content_sha256: observedHash } : {}),
      ...(observedVersion ? { current_source_version: observedVersion } : {}),
      reason,
    });
  }
  return { tenant_slug: tenantSlug, assets, stale };
}
