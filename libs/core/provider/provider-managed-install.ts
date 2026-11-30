/**
 * Managed third-party provider installs (skeleton — see
 * knowledge/product/architecture/provider-managed-install.md).
 *
 * A managed install declares the egress facts of a provider that is not in
 * the shipped `provider-egress-policy.json`: its egress class and the hosts
 * it can reach. That is installation evidence, so it lives in a partitioned
 * runtime store — never in the shipped policy — and every record needs the
 * same approved, hash-bound, single-use human approval a custody `none` /
 * `local-only` attestation needs.
 *
 * What a managed declaration may NOT carry is just as important: contract
 * claims (`training_use`) stay with the custody attestation path
 * (`pnpm onboarding llm attest`). A managed `external-api` provider still
 * needs an attestation (or an approved_providers exception) before
 * confidential/personal material may reach it; a managed `local-only`
 * declaration opens the tier the same way a policy declaration does.
 *
 * Placement: one registered partitioned runtime state root
 * (`PARTITIONED_RUNTIME_STATE_ROOTS.provider_installs`), system partition —
 * a managed provider is installation configuration, so the record carries
 * no tenant or personal data and a tenant-bound process may not read or
 * write it.
 */
import * as path from 'node:path';
import { resolveIdentityContext } from '../authority.js';
import { readJsonIfPresent, writeJson } from '../foundation/json.js';
import { pathResolver } from '../path-resolver.js';
import { assertSafeRepositoryPath, safeMkdir } from '../secure-io.js';
import { PARTITIONED_RUNTIME_STATE_ROOTS, storagePartitionSegments } from '../storage-layout.js';

/** The egress class a managed install may declare. `local-only` asserts the provider never leaves this machine. */
export type ManagedProviderEgress = 'external-api' | 'local-only';

export interface ManagedProviderDeclaration {
  provider: string;
  egress: ManagedProviderEgress;
  /** Hosts the provider sends payloads to; required for external-api, forbidden for local-only. */
  endpoint_domains?: string[];
  /** Free-form evidence for a local-only claim (loopback probe, offline-only build, …). */
  basis?: string;
  /** Who stands behind the declaration. */
  attested_by?: string;
  declared_at: string;
  /** The human approval the declaration was applied under (required). */
  approval: { request_id: string; approved_by: string };
}

export interface ManagedProviderInstallFile {
  version: 1;
  providers: Record<string, ManagedProviderDeclaration>;
}

export const MANAGED_PROVIDER_INSTALL_ROOT = PARTITIONED_RUNTIME_STATE_ROOTS.provider_installs;

/** Repo-relative store file: managed declarations are installation configuration (system partition). */
export function managedProviderInstallRelativePath(): string {
  return path.posix.join(
    MANAGED_PROVIDER_INSTALL_ROOT,
    ...storagePartitionSegments({ kind: 'system' }),
    'providers.json'
  );
}

function storeFilePath(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(managedProviderInstallRelativePath()), {
    allowMissingLeaf: true,
  });
}

const PROVIDER_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DOMAIN =
  /^(\*\.)?[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Semantic validation of one declaration; returns the problems (empty when valid). */
export function validateManagedProviderDeclaration(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry))
    return ['declaration is not an object'];
  const record = entry as Record<string, unknown>;
  const errors: string[] = [];
  if (!nonEmpty(record.provider) || !PROVIDER_ID.test(record.provider)) {
    errors.push('provider id is invalid');
  }
  if (record.egress !== 'external-api' && record.egress !== 'local-only') {
    errors.push("egress must be 'external-api' or 'local-only'");
  }
  const domains = record.endpoint_domains;
  const domainList =
    domains === undefined ? [] : Array.isArray(domains) ? (domains as unknown[]) : null;
  if (domainList === null) {
    errors.push('endpoint_domains must be a list of hostnames');
  } else if (domainList.some((d) => !nonEmpty(d) || d.length > 253 || !DOMAIN.test(d))) {
    errors.push('endpoint_domains must be hostnames');
  }
  if (record.egress === 'external-api' && (domainList === null || domainList.length === 0)) {
    errors.push("egress 'external-api' requires endpoint_domains");
  }
  if (record.egress === 'local-only') {
    if (domainList !== null && domainList.length > 0) {
      errors.push(
        "egress 'local-only' cannot declare endpoint_domains — nothing leaves the machine"
      );
    }
    for (const key of ['basis', 'attested_by'] as const) {
      if (!nonEmpty(record[key])) errors.push(`egress 'local-only' requires ${key}`);
    }
  }
  if (record.basis !== undefined && typeof record.basis !== 'string')
    errors.push('basis must be a string');
  if (record.attested_by !== undefined && typeof record.attested_by !== 'string')
    errors.push('attested_by must be a string');
  if (!nonEmpty(record.declared_at)) errors.push('declared_at is required');
  // training_use is deliberately not declarable: contract claims stay with
  // the custody attestation path.
  if (record.training_use !== undefined) {
    errors.push('training_use is not declarable in a managed install — use the attestation path');
  }
  const approval = record.approval as Record<string, unknown> | undefined;
  if (!approval || !nonEmpty(approval.request_id) || !nonEmpty(approval.approved_by)) {
    errors.push('a managed declaration requires an approval basis (request_id, approved_by)');
  }
  return errors;
}

/**
 * A tenant-bound process must never read or write managed declarations:
 * installation configuration is not the tenant's statement, and reading it
 * from a tenant scope would let tenant material ride on a claim the tenant
 * never made.
 */
function tenantScopeRefusal(): string | undefined {
  let active: string | undefined;
  try {
    active = resolveIdentityContext().tenantSlug?.trim() || undefined;
  } catch (error) {
    return `active tenant scope could not be resolved: ${error instanceof Error ? error.message : String(error)}`;
  }
  return active
    ? `managed provider declarations are not readable from the active tenant scope '${active}'`
    : undefined;
}

function readStoreFile(): ManagedProviderInstallFile | null {
  const raw = readJsonIfPresent<unknown>(storeFilePath());
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('managed provider install file is not an object');
  }
  const file = raw as Partial<ManagedProviderInstallFile>;
  if (file.version !== 1 || !file.providers || typeof file.providers !== 'object') {
    throw new Error('managed provider install file version or providers map is invalid');
  }
  return file as ManagedProviderInstallFile;
}

export interface ManagedProviderInstallRead {
  declaration?: ManagedProviderDeclaration;
  /** Set when the read could not complete or the record is invalid; treat as absent. */
  error?: string;
}

/** Governed reader of one managed declaration. Never throws; an invalid record reads as absent. */
export function readManagedProviderDeclaration(provider: string): ManagedProviderInstallRead {
  const providerId = String(provider || '').trim();
  if (!providerId) return { error: 'provider is required' };
  const refusal = tenantScopeRefusal();
  if (refusal) return { error: refusal };
  let file: ManagedProviderInstallFile | null;
  try {
    file = readStoreFile();
  } catch (error) {
    return {
      error: `managed provider installs could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const declaration = file?.providers[providerId];
  if (!declaration) return {};
  const problems = validateManagedProviderDeclaration(declaration);
  // The map key is what the gate applies the declaration under — a key
  // disagreeing with the approved `provider` field would smuggle one
  // approval's claim onto a different provider id.
  if (declaration.provider !== providerId) {
    problems.push(
      `declaration is stored under '${providerId}' but names '${declaration.provider}'`
    );
  }
  if (problems.length > 0) {
    return {
      error: `managed declaration for '${providerId}' is invalid: ${problems.join('; ')}`,
    };
  }
  return { declaration };
}

/** Every valid managed declaration, for the policy overlay. Never throws. */
export function listManagedProviderDeclarations(): {
  declarations: Record<string, ManagedProviderDeclaration>;
  error?: string;
} {
  const refusal = tenantScopeRefusal();
  if (refusal) return { declarations: {}, error: refusal };
  let file: ManagedProviderInstallFile | null;
  try {
    file = readStoreFile();
  } catch (error) {
    return {
      declarations: {},
      error: `managed provider installs could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const declarations: Record<string, ManagedProviderDeclaration> = {};
  for (const [id, declaration] of Object.entries(file?.providers ?? {})) {
    if (
      declaration &&
      typeof declaration === 'object' &&
      declaration.provider === id &&
      validateManagedProviderDeclaration(declaration).length === 0
    ) {
      declarations[id] = declaration;
    }
  }
  return { declarations };
}

/**
 * Low-level write of one declaration. Validates the record and refuses under
 * a tenant scope. Only the governance facade calls this, after the approval
 * has been checked and claimed.
 */
export function writeManagedProviderDeclaration(declaration: ManagedProviderDeclaration): {
  path: string;
  entry: ManagedProviderDeclaration;
} {
  const providerId = String(declaration.provider || '').trim();
  if (!providerId) throw new Error('[provider-install] provider is required.');
  const refusal = tenantScopeRefusal();
  if (refusal) throw new Error(`[provider-install] ${refusal}.`);
  const problems = validateManagedProviderDeclaration(declaration);
  if (problems.length > 0) {
    throw new Error(`[provider-install] refusing an invalid declaration: ${problems.join('; ')}`);
  }
  const filePath = storeFilePath();
  const current = readStoreFile();
  const next: ManagedProviderInstallFile = {
    version: 1,
    providers: { ...(current?.providers ?? {}), [providerId]: declaration },
  };
  safeMkdir(path.dirname(filePath), { recursive: true });
  writeJson(filePath, next);
  return { path: managedProviderInstallRelativePath(), entry: declaration };
}
