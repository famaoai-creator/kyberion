/**
 * `pnpm provider:install` — approval-mediated managed provider declarations
 * (skeleton; design: knowledge/product/architecture/provider-managed-install.md).
 *
 * Declares the egress facts of a third-party provider the shipped
 * `provider-egress-policy.json` does not know. Every install needs an
 * approved, hash-bound, single-use human request decided by the
 * installation owner:
 *
 *   pnpm provider:install --provider acme-llm --egress external-api \
 *     --endpoint-domain api.acme.example [--endpoint-domain acme.example] \
 *     --basis "vendor docs <url>" --attested-by human:<owner> --request-approval
 *   pnpm kyberion approvals --approve <request-id>
 *   pnpm provider:install ...same values... --apply --approval-request-id <request-id>
 *
 * `local-only` declares the provider never leaves this machine (loopback
 * runtime) and takes no endpoint domains; `external-api` requires at least
 * one. Contract claims (`training_use`) are NOT declarable here — they stay
 * with `pnpm onboarding llm attest`.
 *
 *   pnpm provider:install --list [--json]
 */
import { withExecutionContext } from '@agent/core/authority';
import { cliApprovalRequester } from './lib/cli/cli-approval-requester.js';
import { captureAttestationInvoker } from '@agent/core/organization/tenant-governance';
import {
  installManagedProvider,
  managedProviderInstallRequestCommand,
  requestManagedProviderInstallApproval,
  type InstallManagedProviderInput,
} from '@agent/core/provider/provider-managed-install-governance';
import {
  listManagedProviderDeclarations,
  managedProviderInstallRelativePath,
} from '@agent/core/provider/provider-managed-install';
import { defineScript, isDirectScript } from './lib/harness.js';

function optionValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

function optionValues(argv: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  }
  return out;
}

function captureInvoker() {
  const invoker = captureAttestationInvoker();
  try {
    return { ...invoker, approvalRequester: cliApprovalRequester(invoker.actor) };
  } catch (error) {
    return {
      ...invoker,
      approvalRequesterError: error instanceof Error ? error.message : String(error),
    };
  }
}

export const providerInstallScript = defineScript({
  name: 'provider:install',
  flags: [],
  run(context): void {
    const argv = context.argv;
    const print = context.print;
    const json = context.json;
    if (argv.includes('--list')) {
      const { declarations, error } = withExecutionContext('sovereign_concierge', () =>
        listManagedProviderDeclarations()
      );
      print(
        json
          ? JSON.stringify(
              { store: managedProviderInstallRelativePath(), declarations, error },
              null,
              2
            )
          : [
              `store: ${managedProviderInstallRelativePath()}`,
              ...(error ? [`read error: ${error}`] : []),
              ...Object.values(declarations).map(
                (d) =>
                  `${d.provider} — ${d.egress}${d.endpoint_domains?.length ? ` (${d.endpoint_domains.join(', ')})` : ''} declared ${d.declared_at} by ${d.approval.approved_by}`
              ),
            ].join('\n')
      );
      return;
    }

    const provider = optionValue(argv, '--provider')?.trim();
    const egress = optionValue(argv, '--egress');
    if (!provider) throw new Error('provider:install requires --provider <id>');
    if (egress !== 'external-api' && egress !== 'local-only') {
      throw new Error('provider:install requires --egress <external-api|local-only>');
    }
    const input: InstallManagedProviderInput = {
      provider,
      egress,
      endpoint_domains: optionValues(argv, '--endpoint-domain'),
      ...(optionValue(argv, '--basis') ? { basis: optionValue(argv, '--basis') } : {}),
      ...(optionValue(argv, '--attested-by')
        ? { attested_by: optionValue(argv, '--attested-by') }
        : {}),
      ...(optionValue(argv, '--approval-request-id')
        ? { approvalRequestId: optionValue(argv, '--approval-request-id') }
        : {}),
      invoker: captureInvoker(),
    };

    const apply = argv.includes('--apply');
    if (argv.includes('--request-approval')) {
      if (apply) throw new Error('--request-approval and --apply are exclusive');
      const request = withExecutionContext('sovereign_concierge', () =>
        requestManagedProviderInstallApproval(input)
      );
      const applyCommand = `${managedProviderInstallRequestCommand(input).replace(/ --request-approval$/, '')} --apply --approval-request-id ${request.request_id}`;
      print(
        json
          ? JSON.stringify(
              { ...request, apply_command: applyCommand, apply_command_shell: 'posix' },
              null,
              2
            )
          : [
              `${request.created ? 'Opened' : 'Reusing'} approval request ${request.request_id} (${request.status}${request.expires_at ? `, expires ${request.expires_at}` : ''})`,
              `A human (the installation owner) decides with: ${request.approve_command}`,
              `Then apply with the same values (POSIX shell): ${applyCommand}`,
            ].join('\n')
      );
      return;
    }
    if (!apply) {
      const request = managedProviderInstallRequestCommand(input);
      print(
        json
          ? JSON.stringify(
              {
                dry_run: true,
                declaration: { ...input, invoker: undefined },
                request_command: request,
              },
              null,
              2
            )
          : ['dry run — nothing written.', `Open the approval request with: ${request}`].join('\n')
      );
      return;
    }
    const result = withExecutionContext('sovereign_concierge', () => installManagedProvider(input));
    print(
      json
        ? JSON.stringify(result, null, 2)
        : [
            `declared ${result.provider} (${result.declaration.egress}) in ${result.store_path}`,
            `approval: ${result.approval?.request_id} by ${result.approval?.approved_by}`,
          ].join('\n')
    );
  },
});

if (
  isDirectScript(import.meta.url, 'provider_install.ts') ||
  isDirectScript(import.meta.url, 'provider_install.js')
)
  void providerInstallScript();
