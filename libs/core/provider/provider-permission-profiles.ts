import { getSubagentCapabilityProfile } from '../workforce/subagent-capability-profiles.js';
import { resolveTaskProviderEnvironment } from '../foundation/credential-binding.js';
import { credentialExecutionIdentity } from '../foundation/credential-binding.js';
import {
  PROVIDER_CREDENTIAL_RELAY_ENV_VAR,
  buildProxyPassthroughEnv,
  isProviderCredentialRelayEnabled,
} from '../foundation/env.js';
import { assertIsolatedProviderHome } from './provider-auth-home.js';
import {
  providerTenantIsolationForProvider,
  providerTenantIsolationSpecs,
} from './provider-tenant-isolation.js';
import {
  listCliReasoningProviderDescriptors,
  resolveReasoningProviderDescriptor,
} from '../reasoning/reasoning-provider-registry.js';
import {
  getActiveSandboxPolicy,
  requireSandboxEnforcement,
  resolveSandboxPolicy,
  type SandboxPolicy,
} from '../shell/sandbox-policy.js';

/**
 * Provider-neutral permission projection + child-process env minimization
 * (XP-02, see docs/developer/improvement-plans-2026-07/
 * CROSS_PROVIDER_EXECUTION_PLAN_2026-07-25.ja.md §XP-02).
 *
 * KD-05's capability tiers (`subagent-capability-profiles.ts`) are the
 * provider-neutral source of truth for "what may this delegation do."
 * This module is the single place that projects each tier onto the
 * provider-specific permission mechanism each CLI actually understands
 * (claude = tool allow/deny + permission-mode flags, codex = sandbox mode,
 * agy = sandbox flag, grok = permission-mode / always-approve) — so
 * "explorer is read-only" is a structural guarantee instead of something
 * every backend has to remember to encode on its own.
 *
 * Registration ceremony: to declare a profile × provider permission
 * mapping, declare it in the provider descriptor's `cli.permission_profiles`
 * (`knowledge/product/governance/reasoning-providers/*.json`).
 * Undefined combinations fail closed: {@link resolveProviderPermissionArgs}
 * returns a typed {@link ProviderPermissionRefusal} rather than throwing or
 * silently granting full access.
 *
 * Scope note: this module is the declarative SSoT for the mapping and is
 * consumed by {@link buildProviderChildEnv} for env minimization, and (XP-02
 * follow-up) by shell-claude-cli-backend.ts / codex-cli-query.ts /
 * agy-cli-backend.ts / shell-grok-cli-backend.ts, each of which accepts an
 * optional KD-05 profile on its invocation path and calls
 * `resolveProviderPermissionArgs` to project it onto that provider's CLI
 * argv (e.g. agy's previously-unconditional
 * `--dangerously-skip-permissions` is now only used when no profile is
 * given — see each backend's `resolvePermissionArgs` helper).
 */

export type ProviderId =
  'claude' | 'codex' | 'agy' | 'grok' | 'gemini' | 'cursor' | 'opencode' | 'devin';

/**
 * Advisory permission tiers in strictest-first order. `planner` is the
 * no-exec/no-read invariant; `analyst` is the honest weaker tier for CLI
 * backends that cannot guarantee no-exec but can enforce read-only +
 * no-network (verified: codex `--sandbox read-only` blocks writes and DNS
 * egress for model-spawned commands). Callers try profiles in this order so
 * the strictest tier any failover candidate can honestly serve wins.
 */
export const ADVISORY_PERMISSION_PROFILES = ['planner', 'analyst'] as const;
export type AdvisoryPermissionProfile = (typeof ADVISORY_PERMISSION_PROFILES)[number];

export function isAdvisoryPermissionProfile(name: unknown): name is AdvisoryPermissionProfile {
  return name === 'planner' || name === 'analyst';
}

/** An advisory-permission refusal worth trying a weaker advisory tier for. */
export function isAdvisoryDenialError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes('[ADVISORY_BACKEND_DENIED]') ||
    /permission profile "(?:planner|analyst)" refused/i.test(error.message)
  );
}

/**
 * Governed adapter identifiers an advisory caller must evaluate, in the order
 * a failover chain would try them. A failover backend exposes every candidate
 * through `advisoryCandidateNames`; a plain backend contributes its own name;
 * an unnamed injected port (explicit host / test seam) contributes nothing —
 * nothing governed to check.
 */
export function advisoryCandidateIdentifiers(backend: {
  name?: string;
  advisoryCandidateNames?: () => string[];
}): string[] {
  const names = backend.advisoryCandidateNames?.();
  if (names?.length) return names;
  return backend.name ? [backend.name] : [];
}

/** Deduped union of {@link advisoryCandidateIdentifiers} across routed backends. */
export function unionAdvisoryCandidateIdentifiers(
  backends: readonly { name?: string; advisoryCandidateNames?: () => string[] }[]
): string[] {
  return [...new Set(backends.flatMap((backend) => advisoryCandidateIdentifiers(backend)))];
}

/**
 * Whether at least one candidate identifier can honestly project `profile`.
 * Evaluated per profile so the strictest advisory tier any candidate serves
 * wins — a planner-refused primary never masks a planner-capable secondary.
 *
 * Unknown or non-CLI identifiers count as admitted (same lenient stance as
 * {@link providerCanProjectProfile}: selection-time filtering must not drop
 * a candidate over a registry gap — delegation-time adapter enforcement is
 * authoritative anyway). Only an explicit governed cell (refused or missing)
 * excludes a candidate here.
 */
export function anyCandidateAdmitsAdvisoryProfile(
  identifiers: readonly string[],
  profile: AdvisoryPermissionProfile
): boolean {
  return identifiers.some((identifier) => {
    const descriptor = resolveCliProviderDescriptorOrNull(identifier);
    if (!descriptor) return true;
    try {
      assertAdvisoryBackendPermission(identifier, { advisory: true, profile });
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Backend-object variant of {@link assertAdvisoryBackendPermission}: evaluates
 * every candidate the backend could serve (failover-aware) instead of only the
 * exposed head name. Throws only when no candidate can honestly project the
 * requested advisory tier — callers may then try a weaker advisory profile.
 */
export function assertAdvisoryBackendPermissionForBackend(
  backend: { name?: string; advisoryCandidateNames?: () => string[] },
  options?: { advisory?: boolean; profile?: string }
): void {
  if (!options?.advisory) return;
  const identifiers = advisoryCandidateIdentifiers(backend);
  if (!identifiers.length) return;
  if (!isAdvisoryPermissionProfile(options.profile)) {
    throw new Error(
      `[ADVISORY_BACKEND_DENIED] advisory call requires an explicit advisory profile ` +
        `(${ADVISORY_PERMISSION_PROFILES.join(' or ')}), got '${options.profile}'`
    );
  }
  if (!anyCandidateAdmitsAdvisoryProfile(identifiers, options.profile)) {
    throw new Error(
      `[ADVISORY_BACKEND_DENIED] no failover candidate can project advisory profile ` +
        `"${options.profile}": ${identifiers.join(', ')}`
    );
  }
}

/** Evaluate the ACTUAL serving adapter, including every failover candidate. */
export function assertAdvisoryBackendPermission(
  identifier: string,
  options?: { advisory?: boolean; profile?: string }
): void {
  if (!options?.advisory) return;
  const descriptor = resolveReasoningProviderDescriptor(identifier);
  if (!descriptor) throw new Error(`[ADVISORY_BACKEND_DENIED] unknown adapter '${identifier}'`);
  if (!descriptor.cli) return; // API adapters return text/tool requests; they do not execute tools.
  if (!isAdvisoryPermissionProfile(options.profile))
    throw new Error(
      `[ADVISORY_BACKEND_DENIED] ${identifier} requires an explicit advisory profile ` +
        `(${ADVISORY_PERMISSION_PROFILES.join(' or ')}), got '${options.profile}'`
    );
  const permission = resolveProviderPermissionArgs(
    options.profile,
    descriptor.provider as ProviderId
  );
  if (permission.kind === 'refused')
    throw new Error(`[ADVISORY_BACKEND_DENIED] ${identifier}: ${permission.reason}`);
}

export const PROVIDER_IDS: readonly ProviderId[] = [
  'claude',
  'codex',
  'agy',
  'grok',
  'gemini',
  'cursor',
  'opencode',
  'devin',
] as const;

/**
 * Project the ambient provider-neutral sandbox into one of the existing
 * provider permission profiles. The ambient policy is authoritative when a
 * reasoning call runs inside `withSandboxPolicy`; an explicit profile may
 * narrow the call further, but can never widen a read-only policy.
 *
 * Providers are resolved again when the ambient policy was created for a
 * different provider (for example, after failover). This keeps the requested
 * mode while re-evaluating whether the new provider can enforce it.
 */
export function resolveEffectiveProviderPermissionProfile(
  provider: ProviderId,
  requested?: ProviderPermissionProfileName
): ProviderPermissionProfileName | undefined {
  const active = getActiveSandboxPolicy();
  if (!active) return requested;

  const policy: SandboxPolicy =
    active.provider === provider
      ? active
      : resolveSandboxPolicy({
          provider,
          mode: active.mode,
          networkAccess: active.networkAccess,
          ...(active.writableRoots ? { writableRoots: active.writableRoots } : {}),
        });
  requireSandboxEnforcement(policy);

  if (policy.mode === 'read-only') {
    // Planner and analyst are stricter than explorer and must keep their own
    // projection. Otherwise force the read-only projection even when the
    // caller omitted a profile or requested implementer.
    if (requested === 'planner' || requested === 'analyst') return requested;
    return 'explorer';
  }
  if (policy.mode === 'workspace-write') return requested ?? 'implementer';
  // `requireSandboxEnforcement` rejects danger-full-access above. Keep an
  // explicit branch so future modes cannot silently widen access.
  throw new Error(`[SANDBOX_POLICY_PARTIAL] unsupported sandbox mode: ${policy.mode}`);
}

/** Resolve the active policy directly to provider argv, or return undefined
 * when no ambient policy is installed so legacy callers remain byte-stable. */
export function resolveActiveProviderPermissionArgs(
  provider: ProviderId
): readonly string[] | undefined {
  const profile = resolveEffectiveProviderPermissionProfile(provider);
  if (!profile) return undefined;
  const resolution = resolveProviderPermissionArgs(profile, provider);
  if (resolution.kind === 'refused') {
    throw new Error(
      `[${provider}-adapter] permission profile "${profile}" refused: ${resolution.reason}`
    );
  }
  return resolution.args;
}

/**
 * Provider argv for a runtime that must stay read-only (an unclaimed agent
 * delegation). The `explorer` projection, narrowed further by an ambient
 * policy (planner stays planner) and never widened by one. A provider whose
 * descriptor refuses the projection throws instead of starting writable.
 */
export function resolveReadOnlyProviderPermissionArgs(provider: ProviderId): readonly string[] {
  const profile = resolveEffectiveProviderPermissionProfile(provider, 'explorer') ?? 'explorer';
  const resolution = resolveProviderPermissionArgs(profile, provider);
  if (resolution.kind === 'refused') {
    throw new Error(
      `[TOOL_READ_ONLY_UNSUPPORTED] ${provider}: read-only permission profile "${profile}" refused: ${resolution.reason}`
    );
  }
  return resolution.args;
}

/** KD-05 tier names this module has a permission projection for. */
export type ProviderPermissionProfileName = 'implementer' | 'explorer' | 'planner' | 'analyst';

export interface ProviderPermissionGrant {
  readonly kind: 'ok';
  /**
   * CLI args to add for this (profile, provider) pair. Declarative —
   * see the "Scope note" above for wiring status per backend.
   */
  readonly args: readonly string[];
  readonly notes?: string;
}

export interface ProviderPermissionRefusal {
  readonly kind: 'refused';
  readonly reason: string;
}

export type ProviderPermissionResolution = ProviderPermissionGrant | ProviderPermissionRefusal;

function ok(args: readonly string[], notes?: string): ProviderPermissionGrant {
  return notes !== undefined ? { kind: 'ok', args, notes } : { kind: 'ok', args };
}

function refused(reason: string): ProviderPermissionRefusal {
  return { kind: 'refused', reason };
}

/**
 * KD-05 profile × provider → provider permission projection, derived from the
 * governed provider descriptors (`reasoning-providers/*.json`
 * `cli.permission_profiles`). Every declared cell is an explicit grant or an
 * explicit refusal — there is no implicit "undefined means allow"; a cell the
 * descriptor does not declare fails closed in
 * {@link resolveProviderPermissionArgs}.
 */
export function loadProviderPermissionMatrix(): Readonly<
  Record<
    ProviderPermissionProfileName,
    Readonly<Partial<Record<string, ProviderPermissionResolution>>>
  >
> {
  const matrix: Record<
    ProviderPermissionProfileName,
    Partial<Record<string, ProviderPermissionResolution>>
  > = { implementer: {}, explorer: {}, planner: {}, analyst: {} };
  for (const { provider, cli } of listCliReasoningProviderDescriptors()) {
    for (const [tier, projection] of Object.entries(cli.permission_profiles ?? {})) {
      const row = matrix[tier as ProviderPermissionProfileName];
      if (!row || row[provider] || !projection) continue;
      row[provider] =
        'refused' in projection
          ? refused(projection.refused)
          : ok([...projection.args], projection.notes);
    }
  }
  return matrix;
}

/** Descriptor cells that require full sandbox enforcement before the grant applies. */
function requiresFullSandboxEnforcement(
  tier: ProviderPermissionProfileName,
  provider: ProviderId
): boolean {
  for (const descriptor of listCliReasoningProviderDescriptors()) {
    if (descriptor.provider !== provider) continue;
    const projection = descriptor.cli.permission_profiles?.[tier];
    if (projection)
      return 'args' in projection && projection.requires_full_sandbox_enforcement === true;
  }
  return false;
}

/**
 * Resolve the provider-specific permission projection for a KD-05 tier.
 *
 * Throws only if `profileName` is not a registered KD-05 tier at all (a
 * caller bug, delegated to {@link getSubagentCapabilityProfile}'s existing
 * error). A *known* tier with no defined mapping for `provider` — or one
 * this module explicitly refuses (see `planner` × codex/agy above) — never
 * throws; it returns a typed {@link ProviderPermissionRefusal} so callers
 * can surface a clean "delegation refused" outcome instead of crashing.
 */
export function resolveProviderPermissionArgs(
  profileName: string,
  provider: ProviderId
): ProviderPermissionResolution {
  // Validates the tier exists at all; throws SUBAGENT_PROFILE_UNKNOWN otherwise.
  const profile = getSubagentCapabilityProfile(profileName);
  const row = (loadProviderPermissionMatrix() as Record<string, unknown>)[profile.name] as
    Readonly<Partial<Record<string, ProviderPermissionResolution>>> | undefined;
  if (!row) {
    return refused(
      `No provider permission mapping is registered for KD-05 tier "${profile.name}". ` +
        'Fail-closed: refusing delegation until a mapping is declared in the provider descriptor cli.permission_profiles.'
    );
  }
  const resolution = row[provider];
  if (!resolution) {
    return refused(
      `No provider permission mapping is registered for tier "${profile.name}" × provider "${provider}". ` +
        'Fail-closed: refusing delegation until a mapping is declared in the provider descriptor cli.permission_profiles.'
    );
  }
  // DH-11: an advertised CLI flag is not enough to claim a full sandbox. A
  // descriptor cell marked `requires_full_sandbox_enforcement` (agy explorer:
  // no verified read-only filesystem mode) must refuse rather than silently
  // presenting a partial policy as safe.
  if (
    resolution.kind === 'ok' &&
    requiresFullSandboxEnforcement(profile.name as ProviderPermissionProfileName, provider)
  ) {
    const mode = profile.name === 'implementer' ? 'workspace-write' : 'read-only';
    const policy = resolveSandboxPolicy({ provider, mode });
    if (policy.enforcement !== 'full') {
      return refused(
        `Provider "${provider}" cannot satisfy the ${profile.name} ${mode} sandbox contract: ${policy.enforcement_reason}`
      );
    }
  }
  return resolution;
}

/**
 * Candidacy check for dispatch/staffing: refuses (throws) when the named
 * provider cannot structurally project the required KD-05 capability tier
 * — the "a CLI that cannot project the read-only surface must not be a
 * delegation candidate" rule from delegated-autonomous-loop.
 *
 * `identifier` may be a reasoning mode (`claude-cli`), a backend alias, or a
 * provider id (`claude`) — resolution goes through
 * {@link resolveReasoningProviderDescriptor}, which is the governed
 * registry. Unknown identifiers fail closed: dispatch asked for a provider
 * it cannot verify, so the delegation is refused. Identifiers that resolve
 * to a descriptor WITHOUT a `cli` block (pure API/text adapters) are a
 * no-op — they do not execute tools, so there is nothing to project.
 */
export function assertProviderCanProjectProfile(
  identifier: string | undefined | null,
  profileName: string
): void {
  if (!identifier) return;
  const descriptor = resolveReasoningProviderDescriptor(identifier);
  if (!descriptor) {
    throw new Error(
      `[PROVIDER_PROFILE_REFUSED] Provider "${identifier}" is not in the governed reasoning-provider registry; refusing ${profileName} delegation.`
    );
  }
  if (!descriptor.cli) return;
  const resolution = resolveProviderPermissionArgs(profileName, descriptor.provider as ProviderId);
  if (resolution.kind === 'refused') {
    throw new Error(
      `[PROVIDER_PROFILE_REFUSED] Provider "${descriptor.provider}" cannot project the "${profileName}" tier: ${resolution.reason}`
    );
  }
}

/**
 * Non-throwing companion to {@link assertProviderCanProjectProfile} for the
 * ambient-backend case: returns the governed descriptor only when the
 * identifier resolves AND the adapter is a local CLI (the only kind with a
 * tool surface to project). Unknown identifiers and pure API adapters
 * return `undefined`, letting callers skip the check instead of refusing —
 * the ambient backend (e.g. the offline `stub`) is not a staffing choice.
 */
export function resolveCliProviderDescriptorOrNull(
  identifier: string | undefined | null
): ReturnType<typeof resolveReasoningProviderDescriptor> {
  const descriptor = resolveReasoningProviderDescriptor(identifier);
  return descriptor?.cli ? descriptor : undefined;
}

/**
 * Non-throwing candidacy predicate for staffing-time exclusion. Returns
 * false only when the identifier resolves to a governed CLI adapter whose
 * declared `cli.permission_profiles` cannot project `profileName` at all —
 * a refused cell or a missing mapping. Cells that merely gate on ambient
 * sandbox enforcement stay candid: whether this environment can enforce
 * them is dispatch-time truth, not a staffing property, and
 * {@link assertProviderCanProjectProfile} remains the fail-closed guard.
 * Unknown identifiers and non-CLI adapters return true — selection-time
 * filtering must not drop candidates over a registry gap.
 */
export function providerCanProjectProfile(
  identifier: string | undefined | null,
  profileName: string
): boolean {
  if (!identifier) return true;
  const descriptor = resolveReasoningProviderDescriptor(identifier);
  if (!descriptor?.cli) return true;
  const cell = descriptor.cli.permission_profiles?.[profileName];
  if (!cell || typeof cell !== 'object') return false;
  return !('refused' in cell && cell.refused);
}

// --------------------------------------------------------------------------
// Child-process env minimization (HA-04 type, generalized across providers)
// --------------------------------------------------------------------------

/**
 * Env vars every provider CLI child process may see regardless of provider.
 * Mirrors secure-io.ts's SAFE_EXEC_ENV_ALLOWLIST base (PATH/HOME/locale/
 * shell/tmp plumbing; proxy vars come from the shared
 * buildProxyPassthroughEnv in foundation/env) — duplicated here rather than imported because
 * that list is private to secure-io.ts and this module's allowlist is
 * provider-keyed, not a generic exec allowlist.
 */
const ALWAYS_ALLOWED_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'TERM',
  'LC_ALL',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'PWD',
  'SHLVL',
  'NODE_ENV',
  // Proxy/TLS plumbing: without these, CLIs running behind a corporate
  // proxy or custom CA cannot reach their provider API at all — this is
  // the same load-bearing set secure-io.ts's buildSafeExecEnv carries.
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Proxy vars (PROXY_ENV_KEYS) are added by buildProxyPassthroughEnv in
  // buildProviderChildEnv, loopback-guarded.
];

/**
 * Non-credential, provider-specific config vars that are always safe to
 * pass through when present (e.g. codex's config-directory override).
 */
const PROVIDER_REQUIRED_ENV_KEYS: Readonly<Record<ProviderId, readonly string[]>> = {
  claude: [],
  codex: ['CODEX_HOME'],
  agy: ['AGY_PROFILE'],
  // OAuth session for Grok Build typically lives under ~/.grok; no extra config
  // home override is required for headless -p invocations.
  grok: [],
  gemini: [],
  cursor: ['CURSOR_API_ENDPOINT'],
  // OpenCode authenticates via its own login session (opencode auth login);
  // no extra config home override is required for headless run invocations.
  opencode: [],
  // Devin CLI reads its login session from ~/.local/share/devin (HOME passes
  // through); model/permission selection is always passed as explicit argv.
  devin: [],
};

/**
 * Each provider's OWN credential env var(s) — the only `*_API_KEY` /
 * `*_TOKEN`-shaped vars that provider's child process may receive.
 */
const PROVIDER_CREDENTIAL_ENV_KEYS: Readonly<Record<ProviderId, readonly string[]>> = {
  claude: ['ANTHROPIC_API_KEY'],
  codex: ['OPENAI_API_KEY'],
  // Antigravity CLI: Google-account sign-in is its primary auth, but a
  // GEMINI_API_KEY env (with modelProvider "gemini" in its settings) is the
  // documented headless/API-key path.
  agy: ['GEMINI_API_KEY'],
  // Grok Build primarily uses OAuth via `grok login`; optional direct API key
  // still allowed through when present.
  grok: ['XAI_API_KEY'],
  gemini: ['KYBERION_GEMINI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  cursor: ['CURSOR_API_KEY'],
  // OpenCode primarily uses its login session; no provider API key passes through.
  opencode: [],
  // Devin CLI primarily uses its `devin auth login` session (verified on
  // 3000.x: env keys do NOT authenticate the agent session); these vars are
  // still passed for Cognition tooling compatibility.
  devin: ['WINDSURF_API_KEY', 'DEVIN_API_KEY'],
};

/**
 * Credential vars of CLI backends outside {@link ProviderId} (copilot ACP,
 * GitHub tokens it accepts, the Kyberion-scoped Grok key) that output-exit
 * redaction also masks.
 */
const OUTPUT_REDACTION_EXTRA_CREDENTIAL_ENV_KEYS: readonly string[] = [
  'COPILOT_PROVIDER_API_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'KYBERION_GROK_API_KEY',
];

/**
 * Values of every provider's declared credential env vars in `env` and in the
 * current task's bound provider environments — the extra needles output-exit
 * redaction masks, because a CLI reads its key straight from env without it
 * ever entering the secret-guard active-secret registry. Values of 8 chars or
 * fewer are skipped (same floor as the registry).
 */
export function providerCredentialEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const key of OUTPUT_REDACTION_EXTRA_CREDENTIAL_ENV_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 8) values.add(value);
  }
  for (const provider of Object.keys(PROVIDER_CREDENTIAL_ENV_KEYS) as ProviderId[]) {
    let bound: NodeJS.ProcessEnv | undefined;
    try {
      bound = resolveTaskProviderEnvironment(provider);
    } catch {
      // A binding without this provider's environment contributes no values.
    }
    const sources = [env, bound];
    for (const source of sources) {
      if (!source) continue;
      for (const key of PROVIDER_CREDENTIAL_ENV_KEYS[provider]) {
        const value = source[key];
        if (typeof value === 'string' && value.length > 8) values.add(value);
      }
    }
  }
  // A bound credential can live in the binding's secrets, not its provider env.
  for (const spec of providerTenantIsolationSpecs())
    for (const value of spec.boundSecretValues()) values.add(value);
  return [...values];
}

/**
 * Kyberion's own config vars — always needed by a child kyberion-aware
 * process. Deliberately EXCLUDES `MISSION_ROLE` / `SYSTEM_ROLE` (SO-03):
 * those are authority signals `resolveRole()` (authority.ts) reads to
 * decide whether the CURRENT process is the mission owner/orchestrator
 * (see orchestrator-session.ts's fail-closed gate). If the calling process
 * is itself running under `MISSION_ROLE=mission_controller` (e.g. inside a
 * surface OrchestratorSession's execution context) and that value passed
 * through unchanged to a spawned provider CLI delegation, the delegation's
 * own in-process code (or anything it shells back out to) would inherit
 * mission-owner authority it was never granted — the exact leak the
 * multi-provider co-execution contract's "owner authority is never
 * projected into worker delegations" invariant forbids. A delegation that
 * legitimately needs a role tag must have one assigned to it explicitly on
 * its own path, never inherited from its parent's env.
 *
 * `KYBERION_DELEGATED_ROLE` (DR-01, authority.ts) is the same kind of
 * authority signal — a role the child should run as under SYSTEM_ROLE — so it
 * is excluded from the KYBERION_* passthrough below, like SYSTEM_ROLE.
 */
const KYBERION_PREFIX = 'KYBERION_';
const EXCLUDED_AUTHORITY_ENV_KEYS: ReadonlySet<string> = new Set(['KYBERION_DELEGATED_ROLE']);
const ADDITIONAL_KYBERION_STYLE_KEYS = ['MISSION_ID'] as const;

/** Matches `*_API_KEY` / `*_TOKEN`-shaped credential env vars (case-insensitive). */
const CREDENTIAL_ENV_PATTERN = /(?:^|_)(API_KEY|TOKEN)$/i;

export const PROVIDER_ENV_ALLOWLIST_ESCAPE_HATCH_VAR = 'KYBERION_PROVIDER_ENV_ALLOWLIST';

function isProviderEnvAllowlistDisabled(env: NodeJS.ProcessEnv): boolean {
  return env[PROVIDER_ENV_ALLOWLIST_ESCAPE_HATCH_VAR] === '0';
}

export interface BuildProviderChildEnvInput {
  readonly provider: ProviderId;
  /** Defaults to `process.env`. */
  readonly baseEnv?: NodeJS.ProcessEnv;
}

/**
 * Build a minimal, allowlisted env for spawning `provider`'s CLI.
 *
 * Always includes PATH/HOME/LANG/TERM (+ the rest of
 * {@link ALWAYS_ALLOWED_ENV_KEYS}) and any KYBERION_* / MISSION_* vars a
 * child kyberion-aware process needs, plus that provider's own declared
 * required + credential vars. Any OTHER provider's credential-shaped var
 * (`*_API_KEY` / `*_TOKEN`) is dropped even if it happens to also be
 * present under an allowlisted-looking name — this is the
 * cross-provider-leak fix XP-02 calls for.
 *
 * Escape hatch: set `KYBERION_PROVIDER_ENV_ALLOWLIST=0` on `baseEnv` to
 * return `baseEnv` unchanged (full inheritance), default is allowlisting ON.
 */
export function buildProviderChildEnv({
  provider,
  baseEnv = process.env,
}: BuildProviderChildEnvInput): NodeJS.ProcessEnv {
  if (credentialExecutionIdentity().personalClaim)
    throw new Error(
      '[CREDENTIAL_HOME_INVALID] Personal claimed provider environments are not admitted'
    );
  const operatorPath = baseEnv.PATH;
  const bound = resolveTaskProviderEnvironment(provider);
  if (bound) {
    const tenant = credentialExecutionIdentity().tenantSlug;
    if (!tenant) throw new Error('[CREDENTIAL_HOME_INVALID] Runtime tenant is missing');
    assertIsolatedProviderHome(bound, tenant);
    baseEnv = bound;
  }
  // No bound environment: the allowlisted HOME carries the ambient login
  // sessions — the intentional "bring-your-own CLI" channel. A tenant scope
  // still requires a trusted binding upstream (checkedBinding), so ambient
  // carry-in is limited to dispatched work; lent credentials always come
  // with a bound isolated HOME instead.
  if (!bound && isProviderEnvAllowlistDisabled(baseEnv)) {
    // Full inheritance would hand the child the raw key the relay exists to
    // withhold, so the two settings are refused together (fail closed).
    if (isProviderCredentialRelayEnabled(baseEnv)) {
      throw new Error(
        `[CREDENTIAL_RELAY_CONFLICT] ${PROVIDER_ENV_ALLOWLIST_ESCAPE_HATCH_VAR}=0 (full env inheritance) cannot be combined with ${PROVIDER_CREDENTIAL_RELAY_ENV_VAR}=1 — the raw provider key would reach the child | next: unset one of the two | evidence: provider=${provider}`
      );
    }
    return { ...baseEnv };
  }

  const allowedBaseKeys = new Set<string>([
    ...ALWAYS_ALLOWED_ENV_KEYS,
    ...PROVIDER_REQUIRED_ENV_KEYS[provider],
  ]);
  const ownCredentialKeys = new Set<string>(PROVIDER_CREDENTIAL_ENV_KEYS[provider]);

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    // A credential resolver supplies credentials, never a new child authority or runtime identity.
    if (
      bound &&
      (key.startsWith(KYBERION_PREFIX) || key === 'MISSION_ID') &&
      !ownCredentialKeys.has(key)
    )
      continue;

    if (CREDENTIAL_ENV_PATTERN.test(key)) {
      // Deny-list: only this provider's own declared credential vars may
      // pass through, regardless of what else matches below.
      if (ownCredentialKeys.has(key)) {
        result[key] = value;
      }
      continue;
    }

    if (EXCLUDED_AUTHORITY_ENV_KEYS.has(key)) continue;

    const isKyberionStyleKey =
      key.startsWith(KYBERION_PREFIX) ||
      (ADDITIONAL_KYBERION_STYLE_KEYS as readonly string[]).includes(key);

    if (allowedBaseKeys.has(key) || isKyberionStyleKey) {
      result[key] = value;
    }
  }
  // Proxy plumbing: without it a CLI behind a corporate proxy cannot reach its
  // provider API; loopback is appended to NO_PROXY whenever a proxy is passed.
  Object.assign(result, buildProxyPassthroughEnv(baseEnv));

  if (bound) {
    const identity = credentialExecutionIdentity();
    result.KYBERION_TENANT = identity.tenantSlug!;
    if (identity.missionId) result.MISSION_ID = identity.missionId;
    if (identity.taskId) result.KYBERION_TASK_ID = identity.taskId;
    // §4 isolation: a provider with a registered tenant-isolation spec gets
    // kind-selected credential, config dir inside the bound HOME, no
    // auto-update / non-essential traffic. Fails closed.
    providerTenantIsolationForProvider(provider)?.applyEnv(result, bound, operatorPath);
  }
  return result as NodeJS.ProcessEnv;
}
