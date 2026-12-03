import * as path from 'node:path';
import * as pathResolver from '../path-resolver.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { parseSafeJsonInput } from '../foundation/safe-json.js';
import { isRecord, readTextFile } from '../foundation/text.js';
import { nowIso } from '../foundation/time.js';
import { isReservedScopeName, isValidTenantSlug } from '../entity-scope.js';
import { withEntityLifecycleLock } from './entity-lifecycle-lock.js';
import {
  safeExistsSync,
  safeMkdir,
  safeLstat,
  safeReaddir,
  safeWriteFile,
  assertSafeRepositoryPath,
} from '../secure-io.js';

const TENANT_GROUP_ID_RE = TENANT_SLUG_PATTERN;
const TENANT_GROUP_SCHEMA_PATH = pathResolver.rootResolve(
  'knowledge/product/schemas/tenant-group.schema.json'
);
// Resolved at module load against the real repo root on purpose: the schema is
// tracked source, not fixture data — hermetic tests that pass a fixture
// rootDir still validate against the canonical schema.
const TENANT_PROFILE_SCHEMA_PATH = pathResolver.rootResolve(
  'knowledge/product/schemas/tenant-profile.schema.json'
);

/** Declared ingest source system for a tenant (DA-01). */
export interface TenantIngestSource {
  source_system: string;
  enabled: boolean;
  note?: string;
}

export interface TenantProfile {
  tenant_slug: string;
  tenant_id?: string;
  display_name: string;
  status: 'active' | 'suspended' | 'archived';
  assigned_role: string;
  /**
   * Explicit personal-tenant owner (`user:<member>`), set only through the owner-approved
   * `pnpm tenant personal-owner` (organization/tenant-personal-owner.ts). Never bootstrapped.
   */
  personal_owner?: string;
  /** Approval evidence of `personal_owner`, verified at every use (credential-custody-approval.ts). */
  personal_owner_basis?: { approval_request_id: string; decided_at: string; audit_id: string };
  /** Tenant-level upper bound on providers allowed to receive its knowledge. */
  allowed_reasoning_backends?: string[];
  /**
   * How this tenant's account is contracted with each provider, for the
   * tier x egress gate.
   *
   * Training use is a property of the plan that was purchased, not of the
   * provider id: the same API can be trained on under a free tier and not
   * under a paid one, and two tenants can be on different plans. So the claim
   * lives next to the account it describes, is attributed to whoever made it,
   * and decays — a plan can be downgraded without anyone touching this repo.
   */
  provider_attestations?: Record<
    string,
    {
      training_use: 'none' | 'used' | 'unknown';
      plan?: string;
      basis?: string;
      attested_by?: string;
      attested_at: string;
      expires_at?: string;
    }
  >;
  isolation_policy?: {
    strict_isolation?: boolean;
    allow_cross_distillation?: boolean;
  };
  /** Repo-relative tenant knowledge root. Defaults to knowledge/confidential/{tenant_slug}. */
  knowledge_root?: string;
  /** Ingest source systems declared for this tenant (DA-01). */
  ingest_sources?: TenantIngestSource[];
  metadata?: Record<string, unknown>;
}

/**
 * Path-resolution seam (DA-01): all defaults preserve the historical behavior
 * (real repo root + process.env); hermetic tests pass a fixture rootDir/env.
 */
export interface TenantRegistryPathOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** A tenant profile resolved to concrete filesystem roots (DA-01 spine). */
export interface ResolvedTenant {
  profile: TenantProfile;
  /** Repo-relative knowledge root, e.g. 'knowledge/confidential/tenant-masked-a'. */
  knowledge_root: string;
  /** Absolute path of knowledge_root. */
  knowledge_root_path: string;
}

export interface TenantGroupProfile {
  tenant_group_id: string;
  display_name: string;
  status: 'active' | 'suspended' | 'archived';
  member_tenants: string[];
  shared_prefixes: string[];
  purpose?: string;
  metadata?: Record<string, unknown>;
}

function validateTenantProfile(
  profile: unknown,
  sourcePath = TENANT_PROFILE_SCHEMA_PATH
): TenantProfile {
  return defineCatalog<TenantProfile>({
    id: 'tenant-profile',
    path: sourcePath,
    schema: TENANT_PROFILE_SCHEMA_PATH,
  }).validate(profile, sourcePath);
}

function validateTenantGroupProfile(
  profile: TenantGroupProfile,
  sourcePath = TENANT_GROUP_SCHEMA_PATH
): TenantGroupProfile {
  return defineCatalog<TenantGroupProfile>({
    id: 'tenant-group-profile',
    path: sourcePath,
    schema: TENANT_GROUP_SCHEMA_PATH,
  }).validate(profile, sourcePath);
}

/** Status gate shared by every tenant-bound writer. */
export function assertTenantOperational(profile: TenantProfile, operation = 'operation'): void {
  if (profile.status !== 'active') {
    throw new Error(
      `[tenant-registry] tenant '${profile.tenant_slug}' is ${profile.status}; ${operation} requires an active tenant`
    );
  }
}

function assertTenantSlug(slug: string): void {
  if (isValidTenantSlug(slug)) return;
  if (isReservedScopeName(slug)) {
    throw new Error(
      `[tenant-registry] invalid tenant slug '${slug}': '${slug}' is a reserved tier/partition name, not a tenant. ` +
        `Run 'KYBERION_BASE_ROLE=sovereign pnpm tenant list' to see registered tenant slugs and pass one via --tenant-slug.`
    );
  }
  throw new Error(
    `[tenant-registry] invalid tenant slug '${slug}': must match ^[a-z][a-z0-9-]{1,30}$ and must not be a reserved name (public, confidential, personal, shared).`
  );
}

function assertTenantGroupId(groupId: string): void {
  if (!TENANT_GROUP_ID_RE.test(groupId)) {
    throw new Error(`[tenant-registry] invalid tenant group id '${groupId}'`);
  }
}

function assertTenantGroupProfile(profile: TenantGroupProfile): void {
  const groupId = profile.tenant_group_id;
  try {
    validateTenantGroupProfile(profile, tenantGroupPath(groupId));
  } catch (error) {
    throw new Error(`[tenant-registry] invalid tenant group profile '${groupId}': ${error}`);
  }
}

export function tenantProfileDir(options: TenantRegistryPathOptions = {}): string {
  const rootDir = options.rootDir ?? pathResolver.rootDir();
  // The registry is durable authority, not a stance overlay. A customer stance
  // may contain a tenant facet for presentation, but changing
  // KYBERION_STANCE must never change which tenant profile is authoritative.
  return path.join(rootDir, 'knowledge', 'personal', 'tenants');
}

export function tenantProfilePath(slug: string, options: TenantRegistryPathOptions = {}): string {
  assertTenantSlug(slug);
  return path.join(tenantProfileDir(options), `${slug}.json`);
}

/** Codepoint-sorted slugs of every tenant profile file in the profile directory. */
export function listTenantProfileSlugs(options: TenantRegistryPathOptions = {}): string[] {
  const dir = tenantProfileDir(options);
  let safeDir: string;
  try {
    safeDir = assertSafeRepositoryPath(dir, {
      allowMissingLeaf: true,
      rootDir: options.rootDir,
    });
  } catch {
    return [];
  }
  if (!safeExistsSync(safeDir)) return [];
  return safeReaddir(safeDir)
    .filter((entry) => entry.endsWith('.json'))
    .filter((entry) => {
      try {
        return safeLstat(path.join(safeDir, entry)).isFile();
      } catch {
        return false;
      }
    })
    .map((entry) => entry.slice(0, -'.json'.length))
    .filter(isValidTenantSlug)
    .sort();
}

function assertTenantProfile(profile: unknown): asserts profile is TenantProfile {
  const slug =
    isRecord(profile) && typeof profile.tenant_slug === 'string' ? profile.tenant_slug : 'unknown';
  try {
    validateTenantProfile(profile, `tenant profile '${slug}'`);
  } catch (error) {
    throw new Error(`[tenant-registry] invalid tenant profile '${slug}': ${error}`);
  }
}

// Company assets of a tenant live in its home (S2); see tenant-home.ts.
export {
  TENANT_ASSET_ENTRIES,
  TENANT_CHANNEL_BINDINGS_FILE,
  TENANT_COMPANY_FILE,
  TENANT_DEALS_DIR,
  TENANT_HOME_ROOT,
  activeTenantSlug,
  isTenantAssetEntry,
  tenantHomeDir,
  tenantHomePath,
} from './tenant-home.js';
import { TENANT_SLUG_PATTERN } from '../foundation/scope.js';

/** Default repo-relative knowledge root for a tenant (DA-01). */
export function defaultTenantKnowledgeRoot(slug: string): string {
  assertTenantSlug(slug);
  return `knowledge/confidential/${slug}`;
}

/**
 * Resolve a profile-declared knowledge root without allowing cross-tenant
 * placement, traversal, or a symlinked component to change its identity.
 * The final leaf may be absent because resolveTenant is also used before
 * tenant knowledge is first created.
 */
function resolveTenantKnowledgeRootPath(
  rootDir: string,
  tenantSlug: string,
  knowledgeRoot: string
): string {
  let normalized = knowledgeRoot.replace(/\\/g, '/');
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  const expectedPrefix = `knowledge/confidential/${tenantSlug}`;
  if (normalized !== expectedPrefix && !normalized.startsWith(`${expectedPrefix}/`)) {
    throw new Error(
      `[tenant-registry] tenant '${tenantSlug}' knowledge_root must remain under '${expectedPrefix}'`
    );
  }

  const base = path.resolve(rootDir);
  const absolute = path.resolve(base, normalized);
  const relative = path.relative(base, absolute).replaceAll('\\', '/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error(
      `[tenant-registry] tenant '${tenantSlug}' knowledge_root escapes registry root`
    );
  }

  try {
    return assertSafeRepositoryPath(absolute, { allowMissingLeaf: true, rootDir: base });
  } catch (error) {
    if (String((error as Error)?.message).includes('[RESOURCE_PATH_SYMLINK]')) {
      throw new Error(
        `[tenant-registry] tenant '${tenantSlug}' knowledge_root traverses a symbolic link`
      );
    }
    throw new Error(
      `[tenant-registry] tenant '${tenantSlug}' knowledge_root could not be inspected safely`
    );
  }
}

/** Underlying failure text, without its trailing period, so a suffix reads as one sentence. */
function describeCause(error: unknown): string {
  const text = String((error as Error)?.message ?? error).trimEnd();
  return text.endsWith('.') ? text.slice(0, -1).trimEnd() : text;
}

/**
 * Actionable suffix for a refused profile read. Keyed off where the profile
 * lives rather than the error text: personal-tier reads need an authorized
 * execution context, so that is the first thing to check.
 */
function profileReadHint(file: string): string {
  const normalized = file.replace(/\\/g, '/');
  if (!normalized.includes('/knowledge/personal/')) return '';
  return (
    '. Personal-tier profiles require an authorized execution context — ' +
    'check KYBERION_BASE_ROLE / MISSION_ROLE before suspecting the file itself'
  );
}

/**
 * Reads and schema-validates a tenant profile. Returns null when the profile
 * file does not exist; throws when it exists but cannot be read, is corrupt, or
 * is schema-invalid — each reported as its own failure so the cause is legible.
 */
export function readTenantProfile(
  slug: string,
  options: TenantRegistryPathOptions = {}
): TenantProfile | null {
  const file = tenantProfilePath(slug, options);
  let safeFile: string;
  try {
    safeFile = assertSafeRepositoryPath(file, {
      allowMissingLeaf: true,
      rootDir: options.rootDir,
    });
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    if (reason.includes('[RESOURCE_PATH_SYMLINK]')) {
      throw new Error(`[tenant-registry] tenant profile '${slug}' traverses a symbolic link`);
    }
    throw new Error(`[tenant-registry] tenant profile '${slug}' could not be inspected safely`);
  }
  if (!safeExistsSync(safeFile)) return null;
  // Read and parse are reported separately on purpose. Profiles normally live in
  // the personal tier, where secure-io denies unauthorized readers ("Sovereign
  // Sanctuary"); folding that denial into a "not valid JSON" message sent
  // callers looking for a corrupt file instead of a missing execution context.
  let source: string;
  try {
    if (!safeLstat(safeFile).isFile()) {
      throw new Error('tenant profile must be a regular file');
    }
    source = readTextFile(safeFile);
  } catch (error) {
    throw new Error(
      `[tenant-registry] tenant profile '${slug}' could not be read (${file}): ${describeCause(
        error
      )}${profileReadHint(file)}`
    );
  }
  let profile: unknown;
  try {
    profile = parseSafeJsonInput(source, `tenant profile '${slug}'`);
  } catch (error) {
    throw new Error(
      `[tenant-registry] tenant profile '${slug}' is not valid JSON (${file}): ${(error as Error).message}`
    );
  }
  assertTenantProfile(profile);
  if (profile.tenant_slug !== slug) {
    throw new Error(
      `[tenant-registry] tenant profile file '${file}' declares tenant_slug '${profile.tenant_slug}' (expected '${slug}')`
    );
  }
  return profile;
}

/**
 * Create or update a tenant profile through the same schema and path boundary
 * used by the registry reader. Callers that write personal-tier profiles must
 * establish a sovereign_concierge/sovereign execution context first.
 */
export interface RecordProviderAttestationInput {
  slug: string;
  provider: string;
  training_use: 'none' | 'used' | 'unknown';
  plan?: string;
  basis?: string;
  attested_by?: string;
  /** Days until re-verification is due. Omit to leave it to the policy TTL. */
  valid_for_days?: number;
  rootDir?: string;
}

/**
 * Record how this installation's account with a provider is contracted.
 *
 * Deliberately a per-installation write: tenant profiles live under
 * `knowledge/personal/`, which is outside git, because a contract is a fact
 * about one operator's account and not about the project. The shipped
 * `provider-egress-policy.json` declares every provider `unknown` for the
 * same reason — it is a public file and cannot speak for anyone's plan.
 */
export function recordTenantProviderAttestation(
  input: RecordProviderAttestationInput
): TenantProfile {
  return withEntityLifecycleLock(() => updateTenantProviderAttestation(input));
}

function updateTenantProviderAttestation(input: RecordProviderAttestationInput): TenantProfile {
  const options = input.rootDir ? { rootDir: input.rootDir } : {};
  const profile = readTenantProfile(input.slug, options);
  if (!profile) {
    throw new Error(`[tenant-registry] tenant '${input.slug}' has no profile to attest against.`);
  }
  assertTenantOperational(profile, 'provider attestation');
  const provider = input.provider.trim();
  if (!provider) throw new Error('[tenant-registry] provider is required.');
  if (input.training_use === 'none') {
    const missing = [
      !input.plan?.trim() ? 'plan' : '',
      !input.basis?.trim() ? 'basis' : '',
      !input.attested_by?.trim() ? 'attested_by' : '',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `[tenant-registry] training_use 'none' requires ${missing.join(', ')} for an attributable attestation.`
      );
    }
  }
  if (
    input.valid_for_days !== undefined &&
    (!Number.isFinite(input.valid_for_days) || input.valid_for_days <= 0)
  ) {
    throw new Error('[tenant-registry] valid_for_days must be a finite positive number.');
  }

  const attestedAt = new Date();
  const attestation: NonNullable<TenantProfile['provider_attestations']>[string] = {
    training_use: input.training_use,
    attested_at: attestedAt.toISOString(),
    ...(input.plan?.trim() ? { plan: input.plan.trim() } : {}),
    ...(input.basis?.trim() ? { basis: input.basis.trim() } : {}),
    ...(input.attested_by?.trim() ? { attested_by: input.attested_by.trim() } : {}),
    ...(typeof input.valid_for_days === 'number' && input.valid_for_days > 0
      ? {
          expires_at: new Date(
            attestedAt.getTime() + input.valid_for_days * 24 * 60 * 60 * 1000
          ).toISOString(),
        }
      : {}),
  };

  return writeTenantProfile(
    {
      ...profile,
      provider_attestations: { ...(profile.provider_attestations || {}), [provider]: attestation },
    },
    options
  );
}

// In-process first-registration provenance; JSON or a previously loaded profile
// cannot stand in for the result of the exclusive registration.
const freshTenantProfiles = new WeakMap<TenantProfile, { rootDir: string; tenantSlug: string }>();

export function consumeFreshTenantProfile(
  profile: TenantProfile,
  rootDir: string,
  tenantSlug: string
): boolean {
  const registration = freshTenantProfiles.get(profile);
  freshTenantProfiles.delete(profile);
  return registration?.rootDir === rootDir && registration.tenantSlug === tenantSlug;
}

export function writeTenantProfile(
  profile: TenantProfile,
  options: TenantRegistryPathOptions & { createOnly?: boolean } = {}
): TenantProfile {
  assertTenantSlug(profile.tenant_slug);
  const normalized: TenantProfile = {
    ...profile,
    tenant_id: profile.tenant_id || profile.tenant_slug,
    knowledge_root: profile.knowledge_root || defaultTenantKnowledgeRoot(profile.tenant_slug),
  };
  assertTenantProfile(normalized);
  const rootDir = options.rootDir ?? pathResolver.rootDir();
  const knowledgeRootPath = resolveTenantKnowledgeRootPath(
    rootDir,
    normalized.tenant_slug,
    normalized.knowledge_root!
  );
  const file = tenantProfilePath(normalized.tenant_slug, options);
  safeMkdir(path.dirname(file), { recursive: true });
  // Publish the profile once its knowledge root is usable. A crash before
  // the profile write leaves a directory that a retry can reuse.
  if (!safeExistsSync(knowledgeRootPath)) safeMkdir(knowledgeRootPath, { recursive: true });
  safeWriteFile(file, JSON.stringify(normalized, null, 2) + '\n', {
    encoding: 'utf8',
    createOnly: options.createOnly,
  });
  if (options.createOnly)
    freshTenantProfiles.set(normalized, { rootDir, tenantSlug: normalized.tenant_slug });
  return normalized;
}

/**
 * DA-01 spine: resolves a tenant slug to its profile, knowledge root, and
 * customer overlay root — uniquely. Throws when the profile is missing so
 * callers cannot silently operate on an unregistered tenant.
 */
export function resolveTenant(
  slug: string,
  options: TenantRegistryPathOptions = {}
): ResolvedTenant {
  assertTenantSlug(slug);
  const rootDir = options.rootDir ?? pathResolver.rootDir();
  const profile = readTenantProfile(slug, options);
  if (!profile) {
    throw new Error(
      `[tenant-registry] tenant '${slug}' has no profile (expected ${tenantProfilePath(slug, options)}). ` +
        `Register it once in the tenant profile directory — see knowledge/product/governance/tenant-onboarding-procedure.md`
    );
  }
  assertTenantOperational(profile, 'tenant-bound operation');
  const knowledgeRoot = profile.knowledge_root ?? defaultTenantKnowledgeRoot(slug);
  const knowledgeRootPath = resolveTenantKnowledgeRootPath(rootDir, slug, knowledgeRoot);
  return {
    profile,
    knowledge_root: knowledgeRoot,
    knowledge_root_path: knowledgeRootPath,
  };
}

export function tenantGroupDir(): string {
  return pathResolver.knowledge('confidential/tenant-groups');
}

export function tenantGroupPath(groupId: string): string {
  assertTenantGroupId(groupId);
  return path.join(tenantGroupDir(), `${groupId}.json`);
}

/**
 * Isolation every new tenant starts with: strict scope, no cross-tenant
 * distillation. Tenant activation's memory_policy check requires exactly this.
 */
export const DEFAULT_TENANT_ISOLATION_POLICY: Readonly<
  Required<NonNullable<TenantProfile['isolation_policy']>>
> = Object.freeze({ strict_isolation: true, allow_cross_distillation: false });

export function ensureDefaultTenantProfile(): TenantProfile {
  const file = tenantProfilePath('default');
  const existing = readTenantProfile('default');
  if (existing) return existing;

  const now = nowIso();
  const profile: TenantProfile = {
    tenant_slug: 'default',
    tenant_id: 'default',
    display_name: 'Default Tenant',
    status: 'active',
    assigned_role: 'owner',
    isolation_policy: { ...DEFAULT_TENANT_ISOLATION_POLICY },
    metadata: {
      bootstrap_source: 'tenant-registry.ensureDefaultTenantProfile',
      created_at: now,
    },
  };

  safeMkdir(path.dirname(file), { recursive: true });
  safeWriteFile(file, JSON.stringify(profile, null, 2) + '\n', { encoding: 'utf8' });
  return profile;
}

export function writeTenantGroupProfile(group: TenantGroupProfile): TenantGroupProfile {
  assertTenantGroupId(group.tenant_group_id);
  const normalizedMembers = Array.from(new Set(group.member_tenants));
  for (const tenant of normalizedMembers) assertTenantSlug(tenant);
  const normalizedPrefixes = Array.from(
    new Set(
      group.shared_prefixes.length > 0
        ? group.shared_prefixes
        : [`knowledge/confidential/shared/${group.tenant_group_id}/`]
    )
  );

  const normalized: TenantGroupProfile = {
    ...group,
    member_tenants: normalizedMembers,
    shared_prefixes: normalizedPrefixes,
  };
  assertTenantGroupProfile(normalized);

  const file = tenantGroupPath(group.tenant_group_id);
  safeMkdir(path.dirname(file), { recursive: true });
  safeWriteFile(file, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8' });
  return normalized;
}
