/**
 * Provider Egress Gate — XP-03 (tier x egress gate on the delegation face)
 *
 * §2 constraint 4 of CROSS_PROVIDER_EXECUTION_PLAN_2026-07-25.ja.md: every
 * provider declaration carries an egress label (`external-api` /
 * `local-only`), and the provisioning entry point must cross-check that
 * label against the highest data tier in what is about to be handed to that
 * provider. A mismatch is refused *before* delegation, with a reason.
 *
 * This is a different axis from the two existing egress controls in this
 * repo, not a replacement for either:
 * - `egress-policy.ts` (SA-04) gates *network requests to a URL* by
 *   tenant-approved domain.
 * - `reasoning-egress-scope.ts` gates *reasoning-backend HTTP sends* by the
 *   backend's declared vendor endpoint, via an ambient AsyncLocalStorage
 *   scope that wraps a whole call.
 * Neither knows about *provider identity* as a first-class thing (a
 * provider CLI is not a URL, and the ambient scope is opt-in per call, not
 * anchored at the shared knowledge-provisioning entry point). This module
 * adds that: `checkProviderEgress({ provider, dataTier })` is a synchronous,
 * explicit check callers invoke at the exact point they are
 * about to attach tiered material to a delegation (KP-01's
 * `provisionTaskKnowledge`, and the two KP-02 lower-level call sites).
 *
 * Policy: `knowledge/product/governance/provider-egress-policy.json`,
 * schema-validated against
 * `knowledge/product/schemas/provider-egress-policy.schema.json`. Default
 * posture (also the fail-closed posture when the policy file is missing or
 * invalid):
 * - `public` — every provider allowed. This is NOT overridable by the
 *   policy file and does not require the file to exist or be valid — a
 *   broken/missing policy must never block ordinary public-tier work.
 * - `confidential` and `personal` — external providers must be declared
 *   `training_use: none`, or be covered by a tenant attestation for the
 *   purchased plan. `approved_providers` remains an explicit operator
 *   exception. Local-only providers are always safe for these tiers.
 *
 * See docs/developer/improvement-plans-2026-07/
 * CROSS_PROVIDER_EXECUTION_PLAN_2026-07-25.ja.md §XP-03.
 */
import { pathResolver } from '../path-resolver.js';
import { assertSafeRepositoryPath, safeExistsSync } from '../secure-io.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { detectTier, TIERS } from '../tier-guard.js';
import type { TierLevel } from '../types.js';
import { sendOpsAlert } from '../daemon/ops-alert.js';
import { createLogger } from '../logger.js';
import { resolveTenant } from '../organization/tenant-registry.js';
import { resolveIdentityContext, withStoreGrant } from '../authority.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { resolveReasoningProviderDescriptor } from '../reasoning/reasoning-provider-registry.js';
import {
  CustodyOwnerConflictError,
  custodyOwnerLabel,
  deriveCustodyOwner,
  isPersonCustody,
  isTenantCustody,
  type CustodyOwner,
} from '../contracts/custody-owner.js';
import {
  personCustodyConsentGap,
  readCustodyProviderAttestationEntry,
  type NonTenantCustodyOwner,
} from './custody-provider-attestation-store.js';
import { listManagedProviderDeclarations } from './provider-managed-install.js';
import { KNOWLEDGE_TIERS } from '../foundation/knowledge-tier.js';

const logger = createLogger('provider-egress-gate');

export type ProviderEgressLabel = 'external-api' | 'local-only';

/**
 * Whether the vendor trains on material sent to this provider.
 *
 * This is the property the tier rule is actually about: material above
 * confidential never leaves the machine, and confidential may leave it only
 * for a provider that does not train on it. `unknown` is treated as `used` —
 * an undeclared provider fails closed rather than being assumed benign.
 */
export type ProviderTrainingUse = 'none' | 'used' | 'unknown';

export interface ProviderEgressPolicyFile {
  version: string;
  /** Default lifetime of a tenant provider attestation, in days. */
  attestation_ttl_days?: number;
  providers: Record<
    string,
    {
      egress: ProviderEgressLabel;
      training_use?: ProviderTrainingUse;
      plan?: string;
      basis?: string;
      /** Hosts this provider sends payloads to; empty for local-only. */
      endpoint_domains?: string[];
    }
  >;
  tier_policy: {
    confidential: { mode: 'approved-only'; approved_providers: string[] };
    personal: { mode: 'local-only-or-approved'; approved_providers: string[] };
  };
}

const DEFAULT_POLICY_PATH = pathResolver.knowledge(
  'product/governance/provider-egress-policy.json'
);
const SCHEMA_PATH = pathResolver.knowledge('product/schemas/provider-egress-policy.schema.json');

type PolicyLoadResult =
  | { status: 'ok'; policy: ProviderEgressPolicyFile }
  | { status: 'missing' }
  | { status: 'invalid'; reason: string };

let cachedPolicyPath: string | null = null;
let cachedResult: PolicyLoadResult | null = null;

function policyPath(): string {
  const configured =
    getRegisteredEnvText('KYBERION_PROVIDER_EGRESS_POLICY_PATH')?.trim() || DEFAULT_POLICY_PATH;
  return assertSafeRepositoryPath(configured, { allowMissingLeaf: true });
}

const policyCatalog = defineCatalog<ProviderEgressPolicyFile>({
  id: 'provider-egress-policy',
  path: policyPath,
  schema: SCHEMA_PATH,
});

/** Test-only: force the next `loadProviderEgressPolicy` to re-read + re-validate. */
export function _resetProviderEgressPolicyCacheForTests(): void {
  cachedPolicyPath = null;
  cachedResult = null;
  policyCatalog.reset();
}

/**
 * Load + schema-validate the shipped policy file, caching the result per
 * path (like `loadEgressPolicy` in egress-policy.ts). Never throws: a
 * missing or malformed file is reported as `{status: 'missing' | 'invalid'}`
 * so `checkProviderEgress` can fail closed for confidential/personal without
 * crashing the caller.
 */
export function loadShippedProviderEgressPolicy(): PolicyLoadResult {
  let filePath: string;
  try {
    filePath = policyPath();
  } catch (error) {
    cachedPolicyPath = null;
    cachedResult = {
      status: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
    return cachedResult;
  }
  if (cachedResult && cachedPolicyPath === filePath) return cachedResult;
  cachedPolicyPath = filePath;

  if (!safeExistsSync(filePath)) {
    cachedResult = { status: 'missing' };
    return cachedResult;
  }
  try {
    cachedResult = { status: 'ok', policy: policyCatalog.load() };
    return cachedResult;
  } catch (err) {
    cachedResult = {
      status: 'invalid',
      reason: err instanceof Error ? err.message : String(err),
    };
    return cachedResult;
  }
}

export function loadProviderEgressPolicy(): PolicyLoadResult {
  const shipped = loadShippedProviderEgressPolicy();
  if (shipped.status !== 'ok') return shipped;
  // Managed third-party installs (provider-managed-install.ts) overlay the
  // shipped policy: approved, valid declarations add providers the shipped
  // file does not know. The overlay is applied per call — never folded into
  // the cached catalog — so a declaration applied after the first load is
  // honored immediately. Managed ids can never shadow a shipped id — the
  // store and the governance facade both refuse it, and the merge skips any
  // that got in anyway. Contract claims (training_use) never come through
  // this path: a managed declaration contributes egress class + endpoint
  // domains only, and training_use reads as 'unknown' until a custody
  // attestation says otherwise. A tenant-bound process sees no managed
  // declarations — the store refuses the read — so tenant material cannot
  // ride on them.
  const managed = listManagedProviderDeclarations();
  const declarations = Object.entries(managed.declarations);
  // An unreadable/corrupt store degrades to shipped-only — fail closed for
  // callers — but the cause should be discoverable in diagnostics. The
  // tenant-scope refusal is the designed path, not an anomaly (an
  // unresolvable identity is treated as bound here).
  let tenantBound = true;
  try {
    tenantBound = Boolean(resolveIdentityContext().tenantSlug?.trim());
  } catch {
    tenantBound = true;
  }
  if (managed.error && !tenantBound) {
    logger.debug(`managed provider installs ignored — ${managed.error}`);
  }
  if (declarations.length === 0) return shipped;
  const providers = { ...shipped.policy.providers };
  for (const [id, declaration] of declarations) {
    if (Object.hasOwn(providers, id)) continue;
    providers[id] = {
      egress: declaration.egress,
      ...(declaration.endpoint_domains?.length
        ? { endpoint_domains: declaration.endpoint_domains }
        : {}),
    };
  }
  return { status: 'ok', policy: { ...shipped.policy, providers } };
}

export interface ProviderEgressCheckInput {
  /** Provider id, e.g. 'claude' | 'codex' | 'agy' | 'gemini' | 'copilot'. */
  provider: string;
  /** Highest data tier represented in the payload about to be handed to `provider`. */
  dataTier: TierLevel;
  /**
   * Tenant profile upper bound; it can only narrow global policy. When an
   * active identity already has a tenant scope, this value must match it.
   */
  tenant_slug?: string;
  /**
   * Who is accountable for the payload (custody-owner.ts). Derived when
   * omitted: tenant (requested or active) → tenant, personal tier without a
   * tenant → person, otherwise system. An explicit value may only agree with
   * the tenant; a contradiction denies.
   */
  custody?: CustodyOwner;
  /** Alternate repository root used by hermetic tenant registries. */
  tenant_registry_root_dir?: string;
}

/**
 * Deliberately a single shape (`reason` optional) rather than a
 * `{allowed:true}|{allowed:false,reason}` discriminated union: this repo's
 * root `tsconfig.json` runs with `strictNullChecks: false`, under which TS's
 * control-flow narrowing on a boolean-literal discriminant does not apply
 * (confirmed empirically; `tier-guard.ts`'s analogous `allowed`-shaped
 * results use the same single-shape convention for the same reason).
 */
export interface ProviderEgressCheckResult {
  allowed: boolean;
  reason?: string;
}

const DENY_PREFIX = '[PROVIDER_EGRESS_DENIED]';

function deny(reason: string): ProviderEgressCheckResult {
  return { allowed: false, reason };
}

/**
 * The log line and deduplicated ops alert of a denial `checkProviderEgress`
 * raises, with the caller's own `reason`. For a caller that evaluated the
 * gate already and must keep the gate's reason (which can name the tenant)
 * out of its process output — prompt-time recall into a host session, whose
 * hook stderr the host may show. The alert itself never carries the tenant.
 */
export function alertProviderEgressDenial(
  input: ProviderEgressCheckInput,
  reason: string
): { allowed: false; reason: string } {
  return denyAndAlert(input, reason);
}

function denyAndAlert(
  input: ProviderEgressCheckInput,
  reason: string
): { allowed: false; reason: string } {
  const fullReason = `${DENY_PREFIX} ${reason}`;
  logger.warn(
    `blocked ${input.dataTier} material from reaching provider='${input.provider || '(unknown)'}': ${reason}`
  );
  try {
    sendOpsAlert({
      severity: 'warning',
      title: `Provider egress denied: ${input.provider || '(unknown)'} / ${input.dataTier}`,
      context: { provider: input.provider, data_tier: input.dataTier },
      recommendation:
        'If this provider should receive this tier, add it to provider-egress-policy.json' +
        ' (tier_policy.<tier>.approved_providers), record a provider attestation for the custody owner with ' +
        "'pnpm onboarding llm attest --tenant <slug> --request-approval' (tenant material; or 'pnpm tenant attest-provider') or " +
        "'pnpm onboarding llm attest --custody system|person --request-approval' (material without a tenant) — training_use none needs a human approval — or mark it 'local-only' if it truly never leaves this machine.",
      dedupe_key: `provider-egress-denied:${input.provider || 'unknown'}:${input.dataTier}`,
    });
  } catch (err) {
    // Ops-alert delivery must never turn an already-denied check into a thrown error.
    logger.warn(
      `ops-alert emission failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return { allowed: false, reason: fullReason };
}

/**
 * Tier x egress gate. Pure with respect to control flow (never throws);
 * emits a log line + ops-alert on every denial as a side effect so denials
 * are observable without every call site re-implementing that (XP-03
 * acceptance criterion 3).
 */
export type TenantProviderAttestationStatus = 'valid' | 'expired' | 'absent';

export interface ResolvedTenantProviderAttestation {
  status: TenantProviderAttestationStatus;
  training_use: 'none' | 'used' | 'unknown';
  /** The custody owner's declared egress class for this provider, when attested. */
  egress?: 'local-only';
  expires_at?: string;
}

type TenantPolicyInput = Pick<
  ReturnType<typeof resolveTenant>['profile'],
  'allowed_reasoning_backends' | 'provider_attestations'
>;

/** Default lifetime of an attestation when the policy declares none. */
export const DEFAULT_ATTESTATION_TTL_DAYS = 180;

/**
 * Resolve a tenant's provider attestation, honouring its expiry.
 *
 * An attestation is a statement about a purchased plan, and plans get
 * downgraded, migrated and re-negotiated without anyone touching this
 * repository. A claim nobody re-verifies is not evidence, so it expires and
 * the gate falls back to `unknown` — which fails closed.
 */
export function resolveTenantProviderAttestation(input: {
  profile?: {
    provider_attestations?: Record<
      string,
      {
        training_use: 'none' | 'used' | 'unknown';
        egress?: 'local-only';
        attested_at: string;
        expires_at?: string;
      }
    >;
  };
  provider: string;
  ttlDays?: number;
  now?: Date;
}): ResolvedTenantProviderAttestation {
  const attestation = input.profile?.provider_attestations?.[input.provider];
  if (!attestation) return { status: 'absent', training_use: 'unknown' };

  const now = input.now ?? new Date();
  const ttlDays =
    typeof input.ttlDays === 'number' && input.ttlDays > 0
      ? input.ttlDays
      : DEFAULT_ATTESTATION_TTL_DAYS;
  let expiresAt: Date | null = null;
  if (attestation.expires_at) {
    const parsed = new Date(attestation.expires_at);
    if (Number.isNaN(parsed.getTime())) {
      // An explicit expiry that cannot be parsed is not evidence. Do not
      // silently replace it with the default TTL and extend a malformed claim.
      return { status: 'expired', training_use: 'unknown' };
    }
    expiresAt = parsed;
  }
  if (!expiresAt) {
    const attestedAt = new Date(attestation.attested_at);
    if (Number.isNaN(attestedAt.getTime())) {
      // An attestation we cannot date cannot be trusted to still hold.
      return { status: 'expired', training_use: 'unknown' };
    }
    expiresAt = new Date(attestedAt.getTime() + ttlDays * 24 * 60 * 60 * 1000);
  }
  if (expiresAt.getTime() <= now.getTime()) {
    return { status: 'expired', training_use: 'unknown', expires_at: expiresAt.toISOString() };
  }
  return {
    status: 'valid',
    training_use: attestation.training_use,
    ...(attestation.egress === 'local-only' ? { egress: 'local-only' as const } : {}),
    expires_at: expiresAt.toISOString(),
  };
}

/**
 * Read a tenant profile as policy input to this gate.
 *
 * Tenant profiles are durable authority and live on the personal tier, which
 * an ordinary worker persona cannot read. Without this the gate would fail to
 * resolve the tenant on every tenant-scoped call and deny it — safe, but it
 * also means the tenant's `allowed_reasoning_backends` and its provider
 * attestations would never be consulted at runtime, which makes both inert.
 *
 * The elevation is narrow on purpose: it covers one synchronous read, the
 * gate extracts only what it needs to decide, and it returns allow/deny to
 * the caller — never the profile. The tenant-bound registry reader can read
 * exactly this profile and cannot modify attestations or other tenant data.
 */
function readTenantProfileAsPolicyInput(
  slug: string,
  provider: string,
  rootDir?: string
): TenantPolicyInput {
  const profile = withStoreGrant(
    'workspace_tenant_registry_reader',
    () => resolveTenant(slug, { ...(rootDir ? { rootDir } : {}) }),
    { tenantSlug: slug }
  ).profile;
  // Keep the policy seam narrow: the gate needs the tenant allowlist and the
  // one provider's attestation, not a capability to hand the whole profile to
  // a caller or downstream reasoning path.
  return {
    ...(profile.allowed_reasoning_backends
      ? { allowed_reasoning_backends: [...profile.allowed_reasoning_backends] }
      : {}),
    ...(profile.provider_attestations?.[provider]
      ? { provider_attestations: { [provider]: profile.provider_attestations[provider] } }
      : {}),
  };
}

export interface TenantProviderAttestationLookup extends ResolvedTenantProviderAttestation {
  /** Set when the lookup itself could not be completed; treat as absent. */
  error?: string;
}

/** Tenant arm of {@link lookupCustodyProviderAttestation}. */
function lookupTenantAttestation(input: {
  tenant_slug: string;
  provider: string;
  tenant_registry_root_dir?: string;
}): TenantProviderAttestationLookup {
  const requestedTenantSlug = input.tenant_slug?.trim();
  const provider = String(input.provider || '').trim();
  if (!requestedTenantSlug || !provider) {
    return {
      status: 'absent',
      training_use: 'unknown',
      error: 'tenant_slug and provider are both required',
    };
  }
  let activeTenantSlug: string | undefined;
  try {
    activeTenantSlug = resolveIdentityContext().tenantSlug?.trim();
  } catch (error) {
    return {
      status: 'absent',
      training_use: 'unknown',
      error: `active tenant scope could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (activeTenantSlug && requestedTenantSlug !== activeTenantSlug) {
    return {
      status: 'absent',
      training_use: 'unknown',
      error: `tenant '${requestedTenantSlug}' conflicts with the active tenant scope '${activeTenantSlug}'.`,
    };
  }
  let profile: TenantPolicyInput;
  try {
    profile = readTenantProfileAsPolicyInput(
      requestedTenantSlug,
      provider,
      input.tenant_registry_root_dir
    );
  } catch (error) {
    return {
      status: 'absent',
      training_use: 'unknown',
      error: `tenant '${requestedTenantSlug}' could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const loaded = loadProviderEgressPolicy();
  return resolveTenantProviderAttestation({
    profile,
    provider,
    ttlDays: loaded.status === 'ok' ? loaded.policy.attestation_ttl_days : undefined,
  });
}

/** System / person attestation as policy input, read through the governed store reader. */
function readNonTenantAttestationAsPolicyInput(
  custody: NonTenantCustodyOwner,
  provider: string
): { profile?: TenantPolicyInput; error?: string } {
  const read = readCustodyProviderAttestationEntry(custody, provider);
  if (read.error) return { error: read.error };
  if (!read.entry) return {};
  const { training_use, attested_at, expires_at, egress } = read.entry;
  // A person record is the person's consent only when that person decided it
  // (decided 2026-11-05); one decided by anyone else is kept but not read.
  const consentGap =
    training_use === 'none'
      ? personCustodyConsentGap(custody, read.entry.approval?.approved_by)
      : undefined;
  if (consentGap) {
    return {
      error: `${custodySubject(custody)} attestation for '${provider}' is not the person's consent: ${consentGap}; re-record it with '${custodyAttestationRequestCommand(custody, provider)}' decided by the person`,
    };
  }
  return {
    profile: {
      provider_attestations: {
        [provider]: {
          training_use,
          attested_at,
          // A person's record is consent, never installation evidence — strip
          // a hand-written egress claim here so no profile can carry it.
          ...(custody.kind !== 'person' && egress === 'local-only' ? { egress } : {}),
          ...(expires_at ? { expires_at } : {}),
        },
      },
    },
  };
}

/**
 * Resolve the provider attestation that applies to one custody owner
 * (custody-owner.ts) through the same governed path `checkProviderEgress`
 * uses, honouring the policy TTL. Never throws and never returns the
 * underlying profile or store: a lookup that cannot complete reports `absent`
 * with an `error`, which callers must treat as "no attestation" (fail closed).
 *
 * - tenant → the tenant profile (tenant-scope conflict check, narrow
 *   policy-input read);
 * - system / person → the custody attestation store
 *   (custody-provider-attestation-store.ts), which refuses a tenant-bound
 *   caller and any `none` claim without its approval basis.
 *
 * Exists so the reasoning-send gate (`reasoning-egress-scope.ts`) can explain
 * a denial with the same attestation the delegation gate decided on.
 */
export function lookupCustodyProviderAttestation(input: {
  custody: CustodyOwner;
  provider: string;
  tenant_registry_root_dir?: string;
}): TenantProviderAttestationLookup {
  const custody = input.custody;
  if (custody !== undefined && isTenantCustody(custody)) {
    return lookupTenantAttestation({
      tenant_slug: custody.tenant_slug,
      provider: input.provider,
      ...(input.tenant_registry_root_dir
        ? { tenant_registry_root_dir: input.tenant_registry_root_dir }
        : {}),
    });
  }
  if (custody?.kind !== 'system' && custody?.kind !== 'person') {
    return { status: 'absent', training_use: 'unknown', error: 'custody owner is required' };
  }
  const provider = String(input.provider || '').trim();
  if (!provider) {
    return { status: 'absent', training_use: 'unknown', error: 'provider is required' };
  }
  const read = readNonTenantAttestationAsPolicyInput(custody, provider);
  if (read.error) return { status: 'absent', training_use: 'unknown', error: read.error };
  const loaded = loadProviderEgressPolicy();
  return resolveTenantProviderAttestation({
    profile: read.profile,
    provider,
    ttlDays: loaded.status === 'ok' ? loaded.policy.attestation_ttl_days : undefined,
  });
}

/**
 * Resolve one tenant's attestation for one provider. Kept for existing
 * callers; equivalent to {@link lookupCustodyProviderAttestation} with tenant
 * custody.
 */
export function lookupTenantProviderAttestation(input: {
  tenant_slug: string;
  provider: string;
  tenant_registry_root_dir?: string;
}): TenantProviderAttestationLookup {
  return lookupCustodyProviderAttestation({
    custody: { kind: 'tenant', tenant_slug: input.tenant_slug },
    provider: input.provider,
    ...(input.tenant_registry_root_dir
      ? { tenant_registry_root_dir: input.tenant_registry_root_dir }
      : {}),
  });
}

export interface ResolvedProviderEgressCustody {
  /** The custody owner the gate decides for (absent when `error` is set). */
  custody?: CustodyOwner;
  /** Effective tenant: the requested one, else the active tenant scope. */
  tenant_slug?: string;
  /** Why the custody could not be resolved; the gate denies. */
  error?: string;
}

/**
 * The custody owner `evaluateProviderEgress` decides for, from the requested
 * tenant, the active tenant scope, the data tier and an optional explicit
 * custody declaration. Exported so the reasoning-send gate explains its
 * denials with exactly the custody the evaluator used.
 */
export function resolveProviderEgressCustody(input: {
  dataTier: TierLevel;
  tenant_slug?: string;
  custody?: CustodyOwner;
}): ResolvedProviderEgressCustody {
  const requestedTenantSlug = input.tenant_slug?.trim() || undefined;
  let activeTenantSlug: string | undefined;
  try {
    activeTenantSlug = resolveIdentityContext().tenantSlug?.trim() || undefined;
  } catch (error) {
    return {
      error: `active tenant scope could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (requestedTenantSlug && activeTenantSlug && requestedTenantSlug !== activeTenantSlug) {
    return {
      error: `tenant '${requestedTenantSlug}' conflicts with the active tenant scope '${activeTenantSlug}'.`,
    };
  }
  const tenantSlug = requestedTenantSlug || activeTenantSlug;
  try {
    const custody = deriveCustodyOwner({
      tier: input.dataTier,
      ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
      ...(input.custody ? { custody: input.custody } : {}),
    });
    return { custody, ...(tenantSlug ? { tenant_slug: tenantSlug } : {}) };
  } catch (error) {
    if (error instanceof CustodyOwnerConflictError) return { error: error.message };
    return { error: `custody could not be resolved: ${String(error)}` };
  }
}

/**
 * The command that opens the approval-mediated attestation for a custody
 * owner — the next step every denial names. Tenant material points at
 * `--tenant <slug>`; material without a tenant at `--custody system|person`.
 */
export function custodyAttestationRequestCommand(custody: CustodyOwner, provider = '<id>'): string {
  const target = isTenantCustody(custody)
    ? `--tenant ${custody.tenant_slug}`
    : `--custody ${custody.kind}`;
  return `pnpm onboarding llm attest ${target} --provider ${provider} --training-use none --plan <plan> --basis <url|ref> --attested-by <who> --request-approval`;
}

/** How a denial names the custody owner (tenant wording kept from before P1). */
function custodySubject(custody: CustodyOwner): string {
  if (isTenantCustody(custody)) return `tenant '${custody.tenant_slug}'`;
  if (isPersonCustody(custody)) return `person custody (${custodyOwnerLabel(custody)})`;
  return 'the installation (system custody)';
}

/**
 * Side-effect-free evaluation of the tier x egress rule. A denial carries the
 * bare reason (no prefix) and emits no log line or ops-alert, so planning
 * views (`describeProviderTierAvailability`) can ask "would this be allowed?"
 * for every provider without raising an alert per hypothetical denial.
 * Exported so the reasoning-send gate (`reasoning-egress-scope.ts`) decides
 * with this exact rule instead of a parallel copy that could drift.
 */
export type EvaluatedProviderEgress = ProviderEgressCheckResult & {
  /** Which rule allowed it (set only when allowed). */
  basis?: ProviderTierUsableBasis;
};

export function evaluateProviderEgress(input: ProviderEgressCheckInput): EvaluatedProviderEgress {
  const provider = String(input.provider || '').trim();
  const dataTier = input.dataTier;

  // Public always fails open, independent of policy file health — a broken
  // or absent policy must never block ordinary public-tier work.
  if (dataTier === 'public') return { allowed: true, basis: 'public' };

  if (!provider) {
    return deny(`no provider identified for a ${dataTier} payload; fail-closed.`);
  }

  const resolved = resolveProviderEgressCustody({
    dataTier,
    ...(input.tenant_slug ? { tenant_slug: input.tenant_slug } : {}),
    ...(input.custody ? { custody: input.custody } : {}),
  });
  if (resolved.error || !resolved.custody) {
    return deny(resolved.error || 'custody owner could not be resolved; fail-closed.');
  }
  const custody = resolved.custody;
  const tenantSlug = resolved.tenant_slug;
  let attestationInput: TenantPolicyInput | undefined;
  if (isTenantCustody(custody)) {
    try {
      const policyInput = readTenantProfileAsPolicyInput(
        custody.tenant_slug,
        provider,
        input.tenant_registry_root_dir
      );
      attestationInput = policyInput;
      const allowed = policyInput.allowed_reasoning_backends;
      if (allowed?.length && !allowed.includes(provider)) {
        return deny(`tenant '${custody.tenant_slug}' does not allow provider '${provider}'.`);
      }
    } catch (error) {
      return deny(
        `tenant '${custody.tenant_slug}' could not be resolved: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } else {
    // An unreadable or invalid system/person record is no attestation: the
    // policy bases below still apply, and nothing opens on a broken claim.
    const read = readNonTenantAttestationAsPolicyInput(custody, provider);
    if (read.error) logger.debug(`custody attestation ignored — ${read.error}`);
    attestationInput = read.profile;
  }

  const loaded = loadProviderEgressPolicy();
  if (loaded.status === 'missing') {
    return deny(
      `provider-egress-policy.json not found; ${dataTier} egress fails closed until it is provisioned.`
    );
  }
  if (loaded.status === 'invalid') {
    return deny(
      `provider-egress-policy.json is invalid (${loaded.reason}); ${dataTier} egress fails closed until it is repaired.`
    );
  }

  const { policy } = loaded;
  // Confidential and personal ask the same question — is this material used to
  // train the model? — because that is the harm both are protecting against.
  // Personal is not held to "never leaves the machine": personal work has real
  // uses that need a model (trip research, say), and a rule that forbids them
  // is a rule that gets worked around.
  const declaration = policy.providers[provider];
  const exceptions =
    dataTier === 'confidential'
      ? policy.tier_policy.confidential.approved_providers
      : policy.tier_policy.personal.approved_providers;
  // The custody owner's own attestation (tenant profile, or the system /
  // person store) wins over the repository default: it is the one that knows
  // which plan was actually purchased. The shipped policy deliberately
  // declares every provider `unknown`, because contracts differ per
  // installation and this file is public.
  const attestation = resolveTenantProviderAttestation({
    profile: attestationInput,
    provider,
    ttlDays: policy.attestation_ttl_days,
  });
  // Local inference never leaves the machine, so training use cannot apply —
  // either the policy declares it so, or the installation attested it under
  // approval (`attest --egress local-only` under system custody; a person's
  // record cannot carry the claim — consent is not installation evidence).
  const attestedLocalOnly = (() => {
    // The egress claim is honored on the system / tenant custody owner's own
    // attestation. A person's record may never carry it — their consent is
    // not installation evidence — so a hand-written `egress` field on a person
    // entry is ignored here.
    if (custody.kind !== 'person' && attestation.egress === 'local-only') return true;
    if (custody.kind !== 'person') return false;
    // Person custody reads the installation's claim the same way its consent
    // reads the installation's training_use evidence (noTrainingEvidenceGap).
    const system = resolveTenantProviderAttestation({
      profile: readNonTenantAttestationAsPolicyInput({ kind: 'system' }, provider).profile,
      provider,
      ttlDays: policy.attestation_ttl_days,
    });
    return system.status === 'valid' && system.egress === 'local-only';
  })();
  if (declaration?.egress === 'local-only' || attestedLocalOnly)
    return { allowed: true, basis: 'local-only' };
  // Person custody (decided 2026-11-05, option C): the person's attestation
  // is their consent, not evidence that the provider does not train. It opens
  // egress only together with that evidence — the installation's own
  // training_use none attestation, or a policy declaration of none.
  let personEvidenceGap = '';
  if (
    attestation.status === 'valid' &&
    attestation.training_use === 'none' &&
    (declaration || exceptions.includes(provider))
  ) {
    if (custody.kind !== 'person') return { allowed: true, basis: `${custody.kind}-attestation` };
    const evidenceGap = noTrainingEvidenceGap(provider, declaration, policy.attestation_ttl_days);
    if (!evidenceGap) return { allowed: true, basis: 'person-attestation' };
    personEvidenceGap = `${custodySubject(custody)} consents to '${provider}', but its consent is not evidence that the provider does not train and ${evidenceGap} (record it with '${custodyAttestationRequestCommand({ kind: 'system' }, provider)}'); `;
  }
  if (attestation.status === 'expired') {
    return deny(
      isTenantCustody(custody)
        ? `'${provider}' attestation for tenant '${tenantSlug}' expired on ${attestation.expires_at}; re-verify the plan's training-use terms before sending ${dataTier} material.`
        : `'${provider}' attestation for ${custodySubject(custody)} expired on ${attestation.expires_at}; re-verify the plan's training-use terms before sending ${dataTier} material.`
    );
  }
  if (attestation.status === 'valid' && attestation.training_use !== 'none') {
    return deny(
      `${isTenantCustody(custody) ? `tenant '${tenantSlug}'` : custodySubject(custody)} attests training_use '${attestation.training_use}' for '${provider}'.`
    );
  }

  if (declaration?.training_use === 'none')
    return { allowed: true, basis: 'policy-training-use-none' };
  // An operator may still allow a provider whose terms are not declared. That
  // is an exception, named as one in reports rather than reading like a
  // derived approval.
  if (exceptions.includes(provider))
    return { allowed: true, basis: 'approved-providers-exception' };

  if (!declaration) {
    return deny(
      `${personEvidenceGap}'${provider}' is not declared in provider-egress-policy.json; a tenant attestation alone cannot establish its egress identity.`
    );
  }

  const trainingUse = declaration.training_use ?? 'unknown';
  return deny(
    `${personEvidenceGap}'${provider}' has training_use '${trainingUse}'; ${dataTier} material may only go to a provider attested 'none' (or an explicit approved_providers exception).`
  );
}

/**
 * Why nothing shows that `provider` does not train, else '' — the evidence a
 * person's consent needs: a policy declaration `training_use: none`, or the
 * installation's valid (unexpired) system attestation of `none`. An
 * approved_providers exception is never that evidence. Exported for the
 * reasoning-send gate's public-material arm; a policy that cannot be loaded
 * leaves only the system attestation.
 */
export function personConsentNoTrainingEvidenceGap(provider: string): string {
  const loaded = loadProviderEgressPolicy();
  return loaded.status === 'ok'
    ? noTrainingEvidenceGap(
        provider,
        loaded.policy.providers[provider],
        loaded.policy.attestation_ttl_days
      )
    : noTrainingEvidenceGap(provider, undefined, undefined);
}

function noTrainingEvidenceGap(
  provider: string,
  declaration: ProviderEgressPolicyFile['providers'][string] | undefined,
  ttlDays: number | undefined
): string {
  if (declaration?.training_use === 'none' || declaration?.egress === 'local-only') return '';
  const read = readNonTenantAttestationAsPolicyInput({ kind: 'system' }, provider);
  if (read.error)
    return `the installation (system custody) attestation could not be read: ${read.error}`;
  const system = resolveTenantProviderAttestation({ profile: read.profile, provider, ttlDays });
  // local-only is the stronger claim: nothing sent, so nothing trained on.
  if (
    system.status === 'valid' &&
    (system.training_use === 'none' || system.egress === 'local-only')
  )
    return '';
  return system.status === 'expired'
    ? `the installation (system custody) attestation for '${provider}' expired on ${system.expires_at}`
    : system.status === 'valid'
      ? `the installation (system custody) attests training_use '${system.training_use}' for '${provider}'`
      : `the installation (system custody) has no training_use none attestation for '${provider}' and the policy does not declare one`;
}

export function checkProviderEgress(input: ProviderEgressCheckInput): ProviderEgressCheckResult {
  const result = evaluateProviderEgress(input);
  if (result.allowed) return { allowed: true };
  return denyAndAlert(input, result.reason || 'provider egress denied');
}

export type ProviderTierUsableBasis =
  | 'public'
  | 'local-only'
  | 'policy-training-use-none'
  | 'approved-providers-exception'
  | 'tenant-attestation'
  | 'system-attestation'
  | 'person-attestation';

export interface ProviderTierAvailability {
  tier: TierLevel;
  /** Providers allowed for this tier, with the rule that allowed each one. */
  usable: Array<{ provider: string; basis: ProviderTierUsableBasis }>;
  /** Providers denied for this tier, with the gate's reason. */
  denied: Array<{ provider: string; reason: string }>;
  /** One-line consequence for the operator (what LLM work this tier can do). */
  note: string;
}

export interface ProviderTierAvailabilityReport {
  /** The tenant whose attestations were applied (argument, else the ambient scope). */
  tenant_slug?: string;
  tenant_source: 'argument' | 'ambient' | 'none';
  policy_status: PolicyLoadResult['status'];
  tiers: ProviderTierAvailability[];
}

const AVAILABILITY_TIERS: TierLevel[] = [...KNOWLEDGE_TIERS];

/**
 * Per data tier, which declared providers may receive material of that tier
 * for this tenant — the same rule `checkProviderEgress` enforces (including
 * which rule allowed it, or why it denied), evaluated without alerts, so
 * onboarding and `tenant:activation plan` can show the operator the
 * consequence of the current attestations before any work runs.
 */
export function describeProviderTierAvailability(
  input: { tenant_slug?: string; tenant_registry_root_dir?: string } = {}
): ProviderTierAvailabilityReport {
  const loaded = loadProviderEgressPolicy();
  const policy = loaded.status === 'ok' ? loaded.policy : undefined;
  const providers = policy ? Object.keys(policy.providers).sort() : [];
  const requested = input.tenant_slug?.trim() || undefined;
  let ambient: string | undefined;
  try {
    ambient = resolveIdentityContext().tenantSlug?.trim() || undefined;
  } catch {
    ambient = undefined;
  }
  const tenantSlug = requested || ambient;
  const tenantSource: ProviderTierAvailabilityReport['tenant_source'] = requested
    ? 'argument'
    : ambient
      ? 'ambient'
      : 'none';
  const tiers = AVAILABILITY_TIERS.map((tier): ProviderTierAvailability => {
    const usable: ProviderTierAvailability['usable'] = [];
    const denied: ProviderTierAvailability['denied'] = [];
    for (const provider of providers) {
      const result = evaluateProviderEgress({
        provider,
        dataTier: tier,
        ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
        ...(input.tenant_registry_root_dir
          ? { tenant_registry_root_dir: input.tenant_registry_root_dir }
          : {}),
      });
      if (result.allowed) usable.push({ provider, basis: result.basis ?? 'public' });
      else denied.push({ provider, reason: result.reason || 'denied' });
    }
    const names = usable.map((entry) => entry.provider).join(', ');
    const external = usable.filter((entry) => entry.basis !== 'local-only');
    const enableHint = tenantSlug
      ? `attest a provider with 'pnpm onboarding llm attest --tenant ${tenantSlug} --provider <id> --training-use none ...' to enable it`
      : `attest a provider for material without a tenant with '${custodyAttestationRequestCommand({
          kind: tier === 'personal' ? 'person' : 'system',
        })}' (or bind a tenant) to enable it`;
    let note: string;
    if (tier === 'public') {
      note = usable.length > 0 ? `public: ${names}` : 'public: no provider declared';
    } else if (usable.length === 0) {
      note = `${tier}: none — LLM work on ${tier} material (e.g. mission distillation) is denied; ${enableHint}`;
    } else if (external.length === 0) {
      note = `${tier}: local-only (${names}) — no external provider is usable for ${tier} material; ${enableHint}`;
    } else {
      note = `${tier}: ${names}`;
    }
    return { tier, usable, denied, note };
  });
  return {
    ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
    tenant_source: tenantSource,
    policy_status: loaded.status,
    tiers,
  };
}

export class ProviderEgressDeniedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ProviderEgressDeniedError';
  }
}

/** Throwing variant of `checkProviderEgress`, for call sites that want to abort rather than branch. */
export function assertProviderEgress(input: ProviderEgressCheckInput): void {
  const result = checkProviderEgress(input);
  if (!result.allowed) {
    throw new ProviderEgressDeniedError(result.reason || 'provider egress denied');
  }
}

/**
 * Highest tier represented across a set of knowledge/hint paths, using the
 * existing path-prefix taxonomy in `tier-guard.ts` (`detectTier` +
 * `TIERS` weight map: personal=4 > confidential=3 > public=1) rather than a
 * second implementation of the same rule. Used by call sites that only know
 * *which files* were delivered (KP-02: background-review-runner.ts,
 * adf-repair-agent.ts), not a mission's declared tier.
 */
export function highestTierForPaths(paths: string[]): TierLevel {
  let highest: TierLevel = 'public';
  for (const p of paths) {
    const tier = detectTier(p);
    if (TIERS[tier] > TIERS[highest]) highest = tier;
  }
  return highest;
}

/**
 * Map a reasoning mode, runtime backend name, or provider id to the provider
 * id known to the egress policy, when possible.
 *
 * RS-01: the mapping is the descriptor's `egress_provider_id`
 * (`reasoning-providers/*.json`); `aliases` cover runtime backend names such
 * as `shell-claude-cli` / `copilot-acp`. A provider without a declared
 * egress id resolves to `undefined`, which callers treat as unknown (deny).
 */
export function providerIdForReasoningIdentifier(
  identifier: string | undefined | null
): string | undefined {
  if (!identifier) return undefined;
  return resolveReasoningProviderDescriptor(identifier)?.egress_provider_id;
}
