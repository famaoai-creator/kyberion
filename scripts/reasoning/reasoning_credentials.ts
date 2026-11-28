import {
  listReasoningApiProviders,
  requireReasoningApiProvider,
  requireReasoningApiProofAdapter,
  isReasoningApiModel,
  resolveReasoningApiModel,
  resolveReasoningApiKey,
  verifyReasoningApiCredential,
  matchesReasoningCredentialVersion,
  resolveOpenAiWorkloadIdentityFromEnv,
} from '@agent/core/reasoning/reasoning-api-credentials';
import { pathResolver } from '@agent/core/path-resolver';
import {
  CREDENTIAL_PLANS,
  CREDENTIAL_SERVICES,
  credentialServiceBackends,
} from '@agent/core/secret/credential-allocations';
import { withSecretResolutionSession } from '@agent/core/foundation/secret-resolution-session';
import { credentialExecutionIdentity } from '@agent/core/foundation/credential-binding';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { hasHelpFlag } from '../lib/cli/cli-guard.js';
import { partitionedScopedPath } from '@agent/core/physical-namespace';
import { PARTITIONED_RUNTIME_STATE_ROOTS } from '@agent/core/storage-layout';
import { currentScope } from '@agent/core/scope-context';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';
import { runSecretCli } from '../secret/secret_introduce.js';
import {
  ALLOCATION_ACTIONS,
  runCredentialAllocationCommand,
} from './reasoning_credential_allocations.js';
import {
  persistReasoningBackend,
  persistEnvValue,
  readPersistedEnvValue,
} from './reasoning_backend_selection.js';

/**
 * Proof location in the registered `api_verification` root:
 * `<root>/<tier>/<tenant>/…` for a tenant scope (tier-guarded, offboarded with
 * the tenant), `<root>/system/…` for operator scope. Proofs are only accepted
 * for 15 minutes, so pre-migration `tenants/<slug>/` copies are not read back;
 * tenant offboarding still removes them (PHYSICAL_LEGACY_TENANT_STATE_ROOTS).
 */
export function verificationPath(provider: string): string {
  return pathResolver.rootResolve(
    partitionedScopedPath(
      PARTITIONED_RUNTIME_STATE_ROOTS.api_verification,
      currentScope(),
      `${requireReasoningApiProvider(provider).mode}.json`
    )
  );
}

export function parseCredentialArgs(args: string[]) {
  const argv = args.filter((arg) => !['--', '--json', '--quiet'].includes(arg));
  if (!argv.length || hasHelpFlag(argv)) return { action: 'help' as const };
  const action = argv.shift();
  if (!['register', 'status', 'verify'].includes(action ?? ''))
    throw new Error('Choose register, status, or verify.');
  let provider = '';
  let model: string | undefined;
  let activate = false;
  let allowPaid = false;
  const seen = new Set<string>();
  while (argv.length) {
    const flag = argv.shift()!;
    if (seen.has(flag)) throw new Error('Duplicate option.');
    seen.add(flag);
    if (flag === '--provider') provider = argv.shift() ?? '';
    else if (flag === '--model') model = argv.shift();
    else if (flag === '--activate') activate = true;
    else if (flag === '--allow-paid') allowPaid = true;
    else throw new Error('Unknown option. Never put a key on argv.');
  }
  requireReasoningApiProvider(provider);
  if (model && !isReasoningApiModel(model)) throw new Error('Invalid model.');
  if (action !== 'register' && activate) throw new Error('--activate is only valid for register.');
  if (action !== 'verify' && allowPaid) throw new Error('--allow-paid is only valid for verify.');
  if (action === 'status' && model) throw new Error('--model is not valid for status.');
  if (action === 'verify' && !model) throw new Error('Verification requires --model.');
  return { action, provider, model, activate, allowPaid };
}

export async function runCredentialCommand(
  args: string[],
  print: (value: string) => void = console.log
): Promise<number> {
  return withSecretResolutionSession(() => runCredentialCommandImpl(args, print));
}
async function runCredentialCommandImpl(
  rawArgs: string[],
  print: (value: string) => void
): Promise<number> {
  const args = rawArgs.filter((arg) => !['--', '--json', '--quiet'].includes(arg));
  // `register` stays the personal API-key registration unless it names a custody (design §7).
  const custodyRegister =
    args[0] === 'register' &&
    args.some((arg) => arg === '--custody' || arg.startsWith('--custody='));
  if (
    (args[0] === 'register' ? custodyRegister : ALLOCATION_ACTIONS.has(args[0] ?? '')) &&
    !hasHelpFlag(args)
  ) {
    try {
      return await runCredentialAllocationCommand(args, print);
    } catch (error) {
      if (error instanceof ScriptExitError) throw error;
      // Grant lifecycle refusals (revoked, past the extension grace, wrong approval)
      // carry no secret material and name the next step; show them as-is.
      if (error instanceof Error && error.name === 'GrantError')
        throw new ScriptExitError(1, error.message);
      if (error instanceof Error && error.message.startsWith('[CREDENTIAL_ALLOCATION_DENIED]'))
        throw new ScriptExitError(
          1,
          'No usable allocation. Run allocations/check, complete human approval, or renew an expired/revoked grant.'
        );
      if (error instanceof Error && error.message.startsWith('[CREDENTIAL_BINDING_UNAVAILABLE]'))
        throw new ScriptExitError(
          1,
          'Task binding rejected. Check the current claim/scope, approval and stored key. No operator fallback was used.'
        );
      // Classified refusals ([CREDENTIAL_OWNER_REQUIRED], [ROLE_TENANT_SCOPE_MISMATCH], …)
      // name the failed precondition and carry no secret material; show the code
      // and its first line so the owner is not left guessing.
      const classified =
        error instanceof Error
          ? /^\[[A-Z0-9_]+\][^\n]{0,300}/u.exec(error.message)?.[0]
          : undefined;
      throw new ScriptExitError(
        1,
        `Allocation command failed${classified ? `: ${classified}` : ''}. Check the tenant, approval, active mission/project, and --help. No key value is accepted on argv.`
      );
    }
  }
  const options = parseCredentialArgs(args);
  if (options.action === 'help') {
    print(
      'pnpm kyberion reasoning credentials register|status|verify --provider <provider> [--model <model>] [--activate] [--allow-paid]'
    );
    print(
      `Providers: ${listReasoningApiProviders()
        .map((provider) => provider.mode)
        .join(', ')}`
    );
    print(
      'Registration uses the governed secret introduction flow and hidden terminal input. Verification sends one synthetic request (128 output tokens); --allow-paid authorizes possible charges.'
    );
    print(
      'Claude subscription: run claude setup-token, then register --custody person --service claude-subscription --plan pro and enter the token in the hidden prompt. This credential is used by claude-cli.'
    );
    print(
      'OpenAI workload identity: set the installation workload IDs and projected JWT file, then run status --provider openai. See the Commands Guide.'
    );
    print(
      'Tenant allocation: assign --provider <provider> --tenant <tenant> --purpose <text> [--days 30] [--approval <id>]'
    );
    print(
      `Custody credential: register --custody person|tenant [--owner <tenant>] --service ${Object.keys(
        CREDENTIAL_SERVICES
      ).join('|')} [--label <l>] [--plan ${CREDENTIAL_PLANS.join(
        '|'
      )}] [--token-expires YYYY-MM-DD] [--contract-tenant <t>] [--from-file <path>] [--approval <id>] (replacing a tenant value needs owner approval)`
    );
    print(
      `Lend to a tenant: assign --tenant <borrower> --credential <custody>:<owner>:<service>[:<label>] [--backends ${credentialServiceBackends().join(
        ','
      )}] [--budget-usd <n>] --purpose <text> [--approval <id>] (terms come from the registered record; --plan/--token-expires/--contract-tenant only check it; --provider <p> = person API key, legacy). A consumer token needs pnpm tenant personal-owner first.`
    );
    print('Usage: usage --tenant <borrower> [--month YYYY-MM]');
    print('Inspect: allocations --tenant <tenant>; check --provider <provider> --tenant <tenant>');
    print('Revoke: revoke --tenant <tenant> --grant <grant_id> --reason <text>');
    print(
      'Extend (same grant, owner approval): extend --tenant <tenant> --grant <grant_id> [--days 30] [--approval <id>]'
    );
    print(
      'Task proof: probe --tenant <tenant> --provider <provider> --mission <active_mission> --model <model> --allow-paid'
    );
    return 0;
  }
  const descriptor = requireReasoningApiProvider(options.provider);
  const federation =
    descriptor.adapter === 'openai-responses' ? resolveOpenAiWorkloadIdentityFromEnv() : undefined;
  if (federation && federation.status !== 'not_configured') {
    if (options.action === 'status') {
      const configured = federation.status === 'configured';
      print(
        JSON.stringify({
          provider: options.provider,
          authentication: 'workload_identity',
          status: federation.status,
          configured,
          verified: false,
        })
      );
      return configured ? 0 : 1;
    }
    if (options.action === 'register') {
      throw new ScriptExitError(
        1,
        'Workload identity is selected for this installation. Remove the workload identity settings before registering an API key.'
      );
    }
  }
  if (options.action === 'status') {
    let configured = false;
    let verified = false;
    try {
      const key = await resolveReasoningApiKey(options.provider);
      configured = Boolean(key);
      const proof = readJsonIfPresent<Record<string, unknown>>(verificationPath(options.provider));
      const identity = credentialExecutionIdentity();
      const execution = proof?.execution as Record<string, unknown> | undefined;
      const proofProvider =
        typeof proof?.provider === 'string'
          ? requireReasoningApiProvider(proof.provider).mode
          : undefined;
      const age =
        typeof proof?.checked_at === 'string' ? Date.now() - Date.parse(proof.checked_at) : NaN;
      verified = Boolean(
        key &&
        proof?.status === 'success' &&
        proofProvider === descriptor.mode &&
        proof.transport === 'secure-fetch' &&
        typeof proof.endpoint === 'string' &&
        proof.endpoint.startsWith(`${descriptor.api_proof!.base_url.replace(/\/+$/u, '')}/`) &&
        proof.model === resolveReasoningApiModel(options.provider) &&
        age >= 0 &&
        age <= 15 * 60_000 &&
        execution?.kind === (identity.tenantSlug ? 'tenant' : 'operator') &&
        execution?.tenant === identity.tenantSlug &&
        execution?.mission === identity.missionId &&
        execution?.task === identity.taskId &&
        matchesReasoningCredentialVersion(key, proof.credential_version)
      );
    } catch {
      /* metadata only */
    }
    print(JSON.stringify({ provider: options.provider, configured, verified }));
    return configured ? 0 : 1;
  }
  requireReasoningApiProofAdapter(options.provider);
  if (options.action === 'register') {
    if (credentialExecutionIdentity().tenantSlug)
      throw new ScriptExitError(
        1,
        'Key registration requires an operator scope; tenant execution cannot mutate personal credentials.'
      );
    const keys = descriptor.model_env_keys ?? [];
    const model = resolveReasoningApiModel(
      options.provider,
      options.model ||
        keys.map((key) => process.env[key]?.trim()).find(Boolean) ||
        keys.map((key) => readPersistedEnvValue(key)).find(Boolean)
    );
    if (options.activate && (!model || !isReasoningApiModel(model)))
      throw new Error('Select a model or configure an existing model before activation.');
    const identity = descriptor.secret_refs![0]!;
    const result = await runSecretCli(
      ['introduce', identity.service_id, identity.secret_key, '--json'],
      { print }
    );
    if (result.status !== 'applied') return 1;
    if (options.model && keys[0]) persistEnvValue(keys[0], options.model);
    const urlEnv = descriptor.api_proof?.runtime_url_env;
    if (
      options.activate &&
      urlEnv &&
      !process.env[urlEnv]?.trim() &&
      !readPersistedEnvValue(urlEnv)
    )
      persistEnvValue(urlEnv, descriptor.api_proof!.base_url);
    if (options.activate) persistReasoningBackend(descriptor.mode);
    print(
      JSON.stringify({
        provider: options.provider,
        status: 'registered',
        activated: options.activate,
        verified: false,
      })
    );
    return 0;
  }
  const result = await verifyReasoningApiCredential({
    provider: options.provider,
    model: options.model!,
    allowPaid: options.allowPaid,
  });
  if (!federation || federation.status === 'not_configured') {
    writeJson(verificationPath(options.provider), result);
  }
  print(JSON.stringify(result));
  return result.status === 'success' ? 0 : 1;
}
export const runReasoningCredentials = defineScript({
  name: 'reasoning:credentials',
  flags: ['json', 'quiet'],
  run: async ({ argv, print }) => {
    try {
      const code = await runCredentialCommand(argv, (value) => print(value));
      if (code) {
        const action = argv.find((arg) => !arg.startsWith('--'));
        const next =
          action === 'check'
            ? 'No usable local allocation. Request approval with assign, apply it, then repeat check.'
            : action === 'probe'
              ? 'Tenant task proof failed. Inspect proof.code and the WorkItem attempt; no retry or fallback was used.'
              : action === 'status'
                ? 'Credential unavailable in this scope. Register in operator scope or use an approved tenant task binding.'
                : action === 'register'
                  ? 'Secret introduction is pending or incomplete. Follow the approval instructions before activation.'
                  : 'API proof failed. Inspect the metadata code and the credential troubleshooting guide.';
        throw new ScriptExitError(code, next);
      }
    } catch (error) {
      if (error instanceof ScriptExitError) throw error;
      throw new ScriptExitError(
        1,
        'Credential command failed. Check provider/model configuration, terminal access, secret permissions, and --help.'
      );
    }
  },
});
if (
  isDirectScript(import.meta.url, 'reasoning_credentials.ts') ||
  isDirectScript(import.meta.url, 'reasoning_credentials.js')
)
  void runReasoningCredentials();
