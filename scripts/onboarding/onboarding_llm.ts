/**
 * `pnpm onboarding llm` — choose the reasoning backend/model and record
 * per-tenant provider egress attestations during onboarding.
 *
 * This adds no new persistence. It is a guided front door over the governed
 * mechanisms that already exist:
 * - backend/model → the operator LLM selection (`<profile-root>/onboarding/
 *   llm-selection.json`, `saveLlmSelectionPreferences`), which the route
 *   resolver and reasoning bootstrap already read;
 * - provider egress → the tenant provider attestation
 *   (`attestTenantProvider`, the same path as `pnpm tenant attest-provider`),
 *   which `checkProviderEgress` already honours; for material without a
 *   tenant, `--custody system|person` records the installation's or the
 *   person's attestation instead (`attestCustodyProvider`, same approval
 *   flow), which both egress faces honour for system / person custody.
 *
 * Writes are dry-run unless `--apply`; an attestation also needs `--accept`
 * (a human statement about the purchased plan), and `training_use none` —
 * the one that opens confidential egress — additionally needs an approved
 * human approval request. Default stays deny: nothing here attests a
 * provider or approves a request on the operator's behalf.
 *
 * The exported helpers are shared with the interactive onboarding wizard.
 */
import { createHash } from 'node:crypto';
import { captureCliAttestationInvoker } from '../lib/cli/cli-attestation-invoker.js';
import { resolveIdentityContext, withExecutionContext } from '@agent/core/authority';
import { getRegisteredEnvText } from '@agent/core/foundation/env';
import { auditChain } from '@agent/core/governance/audit-chain';
import {
  getLlmSelectionSnapshot,
  loadLlmSelectionPreferences,
  saveLlmSelectionPreferences,
  validateLlmSelectionPreferences,
} from '@agent/core/llm-selection-preferences';
import {
  attestTenantProvider,
  assertPrintableCommandValue,
  captureAttestationInvoker,
  previewTenantProviderAttestation,
  providerAttestationApplyArgs,
  requestTenantProviderAttestationApproval,
  shellQuoteArg,
  showTenant,
  type AttestationInvoker,
  type ProviderAttestationApprovalRequest,
  type TenantProviderAttestationResult,
} from '@agent/core/organization/tenant-governance';
import { assertTenantOperational } from '@agent/core/organization/tenant-registry';
import {
  attestCustodyProvider,
  custodyCliArgs,
  requestCustodyProviderAttestationApproval,
  type AttestCustodyProviderInput,
  type CustodyProviderAttestationResult,
} from '@agent/core/provider/custody-provider-attestation-governance';
import type { NonTenantCustodyOwner } from '@agent/core/provider/custody-provider-attestation-store';
import { deriveCustodyOwner } from '@agent/core/custody-owner';
import {
  describeProviderTierAvailability,
  loadProviderEgressPolicy,
  type ProviderTierAvailabilityReport,
} from '@agent/core/provider/provider-egress-gate';
import { loadReasoningRoutePolicy } from '@agent/core/reasoning/reasoning-route-resolver';
import { isValidTenantSlug } from '@agent/core/foundation/scope';
import { hasCliFlag } from '@agent/core/cli-guard';
import { guardCliArgsNormalized, type CliGuardSpec } from '../lib/cli/cli-guard.js';
import type { AccountProvider, AccountReading } from './onboarding_provider_account.js';
import { ScriptExitError } from '../lib/harness.js';
import {
  defaultEnvLocalPath,
  listReasoningBackendChoices,
  normalizeReasoningBackendChoice,
  persistReasoningBackend,
  readPersistedReasoningBackend,
} from '../reasoning/reasoning_backend_selection.js';

type Print = (value: unknown) => void;

export interface OnboardingLlmOptions {
  /** `.env.local` holding a persisted KYBERION_REASONING_BACKEND (tests inject a fixture). */
  envLocalPath?: string;
  /** Alternate repository root for the tenant registry (hermetic tests). */
  tenantRegistryRootDir?: string;
}

const VERBS = ['show', 'select', 'attest', 'attest-installed', 'probe-local', 'account'] as const;
type Verb = (typeof VERBS)[number];

const SPECS: Record<Verb, CliGuardSpec> = {
  account: {
    command: 'pnpm onboarding llm account',
    manifestId: 'script.onboarding',
    options: [{ flag: '--provider', value: '<provider>' }, { flag: '--json' }],
  },
  'attest-installed': {
    command: 'pnpm onboarding llm attest-installed',
    manifestId: 'script.onboarding',
    options: [
      { flag: '--tenant', value: '<tenant-slug>' },
      { flag: '--provider', value: '<provider>' },
      { flag: '--apply' },
      { flag: '--review-token', value: '<token>' },
      { flag: '--accept' },
      { flag: '--json' },
    ],
  },
  'probe-local': {
    command: 'pnpm onboarding llm probe-local',
    manifestId: 'script.onboarding',
    options: [
      { flag: '--url', value: '<loopback-url>' },
      { flag: '--model', value: '<model-id>' },
      { flag: '--timeout-ms', value: '<milliseconds>' },
      { flag: '--json' },
    ],
  },
  show: {
    command: 'pnpm onboarding llm show',
    manifestId: 'script.onboarding',
    options: [{ flag: '--tenant', value: '<tenant-slug>' }, { flag: '--json' }],
  },
  select: {
    command: 'pnpm onboarding llm select',
    manifestId: 'script.onboarding',
    options: [
      { flag: '--backend', value: '<mode>' },
      { flag: '--model', value: '<model-id>' },
      { flag: '--apply' },
      { flag: '--json' },
    ],
  },
  attest: {
    command: 'pnpm onboarding llm attest',
    manifestId: 'script.onboarding',
    options: [
      { flag: '--tenant', value: '<tenant-slug>' },
      { flag: '--custody', value: '<tenant|system|person>' },
      { flag: '--principal', value: '<principal-id>' },
      { flag: '--provider', value: '<provider-id>' },
      { flag: '--training-use', value: '<none|used|unknown>' },
      { flag: '--egress', value: '<local-only>' },
      { flag: '--plan', value: '<text>' },
      { flag: '--basis', value: '<url|ref>' },
      { flag: '--attested-by', value: '<who>' },
      { flag: '--valid-for-days', value: '<n>' },
      { flag: '--request-approval' },
      { flag: '--approval-request-id', value: '<id>' },
      { flag: '--apply' },
      { flag: '--accept' },
      { flag: '--json' },
    ],
  },
};

export function onboardingLlmUsage(): string {
  return [
    'Usage: pnpm onboarding llm <show|select|attest|attest-installed|probe-local|account> [options]',
    '  account [--provider <provider|all>] [--json]',
    '         Read the active CLI account plan or usage limits (default: codex).',
    '  show   [--tenant <slug>] [--json]',
    '         Current backend/model selection and, per data tier, which providers may receive',
    '         material for LLM work and why the others are denied (--tenant, else the active',
    '         tenant scope).',
    '  probe-local [--url <loopback-url>] [--model <model-id>] [--timeout-ms <milliseconds>] [--json]',
    '         Delegate a synthetic calculation to loopback Ollama using local_only.',
    '         Uses the configured Ollama URL/model unless overridden. No tools or fallback.',
    '         The probe cannot inspect the server’s cloud settings.',
    '  select --backend <mode> [--model <model-id>] [--apply] [--json]',
    '         Record the reasoning backend (reasoning-backend-policy allowed_modes) and model',
    '         (model registry) in the operator LLM selection. Dry-run without --apply.',
    '  attest-installed --tenant <slug> [--provider <provider>] [--json]',
    '  attest-installed --tenant <slug> --apply --accept --review-token <token> [--json]',
    '         Detect installed account CLIs and register newly observed plans as training-use unknown.',
    '         Dry-run by default. Existing attestations are preserved.',
    '  attest --tenant <slug> --provider <id> --training-use <none|used|unknown>',
    '         [--plan <text> --basis <url|ref> --attested-by <who>] [--valid-for-days <n>]',
    '         [--request-approval | --apply --accept [--approval-request-id <id>]] [--json]',
    '         State how this tenant’s plan with a provider treats data. used/unknown are',
    '         recorded with --apply --accept. none (with plan, basis, attested-by) lets',
    '         confidential/personal material reach that provider for this tenant only, so it',
    '         needs a human approval: --request-approval opens one, a human runs',
    '         `pnpm kyberion approvals --approve <id>`, then re-run with the same values and',
    '         --apply --accept --approval-request-id <id>. Audited; expires.',
    '  attest --custody system|person [--principal <id>] --provider <id> --training-use ...',
    '         Same claim for material that belongs to no tenant: system = the installation',
    '         (e.g. system role drafts; decided by the installation owner), person = your own',
    '         personal material (the current operator on a single-user install; --principal',
    '         names one person). Same --request-approval / --apply --accept flow.',
    '         --custody system also takes --egress local-only (with --training-use none):',
    '         the installation declares the provider never leaves this machine (e.g. a',
    '         loopback-only runtime); needs --basis evidence, --attested-by, and the same',
    '         human approval as none. Person custody cannot declare egress — consent is',
    '         not installation evidence.',
  ].join('\n');
}

function optionValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

function ambientTenant(): string | undefined {
  try {
    return resolveIdentityContext().tenantSlug?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function requireTenant(argv: readonly string[], required: boolean): string | undefined {
  const tenant = optionValue(argv, '--tenant')?.trim();
  if (!tenant) {
    if (required) throw new Error('--tenant <tenant-slug> is required');
    return undefined;
  }
  if (!isValidTenantSlug(tenant)) {
    throw new Error(`--tenant '${tenant}' is not a valid tenant slug`);
  }
  return tenant;
}

/**
 * The tenant a view applies: `--tenant`, else the ambient scope. A process
 * bound to one tenant may not look at another tenant's attestations.
 */
function effectiveTenant(requested: string | undefined): string | undefined {
  const ambient = ambientTenant();
  if (requested && ambient && requested !== ambient) {
    throw new Error(
      `--tenant '${requested}' conflicts with the active tenant scope '${ambient}'; unset KYBERION_TENANT or pass the same tenant.`
    );
  }
  return requested || ambient;
}

export function availabilityFor(
  tenantSlug: string | undefined,
  options: OnboardingLlmOptions = {}
): ProviderTierAvailabilityReport {
  return withExecutionContext(
    'sovereign_concierge',
    () =>
      describeProviderTierAvailability({
        ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
        ...(options.tenantRegistryRootDir
          ? { tenant_registry_root_dir: options.tenantRegistryRootDir }
          : {}),
      }),
    undefined,
    tenantSlug
  );
}

export function formatAvailability(report: ProviderTierAvailabilityReport): string[] {
  const tenantLabel =
    report.tenant_source === 'none'
      ? ' (no tenant)'
      : ` (tenant ${report.tenant_slug}${report.tenant_source === 'ambient' ? ', from the active tenant scope' : ''})`;
  const lines = [`LLM availability by data tier${tenantLabel}:`];
  for (const tier of report.tiers) {
    lines.push(`  ${tier.note}`);
    if (tier.tier === 'public') continue;
    for (const entry of tier.usable) lines.push(`    ✔ ${entry.provider} (${entry.basis})`);
    // One reason per denied provider would flood the screen; the first one
    // explains the shape, the full list is in --json.
    if (tier.denied.length > 0) {
      lines.push(
        `    ✘ denied: ${tier.denied.map((entry) => entry.provider).join(', ')} — e.g. ${tier.denied[0]!.reason}`
      );
    }
  }
  return lines;
}

/** Accept `claude-opus-5-5` as shorthand for the registry id `anthropic:claude-opus-5-5`. */
export function resolveModelId(model: string, registered: readonly string[]): string {
  if (registered.includes(model)) return model;
  const matches = registered.filter((id) => id.endsWith(`:${model}`));
  return matches.length === 1 ? matches[0]! : model;
}

/** The model the route policy uses for this backend when none is chosen. */
export function defaultModelForBackend(
  backend: string,
  registered: readonly string[]
): string | undefined {
  const policy = loadReasoningRoutePolicy();
  const profile = Object.values(policy.profiles).find((entry) => entry.mode === backend);
  const ref = profile?.model ?? profile?.model_ref;
  if (ref && registered.includes(ref)) return ref;
  return registered[0];
}

export interface LlmSelectionChange {
  selection: { provider: string; model_id?: string };
  storage_path: string;
  /** `.env.local` line rewritten so the choice takes effect (only that key). */
  env_local_change?: { path: string; key: string; from: string; to: string };
  warnings: string[];
}

/** Validate a backend/model choice without writing anything. */
export function planLlmSelection(input: {
  backend: string;
  model?: string;
  envLocalPath?: string;
}): LlmSelectionChange {
  const backend = normalizeReasoningBackendChoice(input.backend);
  if (!backend) {
    throw new Error(
      `Invalid --backend '${input.backend}'. Allowed (reasoning-backend-policy.json allowed_modes): ${listReasoningBackendChoices().join(', ')}`
    );
  }
  const envLocalPath = input.envLocalPath ?? defaultEnvLocalPath();
  // The runtime must be selectable here (credentials, endpoint or CLI present)
  // and the model must be in the governed registry.
  const snapshot = getLlmSelectionSnapshot();
  const candidate = snapshot.candidates.find((entry) => entry.provider === backend);
  const model = input.model?.trim()
    ? resolveModelId(input.model.trim(), candidate?.model_ids ?? [])
    : undefined;
  const validated = validateLlmSelectionPreferences(
    { provider: backend, ...(model ? { model_id: model } : {}) },
    snapshot
  );
  // A persisted KYBERION_REASONING_BACKEND (the wizard writes one) wins over
  // the selection file in shells that load .env.local, so an explicit choice
  // updates that one line too.
  const persisted = readPersistedReasoningBackend(envLocalPath);
  const shellBackend = getRegisteredEnvText('KYBERION_REASONING_BACKEND')?.trim();
  return {
    selection: validated,
    storage_path: snapshot.storage_path,
    ...(persisted && persisted !== backend
      ? {
          env_local_change: {
            path: envLocalPath,
            key: 'KYBERION_REASONING_BACKEND',
            from: persisted,
            to: backend,
          },
        }
      : {}),
    warnings:
      shellBackend && shellBackend !== backend && shellBackend !== persisted
        ? [
            `KYBERION_REASONING_BACKEND=${shellBackend} is exported in this shell and overrides the selection; unset it.`,
          ]
        : [],
  };
}

/** Record a validated backend/model choice and audit it as `actor`. */
export function applyLlmSelection(input: {
  backend: string;
  model?: string;
  envLocalPath?: string;
  actor: string;
}): LlmSelectionChange {
  const plan = planLlmSelection(input);
  return withExecutionContext('sovereign_concierge', () => {
    const saved = saveLlmSelectionPreferences(plan.selection);
    if (plan.env_local_change) {
      persistReasoningBackend(plan.env_local_change.to, plan.env_local_change.path);
    }
    auditChain.record({
      agentId: input.actor,
      action: 'onboarding.llm_select',
      operation: 'reasoning:llm-selection',
      result: 'completed',
      metadata: {
        provider: saved.preferences.provider,
        ...(saved.preferences.model_id ? { model_id: saved.preferences.model_id } : {}),
        storage_path: saved.storage_path,
        ...(plan.env_local_change ? { env_local_change: plan.env_local_change } : {}),
      },
    });
    return {
      ...plan,
      selection: {
        provider: saved.preferences.provider,
        ...(saved.preferences.model_id ? { model_id: saved.preferences.model_id } : {}),
      },
      storage_path: saved.storage_path,
    };
  });
}

function describeSelection(change: LlmSelectionChange, dryRun: boolean): string[] {
  const prefix = dryRun ? '[dry-run] would record' : 'Recorded';
  const env = change.env_local_change;
  return [
    `${prefix} backend=${change.selection.provider}${change.selection.model_id ? ` model=${change.selection.model_id}` : ''} in ${change.storage_path}`,
    ...(env
      ? [
          `${dryRun ? '[dry-run] would update' : 'Updated'} ${env.path}: ${env.key} ${env.from} -> ${env.to} (other lines unchanged)`,
        ]
      : []),
    ...change.warnings.map((warning) => `warning: ${warning}`),
  ];
}

export interface ProviderAttestationInput {
  tenant: string;
  provider: string;
  training_use: 'none' | 'used' | 'unknown';
  plan?: string;
  basis?: string;
  attested_by?: string;
  valid_for_days?: number;
  approvalRequestId?: string;
  ifAbsent?: boolean;
  invoker: AttestationInvoker;
  tenantRegistryRootDir?: string;
}

function toCoreAttestation(input: ProviderAttestationInput) {
  return {
    invoker: input.invoker,
    ifAbsent: input.ifAbsent,
    slug: input.tenant,
    provider: input.provider,
    training_use: input.training_use,
    ...(input.plan ? { plan: input.plan } : {}),
    ...(input.basis ? { basis: input.basis } : {}),
    ...(input.attested_by ? { attested_by: input.attested_by } : {}),
    ...(input.valid_for_days !== undefined ? { valid_for_days: input.valid_for_days } : {}),
    ...(input.approvalRequestId ? { approvalRequestId: input.approvalRequestId } : {}),
    ...(input.tenantRegistryRootDir ? { rootDir: input.tenantRegistryRootDir } : {}),
  };
}

/** The exact charter grant that delegates this claim via `pnpm onboarding authority`. */
export function attestationDelegationGrant(
  input: ProviderAttestationInput
): Record<string, unknown> | undefined {
  if (input.training_use !== 'none' || !input.plan || !input.basis || !input.attested_by)
    return undefined;
  return {
    operation_id: 'tenant:attest_provider',
    tenant_slug: input.tenant,
    provider: input.provider,
    training_use: 'none',
    plan: input.plan.trim(),
    basis: input.basis.trim(),
    attested_by: input.attested_by.trim(),
  };
}

const DELEGATION_HINT =
  'Delegate exact claims and their renewals in Concierge Settings → Authority. To review several providers together, put their delegation_grant entries into one charter plan and run `pnpm onboarding authority preview --file <plan>`.';

function previewProviderAttestation(input: ProviderAttestationInput) {
  return withExecutionContext(
    'sovereign_concierge',
    () => previewTenantProviderAttestation(toCoreAttestation(input)),
    undefined,
    input.tenant
  );
}

function tenantAttestationApplyCommand(input: ProviderAttestationInput, approvalId?: string) {
  return [
    'pnpm',
    'onboarding',
    'llm',
    'attest',
    '--tenant',
    input.tenant,
    ...providerAttestationApplyArgs(input, approvalId),
  ]
    .map(shellQuoteArg)
    .join(' ');
}

/** Open (or reuse) the human approval a `training_use: none` attestation needs. */
export function requestProviderAttestationApproval(
  input: ProviderAttestationInput
): ProviderAttestationApprovalRequest {
  return withExecutionContext(
    'sovereign_concierge',
    () => requestTenantProviderAttestationApproval(toCoreAttestation(input)),
    undefined,
    input.tenant
  );
}

/** Record an attestation (an approved request is required for `none`). */
export function applyProviderAttestation(
  input: ProviderAttestationInput
): TenantProviderAttestationResult {
  return withExecutionContext(
    'sovereign_concierge',
    () => attestTenantProvider(toCoreAttestation(input)),
    undefined,
    input.tenant
  );
}

function show(argv: readonly string[], print: Print, options: OnboardingLlmOptions): void {
  const requested = requireTenant(argv, false);
  const tenant = effectiveTenant(requested);
  const selection = withExecutionContext('sovereign_concierge', () =>
    loadLlmSelectionPreferences()
  );
  const envBackend = getRegisteredEnvText('KYBERION_REASONING_BACKEND')?.trim() || null;
  const persistedBackend = readPersistedReasoningBackend(
    options.envLocalPath ?? defaultEnvLocalPath()
  );
  const availability: ProviderTierAvailabilityReport = {
    ...availabilityFor(tenant, options),
    tenant_source: requested ? 'argument' : tenant ? 'ambient' : 'none',
  };
  const result = {
    selection,
    env_backend: envBackend,
    env_local_backend: persistedBackend,
    allowed_backends: listReasoningBackendChoices(),
    availability,
  };
  if (argv.includes('--json')) {
    print(JSON.stringify(result, null, 2));
    return;
  }
  print(
    [
      `Reasoning selection: ${selection ? `${selection.provider}${selection.model_id ? ` (model ${selection.model_id})` : ''}` : '(none recorded — auto-discovery)'}`,
      ...(envBackend && envBackend !== selection?.provider
        ? [`KYBERION_REASONING_BACKEND=${envBackend} (environment wins)`]
        : []),
      `Allowed backends: ${result.allowed_backends.join(', ')}`,
      ...formatAvailability(availability),
    ].join('\n')
  );
}

function select(argv: readonly string[], print: Print, options: OnboardingLlmOptions): void {
  const backend = optionValue(argv, '--backend');
  if (!backend) throw new Error('select requires --backend <mode>');
  const model = optionValue(argv, '--model');
  const input = {
    backend,
    ...(model ? { model } : {}),
    ...(options.envLocalPath ? { envLocalPath: options.envLocalPath } : {}),
  };
  if (!argv.includes('--apply')) {
    const plan = planLlmSelection(input);
    print(
      argv.includes('--json')
        ? JSON.stringify({ dry_run: true, ...plan }, null, 2)
        : [...describeSelection(plan, true), 'Re-run with --apply to record it.'].join('\n')
    );
    return;
  }
  // Attribute the audit entry to whoever asked, not the facade's elevation.
  const actor = captureAttestationInvoker().actor;
  const change = applyLlmSelection({ ...input, actor });
  print(
    argv.includes('--json')
      ? JSON.stringify({ applied: true, ...change }, null, 2)
      : describeSelection(change, false).join('\n')
  );
}

/** The mode flags of `attest`, read once and shared by the tenant and custody paths. */
interface AttestModeFlags {
  json: boolean;
  requestApproval: boolean;
  apply: boolean;
  accept: boolean;
}

function attestModeFlags(argv: readonly string[]): AttestModeFlags {
  return {
    json: argv.includes('--json'),
    requestApproval: argv.includes('--request-approval'),
    apply: argv.includes('--apply'),
    accept: argv.includes('--accept'),
  };
}

interface ParsedAttestClaim {
  provider: string;
  trainingUse: 'none' | 'used' | 'unknown';
  egress?: 'local-only';
  plan?: string;
  basis?: string;
  attestedBy?: string;
  validForDays?: number;
  approvalRequestId?: string;
}

/** The claim flags shared by tenant and custody attestations, validated at parse time. */
function parseAttestClaim(argv: readonly string[]): ParsedAttestClaim {
  const provider = optionValue(argv, '--provider')?.trim();
  if (!provider) throw new Error('attest requires --provider <provider-id>');
  const loaded = loadProviderEgressPolicy();
  const known = loaded.status === 'ok' ? Object.keys(loaded.policy.providers).sort() : [];
  if (!known.includes(provider)) {
    throw new Error(
      `Unknown --provider '${provider}'. Declared in provider-egress-policy.json: ${known.join(', ') || '(policy unavailable)'}`
    );
  }
  const trainingUse = optionValue(argv, '--training-use');
  if (trainingUse !== 'none' && trainingUse !== 'used' && trainingUse !== 'unknown') {
    throw new Error('attest requires an explicit --training-use <none|used|unknown>');
  }
  const egress = optionValue(argv, '--egress');
  if (egress !== undefined && egress !== 'local-only') {
    throw new Error("attest --egress accepts only 'local-only'");
  }
  if (egress === 'local-only' && trainingUse !== 'none') {
    throw new Error(
      "attest --egress local-only implies nothing is sent, so --training-use must be 'none'"
    );
  }
  const plan = optionValue(argv, '--plan');
  const basis = optionValue(argv, '--basis');
  const attestedBy = optionValue(argv, '--attested-by');
  // Parse-time: these values are echoed in a copy-pasteable command.
  assertPrintableCommandValue('--plan', plan);
  assertPrintableCommandValue('--basis', basis);
  assertPrintableCommandValue('--attested-by', attestedBy);
  if (trainingUse === 'none') {
    const missing = [
      !plan?.trim() ? '--plan' : '',
      !basis?.trim() ? '--basis' : '',
      !attestedBy?.trim() ? '--attested-by' : '',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `attest --training-use none requires ${missing.join(', ')} for evidence and attribution`
      );
    }
  }
  const validForRaw = optionValue(argv, '--valid-for-days');
  const validForDays = validForRaw === undefined ? undefined : Number(validForRaw);
  if (validForDays !== undefined && (!Number.isFinite(validForDays) || validForDays <= 0)) {
    throw new Error('--valid-for-days must be a finite positive number');
  }
  const approvalRequestId = optionValue(argv, '--approval-request-id');
  return {
    provider,
    trainingUse,
    ...(egress === 'local-only' ? { egress: 'local-only' as const } : {}),
    ...(plan ? { plan } : {}),
    ...(basis ? { basis } : {}),
    ...(attestedBy ? { attestedBy } : {}),
    ...(validForDays !== undefined ? { validForDays } : {}),
    ...(approvalRequestId ? { approvalRequestId } : {}),
  };
}

/**
 * `--custody`: whose statement this is. `tenant` (the default whenever
 * --tenant is given) keeps the tenant profile path; `system` / `person`
 * record the attestation for material that belongs to no tenant.
 */
function requestedCustody(argv: readonly string[]): NonTenantCustodyOwner | undefined {
  const raw = optionValue(argv, '--custody')?.trim();
  const tenantFlag = optionValue(argv, '--tenant')?.trim();
  const principal = optionValue(argv, '--principal')?.trim();
  if (raw === undefined || raw === 'tenant') {
    if (raw === 'tenant' && !tenantFlag) {
      throw new Error('--custody tenant requires --tenant <tenant-slug>');
    }
    if (principal) throw new Error('--principal applies only to --custody person');
    return undefined;
  }
  if (raw !== 'system' && raw !== 'person') {
    throw new Error(`--custody '${raw}' must be one of tenant, system, person`);
  }
  if (tenantFlag) {
    throw new Error(
      `--custody ${raw} cannot be combined with --tenant: tenant material is attested with --tenant <slug> alone`
    );
  }
  if (raw === 'system') {
    if (principal) throw new Error('--principal applies only to --custody person');
    return { kind: 'system' };
  }
  assertPrintableCommandValue('--principal', principal);
  // Validates the principal id; a single-user install leaves it out (the operator).
  const owner = deriveCustodyOwner({
    tier: 'personal',
    custody: principal ? { kind: 'person', principal_id: principal } : { kind: 'person' },
  });
  return owner as NonTenantCustodyOwner;
}

function custodyLabel(custody: NonTenantCustodyOwner): string {
  return custody.kind === 'person' && custody.principal_id
    ? `person:${custody.principal_id}`
    : custody.kind;
}

/** Open (or reuse) the human approval a custody `training_use: none` attestation needs. */
export function requestCustodyAttestationApproval(
  input: AttestCustodyProviderInput
): ProviderAttestationApprovalRequest {
  return withExecutionContext('sovereign_concierge', () =>
    requestCustodyProviderAttestationApproval(input)
  );
}

/** Record a custody attestation (an approved request is required for `none`). */
export function applyCustodyAttestation(
  input: AttestCustodyProviderInput
): CustodyProviderAttestationResult {
  return withExecutionContext('sovereign_concierge', () => attestCustodyProvider(input));
}

function attestCustody(
  flags: AttestModeFlags,
  print: Print,
  options: OnboardingLlmOptions,
  custody: NonTenantCustodyOwner,
  claim: ParsedAttestClaim
): void {
  const {
    provider,
    trainingUse,
    egress,
    plan,
    basis,
    attestedBy,
    validForDays,
    approvalRequestId,
  } = claim;
  // Material without a tenant: a tenant-bound process must use --tenant.
  const ambient = ambientTenant();
  if (ambient) {
    throw new Error(
      `--custody ${custody.kind} is refused from the active tenant scope '${ambient}': attest tenant material with --tenant ${ambient}, or unset KYBERION_TENANT.`
    );
  }
  const input: AttestCustodyProviderInput = {
    custody,
    provider,
    training_use: trainingUse,
    ...(egress === 'local-only' ? { egress: 'local-only' as const } : {}),
    ...(plan ? { plan } : {}),
    ...(basis ? { basis } : {}),
    ...(attestedBy ? { attested_by: attestedBy } : {}),
    ...(validForDays !== undefined ? { valid_for_days: validForDays } : {}),
    ...(approvalRequestId ? { approvalRequestId } : {}),
    invoker: captureCliAttestationInvoker(),
  };
  const { json } = flags;
  const label = custodyLabel(custody);

  if (flags.requestApproval) {
    const request = requestCustodyAttestationApproval(input);
    const applyCommand = [
      'pnpm',
      'onboarding',
      'llm',
      'attest',
      ...custodyCliArgs(custody),
      ...providerAttestationApplyArgs(
        {
          provider,
          training_use: trainingUse,
          plan,
          basis,
          attested_by: attestedBy,
          valid_for_days: validForDays,
        },
        request.request_id
      ),
      ...(egress === 'local-only' ? ['--egress', 'local-only'] : []),
    ]
      .map(shellQuoteArg)
      .join(' ');
    print(
      json
        ? JSON.stringify(
            { ...request, custody, apply_command: applyCommand, apply_command_shell: 'posix' },
            null,
            2
          )
        : [
            `${request.created ? 'Opened' : 'Reusing'} approval request ${request.request_id} (${request.status}${request.expires_at ? `, expires ${request.expires_at}` : ''})`,
            custody.kind === 'person'
              ? `${custody.principal_id ? `Only ${custody.principal_id}` : 'The person (on a single-user installation, the owner)'} decides — it is their own consent — with: ${request.approve_command}`
              : `A human (the installation owner) decides with: ${request.approve_command}`,
            ...(custody.kind === 'person'
              ? [
                  `Sending person material also needs the installation's no-training attestation: pnpm onboarding llm attest --custody system --provider ${provider} --training-use none ... --request-approval`,
                ]
              : []),
            `Then apply with the same values (POSIX shell: sh/bash/zsh): ${applyCommand}`,
          ].join('\n')
    );
    return;
  }

  const { apply } = flags;
  if (apply && !flags.accept) {
    throw new Error(
      'attest --apply requires --accept: the attestation is your statement about the plan’s training-use terms'
    );
  }
  if (!apply) {
    const availability = availabilityFor(undefined, options);
    const needsApproval = (trainingUse === 'none' || egress === 'local-only') && !approvalRequestId;
    const preview = {
      dry_run: true,
      attestation: { ...input, invoker: undefined },
      ...(needsApproval ? { needs_approval: 'run with --request-approval first' } : {}),
      current_availability: availability,
    };
    print(
      json
        ? JSON.stringify(preview, null, 2)
        : [
            `[dry-run] would attest custody=${label} provider=${provider} training_use=${trainingUse}`,
            ...formatAvailability(availability),
            needsApproval
              ? 'training_use none opens egress for material without a tenant: run with --request-approval, have a human approve it, then --apply --accept --approval-request-id <id>.'
              : 'Re-run with --apply --accept to record it.',
          ].join('\n')
    );
    return;
  }

  const recorded = applyCustodyAttestation(input);
  const availability = availabilityFor(undefined, options);
  const output = {
    applied: true,
    custody,
    provider,
    attestation: recorded.attestation,
    store_path: recorded.store_path,
    ...(recorded.approval ? { approval: recorded.approval } : {}),
    availability,
  };
  print(
    json
      ? JSON.stringify(output, null, 2)
      : [
          `Attested custody=${label} provider=${provider} training_use=${recorded.attestation.training_use}${recorded.attestation.expires_at ? ` (expires ${recorded.attestation.expires_at})` : ''}`,
          `Recorded in ${recorded.store_path}; audit action provider.attest_custody${recorded.approval ? ` (approved by ${recorded.approval.approved_by}, request ${recorded.approval.request_id})` : ''}`,
          ...formatAvailability(availability),
        ].join('\n')
  );
}

function attest(argv: readonly string[], print: Print, options: OnboardingLlmOptions): void {
  const custody = requestedCustody(argv);
  const claim = parseAttestClaim(argv);
  const flags = attestModeFlags(argv);
  if (custody) return attestCustody(flags, print, options, custody, claim);
  if (!optionValue(argv, '--tenant')?.trim()) {
    throw new Error(
      '--tenant <tenant-slug> is required (or --custody system|person for material without a tenant)'
    );
  }
  const tenant = requireTenant(argv, true)!;
  const { provider, plan, basis, approvalRequestId } = claim;
  const trainingUse = claim.trainingUse;
  const attestedBy = claim.attestedBy;
  const validForDays = claim.validForDays;
  if (claim.egress === 'local-only') {
    throw new Error(
      '--egress is a custody claim (the installation states the provider never leaves this machine); use --custody system'
    );
  }
  // Capture who asked (and their tenant binding) before any elevation.
  const input: ProviderAttestationInput = {
    tenant,
    provider,
    training_use: trainingUse,
    ...(plan ? { plan } : {}),
    ...(basis ? { basis } : {}),
    ...(attestedBy ? { attested_by: attestedBy } : {}),
    ...(validForDays !== undefined ? { valid_for_days: validForDays } : {}),
    ...(approvalRequestId ? { approvalRequestId } : {}),
    invoker: captureCliAttestationInvoker(),
    ...(options.tenantRegistryRootDir
      ? { tenantRegistryRootDir: options.tenantRegistryRootDir }
      : {}),
  };
  const { json } = flags;

  if (flags.requestApproval) {
    const decision = previewProviderAttestation(input);
    if (decision.status === 'delegated') {
      const applyCommand = tenantAttestationApplyCommand(input);
      print(
        json
          ? JSON.stringify(
              {
                decision,
                approval_created: false,
                apply_command: applyCommand,
                apply_command_shell: 'posix',
              },
              null,
              2
            )
          : `Delegated by charter ${decision.delegation.charter_id}. Apply with: ${applyCommand}`
      );
      return;
    }
    const request = requestProviderAttestationApproval(input);
    // Print every bound value verbatim and shell-quoted: the approval is
    // hash-bound to plan/basis/attested_by/valid_for_days, so the command
    // must apply as-is when pasted.
    const applyCommand = tenantAttestationApplyCommand(input, request.request_id);
    const delegationGrant = attestationDelegationGrant(input);
    print(
      json
        ? JSON.stringify(
            {
              ...request,
              apply_command: applyCommand,
              apply_command_shell: 'posix',
              ...(delegationGrant ? { delegation_grant: delegationGrant } : {}),
            },
            null,
            2
          )
        : [
            `${request.created ? 'Opened' : 'Reusing'} approval request ${request.request_id} (${request.status}${request.expires_at ? `, expires ${request.expires_at}` : ''})`,
            `A human decides with: ${request.approve_command}`,
            `Then apply with the same values (POSIX shell: sh/bash/zsh): ${applyCommand}`,
            ...(delegationGrant
              ? [DELEGATION_HINT, `delegation_grant: ${JSON.stringify(delegationGrant)}`]
              : []),
          ].join('\n')
    );
    return;
  }

  const { apply } = flags;
  if (apply && !flags.accept) {
    throw new Error(
      'attest --apply requires --accept: the attestation is your statement about the plan’s training-use terms'
    );
  }
  if (!apply) {
    const availability = availabilityFor(effectiveTenant(tenant), options);
    const decision = previewProviderAttestation(input);
    const delegationGrant = attestationDelegationGrant(input);
    const applyCommand =
      decision.status === 'direct' || decision.status === 'delegated'
        ? tenantAttestationApplyCommand(input, approvalRequestId)
        : undefined;
    const preview = {
      dry_run: true,
      attestation: { ...input, invoker: undefined },
      decision,
      ...(applyCommand ? { apply_command: applyCommand, apply_command_shell: 'posix' } : {}),
      ...(decision.status === 'interactive'
        ? {
            needs_approval:
              'Use --request-approval for this claim or authorize its exact target in an accountability charter.',
            ...(delegationGrant ? { delegation_grant: delegationGrant } : {}),
          }
        : {}),
      current_availability: availability,
    };
    print(
      json
        ? JSON.stringify(preview, null, 2)
        : [
            `[dry-run] would attest tenant=${tenant} provider=${provider} training_use=${trainingUse}`,
            ...formatAvailability(availability),
            ...(decision.status === 'blocked'
              ? [`Blocked: ${decision.reason}`]
              : decision.status === 'interactive'
                ? [
                    preview.needs_approval,
                    ...(delegationGrant
                      ? [DELEGATION_HINT, `delegation_grant: ${JSON.stringify(delegationGrant)}`]
                      : []),
                  ]
                : [
                    ...(decision.status === 'delegated'
                      ? [`Delegated by charter ${decision.delegation.charter_id}.`]
                      : []),
                    `Apply with: ${applyCommand}`,
                  ]),
          ].join('\n')
    );
    return;
  }

  const recorded = applyProviderAttestation(input);
  const availability = availabilityFor(tenant, options);
  const delegationGrant = attestationDelegationGrant(input);
  const output = {
    applied: true,
    tenant,
    provider,
    attestation: recorded.attestation,
    profile_path: recorded.profile_path,
    ...(recorded.approval ? { approval: recorded.approval } : {}),
    ...(recorded.delegation ? { delegation: recorded.delegation } : {}),
    ...(delegationGrant && !recorded.delegation ? { delegation_grant: delegationGrant } : {}),
    availability,
  };
  print(
    json
      ? JSON.stringify(output, null, 2)
      : [
          `Attested tenant=${tenant} provider=${provider} training_use=${recorded.attestation.training_use}${recorded.attestation.expires_at ? ` (expires ${recorded.attestation.expires_at})` : ''}`,
          `Recorded in ${recorded.profile_path}; audit action tenant.attest_provider${recorded.approval ? ` (approved by ${recorded.approval.approved_by}, request ${recorded.approval.request_id})` : ''}${recorded.delegation ? ` (delegated via charter ${recorded.delegation.charter_id}, ${recorded.delegation.scope_kind} scope)` : ''}`,
          ...(delegationGrant && !recorded.delegation ? [DELEGATION_HINT] : []),
          ...formatAvailability(availability),
        ].join('\n')
  );
}

export function main(
  argv: string[] = [],
  print: Print = () => undefined,
  options: OnboardingLlmOptions = {}
): void | Promise<void> {
  const verb = argv[0];
  if (!verb || !(VERBS as readonly string[]).includes(verb)) {
    if (verb && verb !== 'help' && verb !== '--help' && verb !== '-h') {
      throw new Error(`Unknown onboarding llm subcommand '${verb}'.\n${onboardingLlmUsage()}`);
    }
    print(onboardingLlmUsage());
    return;
  }
  const { handled, argv: rest } = guardCliArgsNormalized(argv.slice(1), SPECS[verb as Verb], print);
  if (handled) return;
  if (verb === 'show') return show(rest, print, options);
  if (verb === 'select') return select(rest, print, options);
  if (verb === 'probe-local') return probeLocal(rest, print);
  if (verb === 'attest-installed') return attestInstalled(rest, print, options);
  if (verb === 'account') return showProviderAccounts(rest, print);
  return attest(rest, print, options);
}

type InstalledAttestationResult = {
  provider: AccountProvider;
  status:
    | 'not_reviewed'
    | 'cli_unavailable'
    | 'plan_unavailable'
    | 'already_registered'
    | 'blocked'
    | 'would_register'
    | 'registered';
  plan?: string;
  observed_plan?: string;
  cli_failure?: AccountReading['cli_failure'];
  account_failure?: AccountReading['account_failure'];
  reason?: string;
};

const CLI_CHECK_FAILURE_HINTS: Record<NonNullable<AccountReading['cli_failure']>, string> = {
  version_failed: 'The CLI version check failed. Run the CLI version command in this environment.',
  version_timeout:
    'The CLI version check timed out. Check whether the CLI starts promptly, then try again.',
  probe_start_failed:
    'The CLI check could not start. Check binary configuration and process permissions.',
};

const ACCOUNT_FAILURE_HINTS: Record<NonNullable<AccountReading['account_failure']>, string> = {
  interactive_required:
    'Open Grok in a trusted directory and run /usage inside its interactive session.',
  terminal_unavailable:
    'The account check could not open a local terminal. Verify that the CLI can start interactively in this environment.',
  terminal_exited:
    'The local CLI closed before reporting an account. Open it interactively and check whether it requires setup, login or directory trust.',
  timeout: 'The account check timed out. Retry in the same environment where the CLI is signed in.',
  output_limit:
    'The account check exceeded its output limit. Check the CLI installation and configuration.',
};

function attestInstalledAccount(
  provider: AccountProvider,
  account: AccountReading | null,
  scope: Pick<ProviderAttestationInput, 'tenant' | 'invoker' | 'tenantRegistryRootDir'>,
  apply: boolean,
  planUnavailableHint: string
): InstalledAttestationResult {
  if (!account) {
    return {
      provider,
      status: 'cli_unavailable',
      reason: 'Check the CLI installation and binary configuration.',
    };
  }
  if (account.cli_failure) {
    return {
      provider,
      status: 'cli_unavailable',
      cli_failure: account.cli_failure,
      reason: CLI_CHECK_FAILURE_HINTS[account.cli_failure],
    };
  }
  if (account.status !== 'available' || !account.plan) {
    const { account_failure } = account;
    return {
      provider,
      status: 'plan_unavailable',
      ...(account_failure ? { account_failure } : {}),
      reason: account_failure ? ACCOUNT_FAILURE_HINTS[account_failure] : planUnavailableHint,
    };
  }

  const { plan } = account;
  const input: ProviderAttestationInput = {
    ...scope,
    provider,
    plan,
    training_use: 'unknown',
    basis: 'local-cli-account-probe',
    ifAbsent: true,
  };
  const refused = (reason: string): InstalledAttestationResult =>
    reason.startsWith('[PROVIDER_ATTESTATION_EXISTS]')
      ? { provider, observed_plan: plan, status: 'already_registered' }
      : { provider, plan, status: 'blocked', reason };

  if (!apply) {
    const decision = previewProviderAttestation(input);
    return decision.status === 'direct'
      ? { provider, plan, status: 'would_register' }
      : refused(
          'reason' in decision ? decision.reason : 'Attestation requires further authorization.'
        );
  }

  try {
    applyProviderAttestation(input);
    return { provider, plan, status: 'registered' };
  } catch (error) {
    return refused(error instanceof Error ? error.message : String(error));
  }
}

async function attestInstalled(
  argv: readonly string[],
  print: Print,
  options: OnboardingLlmOptions
): Promise<void> {
  const tenant = effectiveTenant(requireTenant(argv, true))!;
  const { apply, accept, json } = attestModeFlags(argv);
  if (apply && !accept) throw new Error('attest-installed --apply requires --accept');
  const expectedToken = optionValue(argv, '--review-token');
  if (apply && !expectedToken) {
    throw new Error('attest-installed --apply requires --review-token from a dry-run');
  }
  if (!apply && expectedToken) throw new Error('--review-token requires --apply');
  const { ACCOUNT_PROVIDERS, accountPlanUnavailableHint, inspectInstalledAccount } =
    await import('./onboarding_provider_account.js');
  const requested = optionValue(argv, '--provider');
  const provider = ACCOUNT_PROVIDERS.find((id) => id === requested);
  if (requested && !provider) {
    throw new Error(
      `Unknown account provider '${requested}'. Choose ${ACCOUNT_PROVIDERS.join(', ')}.`
    );
  }
  if (apply && provider)
    throw new Error('--apply takes the provider selection from --review-token');
  const tokenMatch =
    expectedToken && /^[a-f0-9]{64}\.([a-z0-9_-]+(?:,[a-z0-9_-]+)*)$/.exec(expectedToken);
  const reviewedIds = tokenMatch ? tokenMatch[1].split(',') : [];
  const reviewed = new Set(reviewedIds);
  const selected = apply
    ? ACCOUNT_PROVIDERS.filter((id) => reviewed.has(id))
    : provider
      ? [provider]
      : ACCOUNT_PROVIDERS;
  if (apply && (!tokenMatch || selected.length !== reviewedIds.length)) {
    throw new Error('Invalid --review-token. Use the token printed by attest-installed dry-run.');
  }
  const invoker = captureCliAttestationInvoker();
  withExecutionContext(
    'sovereign_concierge',
    () =>
      assertTenantOperational(
        showTenant(tenant, { rootDir: options.tenantRegistryRootDir }),
        'provider attestation'
      ),
    undefined,
    tenant
  );
  const accounts = new Map(
    await Promise.all(
      selected.map(async (provider) => [provider, await inspectInstalledAccount(provider)] as const)
    )
  );
  const makeReviewToken = (providers: readonly AccountProvider[]) => {
    const ids = [...providers].sort();
    const observations = ids.map((provider) => {
      const account = accounts.get(provider);
      return [provider, account?.status ?? null, account?.plan ?? null];
    });
    const digest = createHash('sha256')
      .update(JSON.stringify(['attest-installed-v2', tenant, observations]))
      .digest('hex');
    return `${digest}.${ids.join(',')}`;
  };
  if (apply && makeReviewToken(selected) !== expectedToken) {
    const providerArg = selected.length === 1 ? ` --provider ${shellQuoteArg(selected[0])}` : '';
    const preview_command = `pnpm onboarding llm attest-installed --tenant ${shellQuoteArg(tenant)}${providerArg}`;
    const message = 'Reviewed CLI plans changed since the preview.';
    print(
      json
        ? JSON.stringify({ tenant, status: 'review_changed', message, preview_command }, null, 2)
        : `${message} Review again with: ${preview_command}`
    );
    throw new ScriptExitError(1);
  }

  const scope = { tenant, invoker, tenantRegistryRootDir: options.tenantRegistryRootDir };
  const displayed = provider ? [provider] : ACCOUNT_PROVIDERS;
  const results = displayed.map<InstalledAttestationResult>((provider) =>
    accounts.has(provider)
      ? attestInstalledAccount(
          provider,
          accounts.get(provider) ?? null,
          scope,
          apply,
          accountPlanUnavailableHint(provider)
        )
      : { provider, status: 'not_reviewed' }
  );
  const candidates = results
    .filter((result) => result.status === 'would_register')
    .map((result) => result.provider);
  const reviewToken = candidates.length ? makeReviewToken(candidates) : undefined;
  const applyCommand = reviewToken
    ? `pnpm onboarding llm attest-installed --tenant ${shellQuoteArg(tenant)} --apply --accept --review-token ${reviewToken}`
    : undefined;
  const nextStep = applyCommand
    ? `Apply reviewed plans with: ${applyCommand}`
    : 'No new plans to register.';
  print(
    json
      ? JSON.stringify(
          {
            tenant,
            dry_run: !apply,
            training_use: 'unknown',
            ...(reviewToken ? { review_token: reviewToken } : {}),
            ...(applyCommand ? { apply_command: applyCommand } : {}),
            results,
          },
          null,
          2
        )
      : [
          `${tenant} CLI attestation ${apply ? 'registration' : 'preview'} (training-use: unknown)`,
          ...results.map(
            (result) =>
              `${result.provider}: ${result.status}${result.plan ? ` (${result.plan})` : ''}${result.observed_plan ? ` (observed: ${result.observed_plan})` : ''}${result.reason ? ` — ${result.reason}` : ''}`
          ),
          ...(!apply ? [nextStep] : []),
        ].join('\n')
  );
  if (results.some((result) => result.status === 'blocked')) throw new ScriptExitError(1);
}

async function showProviderAccounts(argv: readonly string[], print: Print): Promise<void> {
  const { ACCOUNT_PROVIDERS, inspectProviderAccount } =
    await import('./onboarding_provider_account.js');
  const selected = optionValue(argv, '--provider') ?? 'codex';
  const provider = ACCOUNT_PROVIDERS.find((item) => item === selected);
  if (!provider && selected !== 'all') {
    throw new Error(
      `Unknown account provider '${selected}'. Choose ${ACCOUNT_PROVIDERS.join(', ')}, or all.`
    );
  }
  const accounts = await Promise.all(
    (provider ? [provider] : ACCOUNT_PROVIDERS).map((item) => inspectProviderAccount(item))
  );
  if (hasCliFlag(argv, '--json')) {
    const readings = accounts.map((account) =>
      account.account_failure
        ? { ...account, next_action: ACCOUNT_FAILURE_HINTS[account.account_failure] }
        : account
    );
    print(JSON.stringify(provider ? readings[0] : readings, null, 2));
  } else {
    print(
      [
        ...accounts.map((account) => {
          if (account.status === 'unavailable') {
            const hint = account.account_failure
              ? ACCOUNT_FAILURE_HINTS[account.account_failure]
              : 'Check CLI installation, login, and process permissions.';
            return `${account.provider} account check unavailable. ${hint}`;
          }
          const usage = account.usage ? `, usage: ${JSON.stringify(account.usage)}` : '';
          return `${account.provider} account: ${account.account_type ?? 'unavailable'}, plan: ${account.plan ?? 'unavailable'}${usage}`;
        }),
        'Training use remains unknown. Confirm the applicable data controls separately.',
      ].join('\n')
    );
  }
  if (accounts.every((account) => account.status === 'unavailable')) throw new ScriptExitError(1);
}

async function probeLocal(argv: readonly string[], print: Print): Promise<void> {
  const { probeLocalDelegation } = await import('./onboarding_llm_probe_local.js');
  const result = await probeLocalDelegation({
    url: optionValue(argv, '--url'),
    model: optionValue(argv, '--model'),
    timeoutMs: optionValue(argv, '--timeout-ms'),
  });
  print(
    hasCliFlag(argv, '--json')
      ? JSON.stringify(result, null, 2)
      : `Local delegation: ${result.status} (${result.provider})\n${result.next_step}`
  );
  if (result.status !== 'passed') throw new ScriptExitError(1);
}
