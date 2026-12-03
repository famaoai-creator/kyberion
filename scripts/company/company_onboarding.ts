#!/usr/bin/env node
/** CLI compatibility wrapper for the canonical company onboarding service. */
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  onboardAiCompany,
  type AiCompanyOnboardingInput,
} from '@agent/core/organization/company-onboarding';
import { applyInitialInternalCompanyActivation } from '@agent/core/organization/tenant-activation';
import { loadOnboardingContextBinding } from '@agent/core/organization/onboarding-context';
import { runTenantActivationProbes } from '@agent/core/organization/tenant-activation-probe';
import type { TenantProfile } from '@agent/core/organization/tenant-registry';
import { resolveMemberByPrincipal } from '@agent/core/organization/member-registry';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import { onboardingSetupHandoff } from '../setup/setup-lifecycle-guide.js';
import { listCompanyVerticals } from '@agent/core/organization/company-bootstrap';
import { defineScript, isDirectScript } from '../lib/harness.js';

export { onboardAiCompany } from '@agent/core/organization/company-onboarding';
export type {
  AiCompanyOnboardingInput,
  AiCompanyOnboardingResult,
} from '@agent/core/organization/company-onboarding';

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

async function onboardAndActivateInternalCompany(input: AiCompanyOnboardingInput) {
  const slug = input.slug.trim();
  const ownerId = input.accountableHumanId?.trim();
  if (!slug || input.tenantSlug?.trim() !== slug || !ownerId) {
    throw new Error(
      '[company-onboard] initial activation requires matching --slug and --tenant-slug and an explicit --owner-id'
    );
  }
  const prep = { ...input, requireNewTenant: true };
  if (input.dryRun) {
    return {
      ...onboardAiCompany(prep),
      activation: { status: 'planned' as const, source: 'initial_internal_company' },
    };
  }
  const owner = withExecutionContext('sovereign_concierge', () =>
    resolveMemberByPrincipal({ source: 'loopback' })
  );
  if (!owner || ownerId !== `human:${owner.member_id}`) {
    throw new Error('[company-onboard] initial activation requires an active local owner member');
  }
  const fresh: { tenant?: TenantProfile } = {};
  const company = onboardAiCompany(prep, (profile) => {
    fresh.tenant = profile;
  });
  const pending = (reason: string) => ({
    ...company,
    activation: { status: 'pending' as const, reason },
  });
  const newTenant = fresh.tenant;
  const nhiId = company.workerNhiId;
  if (!newTenant || !nhiId || !company.workerNhiRecorded) {
    return pending('The company was registered, but initial provisioning is not complete.');
  }
  const scope = { customerSlug: slug, tenantSlug: slug, organizationId: slug };
  return withExecutionContextAsync(
    'sovereign_concierge',
    async () => {
      const binding = loadOnboardingContextBinding(slug);
      if (
        !binding ||
        binding.status !== 'active' ||
        binding.owner_id !== ownerId ||
        binding.default_service_ids.length > 0
      ) {
        return pending(
          'The company must have the same accountable owner and no external services.'
        );
      }
      const probe = await runTenantActivationProbes({
        ...scope,
        ownerId,
        nhiIds: [nhiId],
        serviceIds: [],
        internalOnly: true,
      });
      if (!probe.passed || probe.activation_status !== 'ready') {
        return pending(
          probe.activation_blockers.join('; ') || 'One or more activation checks failed.'
        );
      }
      const record = applyInitialInternalCompanyActivation({
        scope,
        newTenant,
        ownerId,
        nhiId,
        evidenceRef: probe.evidence_ref,
      });
      return {
        ...company,
        nextCommands: company.nextCommands.filter(
          (command) =>
            !command.startsWith('pnpm tenant:activation ') && !command.startsWith('# probe')
        ),
        activation: { status: 'active' as const, record },
      };
    },
    undefined,
    slug,
    slug
  );
}

function parseInternalArgs(argv: string[]): AiCompanyOnboardingInput {
  const { values, tokens } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      'activate-internal': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      quiet: { type: 'boolean' },
      vertical: { type: 'string' },
      slug: { type: 'string' },
      name: { type: 'string' },
      goal: { type: 'string' },
      'owner-id': { type: 'string' },
      'owner-name': { type: 'string' },
      'tenant-slug': { type: 'string' },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') throw new Error('[company-onboard] invalid activation argument');
    if (seen.has(token.name)) {
      throw new Error(`[company-onboard] repeated initial activation argument: --${token.name}`);
    }
    seen.add(token.name);
  }
  return {
    vertical: values.vertical || '',
    slug: values.slug || '',
    companyName: values.name || '',
    firstWork: values.goal || '',
    accountableHumanId: values['owner-id'],
    ownerName: values['owner-name'],
    tenantSlug: values['tenant-slug'],
    dryRun: values['dry-run'],
  };
}

export async function main(
  argv: string[],
  print: (value: unknown) => void = () => undefined
): Promise<number> {
  if (argv.includes('--help') || argv.length === 0) {
    print(
      'Usage: pnpm onboarding company --vertical <id> --slug <slug> --name "<company>" --goal "<first work>" [--owner-id human:operator] [--tenant-slug <tenant>] [--root-dir <path>] [--dry-run] [--activate-internal]'
    );
    print(`Verticals: ${listCompanyVerticals().join(', ')}`);
    return argv.length === 0 ? 1 : 0;
  }
  const routing = parseArgs({
    args: argv,
    strict: false,
    allowPositionals: true,
    options: { 'activate-internal': { type: 'boolean' } },
  });
  const activateInternal = routing.values['activate-internal'] !== undefined;
  const input = activateInternal
    ? parseInternalArgs(argv)
    : {
        vertical: flag(argv, '--vertical') || '',
        slug: flag(argv, '--slug') || '',
        companyName: flag(argv, '--name') || '',
        firstWork: flag(argv, '--goal') || '',
        accountableHumanId: flag(argv, '--owner-id'),
        ownerName: flag(argv, '--owner-name'),
        tenantSlug: flag(argv, '--tenant-slug'),
        rootDir: flag(argv, '--root-dir') ? path.resolve(flag(argv, '--root-dir')!) : undefined,
        force: argv.includes('--force'),
        dryRun: argv.includes('--dry-run'),
      };
  const result = activateInternal
    ? await onboardAndActivateInternalCompany(input)
    : onboardAiCompany(input);
  print(
    result.status === 'ready' ? { ...result, setup_handoff: onboardingSetupHandoff(true) } : result
  );
  return 0;
}

if (
  isDirectScript(import.meta.url, 'company_onboarding.ts') ||
  isDirectScript(import.meta.url, 'company_onboarding.js')
)
  void defineScript({
    name: 'onboard:company',
    flags: ['json', 'dry-run', 'quiet'],
    async run(context) {
      const status = await main(context.argv, context.print);
      if (status !== 0) throw new Error(`company onboarding failed with exit code ${status}`);
    },
  })();
