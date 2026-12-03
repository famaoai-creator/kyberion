import type { StorageDataTier } from '../storage-layout.js';
import * as path from 'node:path';
import { stanceDirForSlug } from '../authn/stance-resolver.js';
import { consumeFreshTenantProfile, resolveTenant, type TenantProfile } from './tenant-registry.js';
import { loadOrganizationOperationalState } from './organization-operating-model.js';
import { pathResolver } from '../path-resolver.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { nowIso } from '../foundation/time.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeWriteFile,
} from '../secure-io.js';
import { revokeGrantsForTenantBestEffort } from '../task/task-scoped-grants.js';
import { isRecord, readTextFile } from '../foundation/text.js';
import { nhiIdBelongsToOrganization } from '../contracts/nhi-id.js';
import { STORAGE_DATA_TIERS } from '../storage-layout.js';
import { resolveMemberByPrincipal } from './member-registry.js';

export const TENANT_ACTIVATION_CHECKS = [
  'registry',
  'context_binding',
  'organization_state',
  'accountable_human',
  'memory_policy',
  'viewer_scope',
  'nhi_provisioned',
  'service_readiness',
  'isolation_probe',
] as const;

export const TENANT_ACTIVATION_PROBE_CHECKS = [
  'viewer_scope',
  'nhi_provisioned',
  'service_readiness',
  'isolation_probe',
] as const;

export type TenantActivationCheck = (typeof TENANT_ACTIVATION_CHECKS)[number];
export type TenantActivationProbeCheck = (typeof TENANT_ACTIVATION_PROBE_CHECKS)[number];
export type TenantActivationProbeRefs = Partial<Record<TenantActivationProbeCheck, string>>;
export type TenantActivationStatus =
  'draft' | 'validating' | 'ready' | 'active' | 'suspended' | 'offboarding' | 'archived';

export interface TenantActivationRecord {
  version: '1.0.0';
  kind: 'tenant_activation';
  customer_slug: string;
  tenant_slug: string;
  organization_id: string;
  tier: StorageDataTier;
  owner_id: string;
  customer_stance: string;
  nhi_ids: string[];
  next_actions: string[];
  operation_contract: {
    task_leases: boolean;
    heartbeat_watchdog: boolean;
    quota_and_budget: boolean;
    approval_gate: boolean;
    pause_and_escalation: boolean;
    drift_watcher: boolean;
  };
  revoked_task_grants?: number;
  status: TenantActivationStatus;
  checks: Record<TenantActivationCheck, boolean>;
  probe_refs: TenantActivationProbeRefs;
  blockers: string[];
  created_at: string;
  updated_at: string;
  activated_at?: string;
  activation_source?: 'initial_internal_company';
}

const TENANT_ACTIVATION_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/tenant-activation.schema.json'
);
const ONBOARDING_CONTEXT_BINDING_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/onboarding-context-binding.schema.json'
);

function tenantActivationCatalog(filePath: string) {
  return defineCatalog<TenantActivationRecord>({
    id: 'tenant-activation',
    path: filePath,
    schema: TENANT_ACTIVATION_SCHEMA_PATH,
  });
}

export interface TenantActivationScope {
  customerSlug: string;
  tenantSlug: string;
  organizationId: string;
  tier?: TenantActivationRecord['tier'];
}

export interface TenantActivationInput extends TenantActivationScope {
  ownerId?: string;
  nhiIds?: string[];
  nextActions?: string[];
  checks?: Partial<Record<TenantActivationCheck, boolean>>;
  probeRefs?: TenantActivationProbeRefs;
  rootDir?: string;
}

export interface TenantActivationResolution {
  mode: 'dry_run';
  record: TenantActivationRecord;
  activation_path: string;
  would_write: string[];
}

function pathSegment(value: string): string {
  return encodeURIComponent(value.trim());
}

function activationPath(input: TenantActivationScope, rootDir: string): string {
  const stanceRoot = stanceDirForSlug(input.customerSlug, rootDir);
  return assertSafeRepositoryPath(
    path.join(
      stanceRoot,
      'onboarding',
      'tenant-activation',
      pathSegment(input.tenantSlug),
      pathSegment(input.organizationId),
      input.tier || 'confidential',
      'activation.json'
    ),
    { allowMissingLeaf: true, rootDir }
  );
}

/** Directory `pnpm tenant:activation probe` writes its evidence to, beside the receipt. */
export function tenantActivationProbeEvidenceDir(
  input: TenantActivationScope,
  rootDir = pathResolver.rootDir()
): string {
  return path.join(path.dirname(activationPath(input, rootDir)), 'probes');
}

function activationPathForRecord(record: TenantActivationRecord, rootDir: string): string {
  return activationPath(
    {
      customerSlug: record.customer_slug,
      tenantSlug: record.tenant_slug,
      organizationId: record.organization_id,
      tier: record.tier,
    },
    rootDir
  );
}

function legacyActivationPath(customerSlug: string, rootDir: string): string {
  return assertSafeRepositoryPath(
    path.join(stanceDirForSlug(customerSlug, rootDir), 'onboarding', 'tenant-activation.json'),
    { allowMissingLeaf: true, rootDir }
  );
}

function bindingPath(customerSlug: string, rootDir: string): string {
  return assertSafeRepositoryPath(
    path.join(stanceDirForSlug(customerSlug, rootDir), 'onboarding', 'organization-context.json'),
    { allowMissingLeaf: true, rootDir }
  );
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isAccountableHumanResource(value: unknown): value is string {
  if (!nonEmpty(value)) return false;
  const ownerId = value.trim();
  const resourceId = ownerId.slice('human:'.length);
  return (
    ownerId.startsWith('human:') &&
    nonEmpty(resourceId) &&
    resourceId === resourceId.trim() &&
    !/\s/u.test(resourceId)
  );
}

function readBinding(customerSlug: string, rootDir: string): Record<string, unknown> | null {
  const filePath = bindingPath(customerSlug, rootDir);
  if (!safeExistsSync(filePath)) return null;
  try {
    const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: false });
    if (!safeLstat(safeFilePath).isFile()) return null;
    return defineCatalog<Record<string, unknown>>({
      id: 'onboarding-context-binding',
      path: safeFilePath,
      schema: ONBOARDING_CONTEXT_BINDING_SCHEMA_PATH,
    }).load();
  } catch {
    return null;
  }
}

function emptyChecks(): Record<TenantActivationCheck, boolean> {
  return Object.fromEntries(TENANT_ACTIVATION_CHECKS.map((check) => [check, false])) as Record<
    TenantActivationCheck,
    boolean
  >;
}

function normalizeProbeRefs(input: TenantActivationInput): TenantActivationProbeRefs {
  return Object.fromEntries(
    TENANT_ACTIVATION_PROBE_CHECKS.flatMap((check) => {
      const ref = input.probeRefs?.[check]?.trim();
      return ref ? [[check, ref]] : [];
    })
  ) as TenantActivationProbeRefs;
}

function isTenantActivationRecord(value: unknown): value is TenantActivationRecord {
  if (!isRecord(value)) return false;
  if (
    value.version !== '1.0.0' ||
    value.kind !== 'tenant_activation' ||
    !nonEmpty(value.customer_slug) ||
    !nonEmpty(value.tenant_slug) ||
    !nonEmpty(value.organization_id) ||
    !(STORAGE_DATA_TIERS as readonly string[]).includes(String(value.tier)) ||
    typeof value.owner_id !== 'string' ||
    !nonEmpty(value.customer_stance) ||
    !Array.isArray(value.nhi_ids) ||
    value.nhi_ids.some((id) => !nonEmpty(id)) ||
    !Array.isArray(value.next_actions) ||
    value.next_actions.some((action) => !nonEmpty(action)) ||
    !isRecord(value.operation_contract) ||
    !isRecord(value.checks) ||
    !isRecord(value.probe_refs) ||
    !Array.isArray(value.blockers) ||
    value.blockers.some((blocker) => typeof blocker !== 'string') ||
    !nonEmpty(value.created_at) ||
    !nonEmpty(value.updated_at) ||
    (value.activated_at !== undefined && !nonEmpty(value.activated_at)) ||
    !['draft', 'validating', 'ready', 'active', 'suspended', 'offboarding', 'archived'].includes(
      String(value.status)
    )
  ) {
    return false;
  }
  if (
    TENANT_ACTIVATION_CHECKS.some((check) => typeof value.checks?.[check] !== 'boolean') ||
    Object.values(value.probe_refs).some((ref) => !nonEmpty(ref))
  ) {
    return false;
  }
  if (value.checks.accountable_human && !isAccountableHumanResource(value.owner_id)) return false;
  return [
    'task_leases',
    'heartbeat_watchdog',
    'quota_and_budget',
    'approval_gate',
    'pause_and_escalation',
    'drift_watcher',
  ].every((key) => typeof value.operation_contract?.[key] === 'boolean');
}

/** `kind` of the evidence file written by `pnpm tenant:activation probe`. */
export const TENANT_ACTIVATION_PROBE_EVIDENCE_KIND = 'tenant_activation_probe_evidence';

const EXTERNAL_REF_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Why a probe ref cannot be accepted, or null. A scheme ref (`probe://`,
 * `audit://`, ...) is an external attestation the accepting human vouches for.
 * A bare ref is a repository path: it must exist, and when it is probe
 * evidence it must belong to this scope and record a passing result.
 */
function probeRefProblem(
  check: TenantActivationProbeCheck,
  ref: string,
  input: TenantActivationInput,
  rootDir: string
): string | null {
  if (EXTERNAL_REF_PATTERN.test(ref)) return null;
  let filePath: string;
  try {
    filePath = assertSafeRepositoryPath(path.resolve(rootDir, ref), {
      allowMissingLeaf: true,
      rootDir,
    });
  } catch {
    return `${check} probe ref '${ref}' is neither a <scheme>:// reference nor a repository path`;
  }
  if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) {
    return `${check} probe ref '${ref}' does not exist`;
  }
  let evidence: unknown;
  try {
    evidence = JSON.parse(readTextFile(filePath));
  } catch {
    return null; // a plain evidence file (e.g. saved command output)
  }
  if (!isRecord(evidence) || evidence.kind !== TENANT_ACTIVATION_PROBE_EVIDENCE_KIND) return null;
  if (
    evidence.tenant_slug !== input.tenantSlug ||
    evidence.organization_id !== input.organizationId ||
    evidence.customer_slug !== input.customerSlug
  ) {
    return `${check} probe evidence '${ref}' was recorded for a different scope`;
  }
  const results = isRecord(evidence.results) ? evidence.results : {};
  const result = isRecord(results[check]) ? results[check] : null;
  if (result?.passed !== true) return `${check} probe evidence '${ref}' did not pass`;
  return null;
}

function buildChecks(
  input: TenantActivationInput,
  nhiIds: string[]
): {
  ownerId?: string;
  checks: Record<TenantActivationCheck, boolean>;
  probeRefs: TenantActivationProbeRefs;
  blockers: string[];
} {
  const checks = emptyChecks();
  const blockers: string[] = [];
  const probeRefs = normalizeProbeRefs(input);
  let tenant: ReturnType<typeof resolveTenant> | null = null;
  try {
    tenant = resolveTenant(input.tenantSlug, { rootDir: input.rootDir });
    checks.registry = tenant.profile.status === 'active';
  } catch (error) {
    blockers.push(`registry: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!checks.registry) blockers.push('registry is not active');

  const rootDir = input.rootDir || pathResolver.rootDir();
  const binding = readBinding(input.customerSlug, rootDir);
  checks.context_binding = Boolean(
    binding &&
    binding.customer_slug === input.customerSlug &&
    binding.tenant_slug === input.tenantSlug &&
    binding.organization_id === input.organizationId &&
    binding.tier === (input.tier || 'confidential')
  );
  if (!checks.context_binding)
    blockers.push('organization context binding is missing or mismatched');

  const state = loadOrganizationOperationalState(input.organizationId, {
    tier: input.tier || 'confidential',
    tenantSlug: input.tenantSlug,
    rootDir,
  });
  checks.organization_state = Boolean(
    state && state.status === 'active' && state.tenant_slug === input.tenantSlug
  );
  if (!checks.organization_state)
    blockers.push('organization operational state is not active and tenant-bound');

  const ownerId = nonEmpty(input.ownerId)
    ? input.ownerId.trim()
    : nonEmpty(binding?.owner_id)
      ? binding.owner_id.trim()
      : undefined;
  checks.accountable_human = isAccountableHumanResource(ownerId);
  if (!checks.accountable_human)
    blockers.push('accountable_human must be an explicit human:* resource');

  checks.memory_policy = Boolean(
    tenant?.profile.isolation_policy?.strict_isolation === true &&
    tenant.profile.isolation_policy?.allow_cross_distillation !== true
  );
  if (!checks.memory_policy)
    blockers.push(
      'memory policy must enforce strict isolation and deny cross-distillation by default'
    );

  for (const check of TENANT_ACTIVATION_PROBE_CHECKS) {
    const asserted = input.checks?.[check] === true;
    const ref = probeRefs[check];
    checks[check] = asserted && Boolean(ref);
    if (!asserted) blockers.push(`${check} requires an explicit successful probe`);
    else if (!ref) blockers.push(`${check} requires an auditable probe reference`);
    const refProblem = ref ? probeRefProblem(check, ref, input, rootDir) : null;
    if (refProblem) {
      checks[check] = false;
      blockers.push(refProblem);
    }
    if (check === 'nhi_provisioned' && checks[check] && nhiIds.length === 0) {
      checks[check] = false;
      blockers.push('nhi_provisioned requires at least one provisioned NHI id');
    }
    if (check === 'nhi_provisioned') {
      for (const nhiId of nhiIds) {
        if (!nhiIdBelongsToOrganization(nhiId, input.tenantSlug, input.organizationId)) {
          checks[check] = false;
          blockers.push(
            `nhi_provisioned: '${nhiId}' is not an NHI id of organization '${input.organizationId}' in tenant '${input.tenantSlug}' (expected kyberion://agent/${input.tenantSlug}/${input.organizationId}/<agent-slug>)`
          );
        }
      }
    }
  }
  return { ownerId, checks, probeRefs, blockers: [...new Set(blockers)] };
}

export function loadTenantActivation(
  input: TenantActivationScope,
  rootDir = pathResolver.rootDir()
): TenantActivationRecord | null {
  const expectedTier = input.tier || 'confidential';
  const candidates = [
    activationPath({ ...input, tier: expectedTier }, rootDir),
    legacyActivationPath(input.customerSlug, rootDir),
  ];
  for (const filePath of candidates) {
    if (!safeExistsSync(filePath)) continue;
    try {
      const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: false });
      if (!safeLstat(safeFilePath).isFile()) continue;
      const value = tenantActivationCatalog(safeFilePath).load();
      if (
        !isTenantActivationRecord(value) ||
        value.customer_slug !== input.customerSlug ||
        value.tenant_slug !== input.tenantSlug ||
        value.organization_id !== input.organizationId ||
        value.tier !== expectedTier ||
        value.customer_stance !== input.customerSlug
      )
        continue;
      return value;
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveTenantActivation(input: TenantActivationInput): TenantActivationResolution {
  const rootDir = input.rootDir || pathResolver.rootDir();
  const now = nowIso();
  const previous = loadTenantActivation(input, rootDir);
  const nhiIds = (input.nhiIds || previous?.nhi_ids || []).map((id) => id.trim()).filter(Boolean);
  const { ownerId, checks, probeRefs, blockers } = buildChecks(input, nhiIds);
  const active = previous?.status === 'active' && blockers.length === 0;
  const record: TenantActivationRecord = {
    version: '1.0.0',
    kind: 'tenant_activation',
    customer_slug: input.customerSlug,
    tenant_slug: input.tenantSlug,
    organization_id: input.organizationId,
    tier: input.tier || 'confidential',
    owner_id: ownerId || '',
    customer_stance: input.customerSlug,
    nhi_ids: nhiIds,
    next_actions: input.nextActions || [
      'confirm viewer scope, NHI, service readiness, and isolation probes',
      'review the first-work plan before starting a mission',
    ],
    operation_contract: {
      task_leases: true,
      heartbeat_watchdog: true,
      quota_and_budget: true,
      approval_gate: true,
      pause_and_escalation: true,
      drift_watcher: true,
    },
    status: active ? 'active' : blockers.length === 0 ? 'ready' : 'validating',
    checks,
    probe_refs: probeRefs,
    blockers,
    created_at: previous?.created_at || now,
    updated_at: now,
    ...(active ? { activated_at: previous?.activated_at || now } : {}),
  };
  const filePath = activationPath(input, rootDir);
  const equivalent = Boolean(
    previous &&
    previous.status === record.status &&
    JSON.stringify(previous.checks) === JSON.stringify(record.checks) &&
    JSON.stringify(previous.probe_refs) === JSON.stringify(record.probe_refs) &&
    JSON.stringify(previous.blockers) === JSON.stringify(record.blockers) &&
    JSON.stringify(previous.nhi_ids) === JSON.stringify(record.nhi_ids)
  );
  return {
    mode: 'dry_run',
    record,
    activation_path: filePath,
    would_write: equivalent ? [] : [filePath],
  };
}

export function applyTenantActivation(
  input: TenantActivationInput & { accept: boolean }
): TenantActivationRecord {
  if (!input.accept) throw new Error('Human acceptance is required before tenant activation.');
  return commitTenantActivation(resolveTenantActivation(input));
}

function commitTenantActivation(
  resolved: TenantActivationResolution,
  initialInternalCompany = false
): TenantActivationRecord {
  if (resolved.record.blockers.length > 0) {
    throw new Error(`[TENANT_ACTIVATION_BLOCKED] ${resolved.record.blockers.join('; ')}`);
  }
  const filePath = resolved.activation_path;
  safeMkdir(path.dirname(filePath), { recursive: true });
  const activatedAt = nowIso();
  const record: TenantActivationRecord = {
    ...resolved.record,
    status: 'active',
    activated_at: resolved.record.activated_at || activatedAt,
    updated_at: activatedAt,
    ...(initialInternalCompany ? { activation_source: 'initial_internal_company' as const } : {}),
  };
  safeWriteFile(filePath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8',
    createOnly: initialInternalCompany,
  });
  return record;
}

/** Only an exclusive registration made in this process can use this writer. */
export function applyInitialInternalCompanyActivation(input: {
  scope: TenantActivationScope;
  newTenant: TenantProfile;
  ownerId: string;
  nhiId: string;
  evidenceRef: string;
}): TenantActivationRecord {
  const { scope, newTenant, ownerId, nhiId, evidenceRef } = input;
  const root = pathResolver.rootDir();
  const { tenantSlug } = scope;
  if (
    !consumeFreshTenantProfile(newTenant, root, tenantSlug) ||
    newTenant.tenant_slug !== tenantSlug ||
    scope.customerSlug !== tenantSlug ||
    scope.organizationId !== tenantSlug ||
    (scope.tier && scope.tier !== 'confidential')
  )
    throw new Error(
      '[TENANT_ACTIVATION_BLOCKED] initial activation needs fresh company registration'
    );
  const owner = resolveMemberByPrincipal({ source: 'loopback' });
  const binding = readBinding(tenantSlug, root);
  if (
    !owner ||
    ownerId !== `human:${owner.member_id}` ||
    binding?.status !== 'active' ||
    binding.owner_id !== ownerId ||
    !Array.isArray(binding.default_service_ids) ||
    binding.default_service_ids.length
  )
    throw new Error(
      '[TENANT_ACTIVATION_BLOCKED] accountable owner or internal-only binding changed'
    );
  if (
    safeExistsSync(activationPath(scope, root)) ||
    safeExistsSync(legacyActivationPath(tenantSlug, root))
  ) {
    throw new Error('[TENANT_ACTIVATION_BLOCKED] an activation receipt already exists');
  }
  const evidencePath = assertSafeRepositoryPath(path.resolve(root, evidenceRef), { rootDir: root });
  if (
    path.dirname(evidencePath) !== tenantActivationProbeEvidenceDir(scope, root) ||
    !safeLstat(evidencePath).isFile()
  )
    throw new Error(
      '[TENANT_ACTIVATION_BLOCKED] initial company activation requires scoped local evidence'
    );
  const evidence: unknown = JSON.parse(readTextFile(evidencePath));
  if (
    !isRecord(evidence) ||
    evidence.kind !== TENANT_ACTIVATION_PROBE_EVIDENCE_KIND ||
    evidence.tier !== 'confidential' ||
    !Array.isArray(evidence.nhi_ids) ||
    evidence.nhi_ids.length !== 1 ||
    evidence.nhi_ids[0] !== nhiId
  )
    throw new Error('[TENANT_ACTIVATION_BLOCKED] invalid initial company probe evidence');
  // resolveTenantActivation verifies all four passes and evidence scope.
  return commitTenantActivation(
    resolveTenantActivation({
      ...scope,
      ownerId,
      nhiIds: [nhiId],
      checks: Object.fromEntries(TENANT_ACTIVATION_PROBE_CHECKS.map((name) => [name, true])),
      probeRefs: Object.fromEntries(
        TENANT_ACTIVATION_PROBE_CHECKS.map((name) => [name, evidenceRef])
      ),
    }),
    true
  );
}

function writeActivationRecord(
  record: TenantActivationRecord,
  rootDir: string
): TenantActivationRecord {
  const filePath = activationPathForRecord(record, rootDir);
  safeMkdir(path.dirname(filePath), { recursive: true });
  safeWriteFile(filePath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8' });
  return record;
}

/** Resume a suspended/draft activation after re-running all probes and accepting the result. */
export function resumeTenantActivation(
  input: TenantActivationInput & { accept: boolean }
): TenantActivationRecord {
  return applyTenantActivation(input);
}

/** Reconcile without writing; useful for watchdogs and onboarding resume screens. */
export function reconcileTenantActivation(
  input: TenantActivationInput
): TenantActivationResolution {
  return resolveTenantActivation(input);
}

/** Recoverably roll an activation back to draft; the receipt remains auditable. */
export function rollbackTenantActivation(input: {
  customerSlug: string;
  tenantSlug: string;
  organizationId: string;
  tier?: TenantActivationRecord['tier'];
  reason: string;
  rootDir?: string;
  accept: boolean;
}): TenantActivationRecord {
  if (!input.accept)
    throw new Error('Human acceptance is required before tenant activation rollback.');
  const rootDir = input.rootDir || pathResolver.rootDir();
  const current = loadTenantActivation(input, rootDir);
  if (!current)
    throw new Error(
      `No tenant activation receipt for '${input.customerSlug}/${input.tenantSlug}'.`
    );
  return writeActivationRecord(
    {
      ...current,
      status: 'draft',
      blockers: [...new Set([...current.blockers, `rollback: ${input.reason}`])],
      updated_at: nowIso(),
      activated_at: undefined,
    },
    rootDir
  );
}

/** Mark an active tenant as suspended without deleting its receipt or memory. */
export function suspendTenantActivation(input: {
  customerSlug: string;
  tenantSlug: string;
  organizationId: string;
  tier?: TenantActivationRecord['tier'];
  reason: string;
  rootDir?: string;
  accept: boolean;
}): TenantActivationRecord {
  if (!input.accept) throw new Error('Human acceptance is required before tenant suspension.');
  const rootDir = input.rootDir || pathResolver.rootDir();
  const current = loadTenantActivation(input, rootDir);
  if (!current)
    throw new Error(
      `No tenant activation receipt for '${input.customerSlug}/${input.tenantSlug}'.`
    );
  const revokedTaskGrants = revokeGrantsForTenantBestEffort(
    current.tenant_slug,
    `tenant '${current.tenant_slug}' activation suspended: ${input.reason}`
  );
  return writeActivationRecord(
    {
      ...current,
      status: 'suspended',
      blockers: [...new Set([...current.blockers, `suspended: ${input.reason}`])],
      revoked_task_grants: revokedTaskGrants,
      updated_at: nowIso(),
    },
    rootDir
  );
}

export function isTenantActivationActive(
  input: TenantActivationScope,
  rootDir = pathResolver.rootDir()
): boolean {
  const record = loadTenantActivation(input, rootDir);
  if (!record || record.status !== 'active' || record.blockers.length > 0) return false;
  const current = buildChecks(
    {
      ...input,
      ownerId: record.owner_id,
      nhiIds: record.nhi_ids,
      checks: record.checks,
      probeRefs: record.probe_refs,
      rootDir,
    },
    record.nhi_ids
  );
  return (
    current.blockers.length === 0 &&
    TENANT_ACTIVATION_CHECKS.every((check) => current.checks[check])
  );
}
