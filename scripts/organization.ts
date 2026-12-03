import { main as organizationRolesMain } from './org.js';
import { runOrganizationOperatingModel } from './organization/organization_operating_model.js';
import { currentProcessArgv, defineScript, isDirectScript } from './lib/harness.js';

/**
 * The organization facade owns the operating model, role authoring,
 * member identity links (`member link-identity`), SCIM provisioning tokens
 * (`scim-token issue|list|revoke`) and the first-run setup bootstrap
 * (`first-run code`).
 * Role authoring remains implemented in its focused module, but callers no
 * longer need a second top-level `org` entrypoint to reach it.
 */
const FAMILY_USAGE: Record<'continuous' | 'doctrine', string> = {
  continuous: [
    'Usage:',
    '  pnpm organization continuous run --config <governed-config.json> --dry-run|--apply [--recover-admissions] [--json]',
    '  pnpm organization continuous status --config <governed-config.json>',
    '  pnpm organization continuous owner-tick --config <governed-config.json> --work-item-id <id>',
    '  pnpm organization continuous reconcile-collector --config <ref> --pipeline-ref <ref> --attempt-id <id> --evidence <ref> --request-approval|--approval-request-id <id>',
  ].join('\n'),
  doctrine: [
    'Usage:',
    '  pnpm organization doctrine issue --organization-id <id> --tier confidential --tenant-slug <slug> --file <repo-confined markdown> [--title <title>]',
    '  pnpm organization doctrine publish --organization-id <id> --tier confidential --tenant-slug <slug> --candidate-id <id> --expected-payload-digest <digest>',
  ].join('\n'),
};

export async function main(
  args: string[] = currentProcessArgv().slice(2),
  print: (value: unknown) => void = () => undefined
): Promise<void> {
  // Family-level help for families whose handlers only route known verbs.
  if (
    (args[0] === 'continuous' || args[0] === 'doctrine') &&
    (!args[1] || ['help', '--help', '-h'].includes(args[1]))
  ) {
    print(FAMILY_USAGE[args[0]]);
    return;
  }
  if (args[0] === 'information-assets') {
    const { runOrganizationInformationAssets } =
      await import('./organization/organization_information_assets.js');
    await runOrganizationInformationAssets(args.slice(1), print);
    return;
  }
  if (
    args[0] === 'continuous' &&
    ['run', 'owner-tick', 'status', 'reconcile-collector'].includes(args[1] ?? '')
  ) {
    if (['run', 'owner-tick'].includes(args[1])) await import('./run_pipeline.js');
    const {
      runOrganizationContinuousOperations,
      runOrganizationContinuousCollectorReconciliation,
      runOrganizationContinuousOwnerTick,
      runOrganizationContinuousStatus,
    } = await import('./organization/organization_continuous_operations.js');
    if (args[1] === 'reconcile-collector') {
      await runOrganizationContinuousCollectorReconciliation(args.slice(2), print);
      return;
    }
    if (args[1] === 'status') {
      await runOrganizationContinuousStatus(args.slice(2), print);
      return;
    }
    const run =
      args[1] === 'owner-tick'
        ? runOrganizationContinuousOwnerTick
        : runOrganizationContinuousOperations;
    await run(args.slice(2), print);
    return;
  }
  if (args[0] === 'role') {
    if (args[1] === 'migrate-publication-store') {
      const { runPublicationRoleMigration } =
        await import('./organization/organization_publication_role_migration.js');
      runPublicationRoleMigration(args.slice(2), print);
      return;
    }
    await organizationRolesMain(args, print);
    return;
  }
  if (args[0] === 'member') {
    const { runOrganizationMember } = await import('./organization/organization_member.js');
    await runOrganizationMember(args.slice(1));
    return;
  }
  if (args[0] === 'participant' || args[0] === 'agent') {
    const { runOrganizationPeople } = await import('./organization/organization_people.js');
    await runOrganizationPeople(args[0], args.slice(1), print);
    return;
  }
  if (args[0] === 'scim-token') {
    const { runOrganizationScimToken } = await import('./organization/organization_scim_token.js');
    await runOrganizationScimToken(args.slice(1));
    return;
  }
  if (args[0] === 'first-run') {
    const { runOrganizationFirstRun } = await import('./organization/organization_first_run.js');
    await runOrganizationFirstRun(args.slice(1));
    return;
  }
  if (args[0] === 'identity') {
    const { runOrganizationIdentity } = await import('./organization/organization_identity.js');
    await runOrganizationIdentity(args.slice(1));
    return;
  }
  if (args[0] === 'operation' && args[1] === 'run' && args[2] === 'execute') {
    // Load the pipeline engine so it registers the nested-pipeline runner.
    await import('./run_pipeline.js');
    const { executeOrganizationOperation } =
      await import('./organization/organization_operation_execute.js');
    await executeOrganizationOperation(args.slice(3));
    return;
  }
  if (args[0] === 'doctrine' && args[1] === 'issue') {
    const { issueOrganizationDoctrine } = await import('./organization/organization_doctrine.js');
    issueOrganizationDoctrine(args.slice(2), print);
    return;
  }
  if (args[0] === 'doctrine' && args[1] === 'publish') {
    const { publishOrganizationDoctrine } = await import('./organization/organization_doctrine.js');
    await publishOrganizationDoctrine(args.slice(2), print);
    return;
  }
  if (args[0] === 'objective' && args[1] === 'kr' && args[2] === 'measure') {
    const { measureOrganizationObjectives } =
      await import('./organization/organization_objective_measure.js');
    await measureOrganizationObjectives(args.slice(3), print);
    return;
  }
  if (args[0] === 'objective' && args[1] === 'kr' && args[2] === 'record') {
    const { recordOrganizationObjectiveKr } =
      await import('./organization/organization_objective_measure.js');
    await recordOrganizationObjectiveKr(args.slice(3), print);
    return;
  }
  if (args[0] === 'operation' && args[1] === 'tick') {
    await import('./run_pipeline.js');
    const { tickOrganizationOperations } =
      await import('./organization/organization_operation_execute.js');
    await tickOrganizationOperations(args.slice(2));
    return;
  }
  await runOrganizationOperatingModel(args);
}

export const runOrganization = defineScript({
  name: 'organization',
  flags: [],
  run: ({ argv, print }) => main(argv, print),
});

if (
  isDirectScript(import.meta.url, 'organization.ts') ||
  isDirectScript(import.meta.url, 'organization.js')
)
  void runOrganization();
