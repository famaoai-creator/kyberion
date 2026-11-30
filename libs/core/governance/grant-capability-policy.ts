/**
 * PG-03: the capability catalog of the Grant model
 * (`knowledge/product/governance/grant-capability-policy.json`).
 *
 * Each capability declares who decides it (`kind`) and the rules a grant must
 * satisfy: required scope keys, whether granting needs a hash-bound human
 * approval (`external_io`), the maximum standing-grant lifetime and whether a
 * use inside a mission is recorded in the mission evidence. Loaded through the
 * governed catalog boundary (schema-validated); a missing or invalid policy
 * throws, so every caller fails closed.
 */
import { defineCatalog } from '../foundation/governed-catalog.js';
import { pathResolver } from '../path-resolver.js';
import {
  setSubjectAxisBridge,
  type SubjectAxisEntry,
} from '../foundation/authorization-registry.js';

export interface StandingGrantCapabilityPolicy {
  kind: 'standing_grant';
  description?: string;
  /** `meeting` groups meeting selectors; `personal_credential_use` requires the complete
   * discriminated personal scope, checked only by validatePersonalCredentialGrantRecord. */
  scope_keys: Array<
    | 'tenant_slug'
    | 'meeting'
    | 'credential_provider'
    | 'credential_ref'
    | 'personal_credential_use'
    | 'project_delivery'
  >;
  external_io: boolean;
  max_ttl_days: number;
  mission_binding: 'auto' | 'none';
}

export interface PerMissionCapabilityPolicy {
  kind: 'per_mission';
  description?: string;
  adapter: 'voice_consent';
}

export interface OsPermissionCapabilityPolicy {
  kind: 'os_permission';
  description?: string;
  probe_key: 'microphone' | 'camera' | 'screen_recording';
}

export type GrantCapabilityPolicyEntry =
  StandingGrantCapabilityPolicy | PerMissionCapabilityPolicy | OsPermissionCapabilityPolicy;

export interface GrantReadinessRequirement {
  capability: string;
  /** false = reported but does not block readiness. */
  required: boolean;
  note?: string;
}

/** PG-06: the capabilities one kind of work needs. */
export interface GrantReadinessProfile {
  description: string;
  requirements: GrantReadinessRequirement[];
}

export interface GrantCapabilityPolicy {
  version: string;
  description?: string;
  capabilities: Record<string, GrantCapabilityPolicyEntry>;
  readiness_profiles?: Record<string, GrantReadinessProfile>;
}

const grantCapabilityPolicyCatalog = defineCatalog<GrantCapabilityPolicy>({
  id: 'grant-capability-policy',
  path: () => pathResolver.knowledge('product/governance/grant-capability-policy.json'),
  schema: pathResolver.knowledge('product/schemas/grant-capability-policy.schema.json'),
});

export function loadGrantCapabilityPolicy(): GrantCapabilityPolicy {
  return grantCapabilityPolicyCatalog.load();
}

/** The policy entry of one capability, or null when the catalog does not declare it. */
export function getGrantCapabilityPolicy(capability: string): GrantCapabilityPolicyEntry | null {
  const { capabilities } = loadGrantCapabilityPolicy();
  // Own keys only: `toString`, `__proto__` and friends are never capabilities.
  if (!Object.hasOwn(capabilities, capability)) return null;
  return capabilities[capability] ?? null;
}

export function listGrantCapabilities(): string[] {
  return Object.keys(loadGrantCapabilityPolicy().capabilities).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
}

/** One readiness profile, or null when the catalog does not declare it. */
export function getGrantReadinessProfile(profile: string): GrantReadinessProfile | null {
  const profiles = loadGrantCapabilityPolicy().readiness_profiles ?? {};
  if (!Object.hasOwn(profiles, profile)) return null;
  return profiles[profile] ?? null;
}

export function listGrantReadinessProfiles(): string[] {
  return Object.keys(loadGrantCapabilityPolicy().readiness_profiles ?? {}).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
}

export function resetGrantCapabilityPolicyCache(): void {
  grantCapabilityPolicyCatalog.reset();
}

// ─── Unified authorization surface (capability axis) ─────────────────────────
// Registers the capability axis of authorization-registry.ts: every key in
// grant-capability-policy.json `capabilities` becomes a declared
// `capability:<id>` subject. Standing grants bind at tenant scope; per-mission
// and OS-permission capabilities bind at task scope. The entry's grant shape
// stays in the policy file — the bridge only carries the capability key in
// `detail`; `getGrantCapabilityPolicy` remains the decision point.

setSubjectAxisBridge('capability', {
  source: 'overlay',
  resolve(id) {
    try {
      const entry = getGrantCapabilityPolicy(id);
      if (!entry) return undefined;
      return {
        effectClass: 'credential_use',
        authority: {
          kind: 'binding',
          scope: entry.kind === 'standing_grant' ? 'tenant' : 'task',
        },
        detail: { kind: 'grant-capability', capability: id },
      } satisfies SubjectAxisEntry;
    } catch {
      // An unreadable policy resolves as undeclared → the tenant-binding fail-safe.
      return undefined;
    }
  },
  keys() {
    try {
      return listGrantCapabilities();
    } catch {
      return [];
    }
  },
});
