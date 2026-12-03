import { main as bootstrapCompanyMain } from './company/company_bootstrap.js';
import { main as onboardCompanyMain } from './company/company_onboarding.js';
import { main as applyOnboardingMain } from './onboarding/onboarding_apply.js';
import { main as resetOnboardingMain } from './onboarding/onboarding_reset.js';
import { currentProcessArgv, defineScript, isDirectScript } from './lib/harness.js';
import { guardCliArgs } from './lib/cli/cli-guard.js';
import { ONBOARD_CLI } from './onboarding/onboarding_mode.js';
import { onboardingSetupPreview } from './setup/setup-lifecycle-guide.js';

/**
 * Single onboarding facade. The legacy implementations remain focused and
 * reusable, while public callers use one `onboard` namespace.
 */
export async function main(
  args: string[] = currentProcessArgv().slice(2),
  print: (value: unknown) => void = () => undefined
): Promise<void> {
  // CU-01: subcommands own their parsers; the wizard path is guarded here,
  // before the wizard module is even loaded (it opens a readline on import).
  if (!ONBOARD_CLI.subcommands?.includes(args[0] ?? '') && guardCliArgs(args, ONBOARD_CLI, print)) {
    return;
  }
  if (args[0] === 'first-job') {
    const { main: firstJobMain } = await import('./onboarding/onboarding_first_job.js');
    await firstJobMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'llm') {
    const { main: llmMain } = await import('./onboarding/onboarding_llm.js');
    await llmMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'authority') {
    const { main: authorityMain } = await import('./onboarding/onboarding_authority.js');
    await authorityMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'nhi-session') {
    const { main: nhiSessionMain } = await import('./onboarding/onboarding_nhi_session.js');
    await nhiSessionMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'apply') {
    await applyOnboardingMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'check') {
    const { main: checkMain } = await import('./onboarding/onboarding_identity_check.js');
    await checkMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'reset') {
    await resetOnboardingMain(args.slice(1), print);
    return;
  }
  if (args[0] === 'company' && args[1] === 'bootstrap') {
    const status = bootstrapCompanyMain(args.slice(2), print);
    if (status !== 0) throw new Error(`onboard company bootstrap failed with exit code ${status}`);
    return;
  }
  if (args[0] === 'company') {
    const status = await onboardCompanyMain(args.slice(args[1] === 'onboard' ? 2 : 1), print);
    if (status !== 0) throw new Error(`onboard company failed with exit code ${status}`);
    return;
  }
  if (args.every((arg) => arg === '--json') && !(process.stdin.isTTY && process.stdout.isTTY)) {
    print(
      JSON.stringify(
        {
          status: 'needs_input',
          required_input: 'reviewed_identity_file',
          input_example: 'knowledge/public/templates/onboarding/identity.example.json',
          guide: 'knowledge/product/orchestration/prompt-first-onboarding.md',
          ...onboardingSetupPreview(false),
          next_command: [
            'pnpm',
            'onboarding',
            'apply',
            '--identity',
            '<reviewed-file>',
            '--dry-run',
          ],
        },
        null,
        2
      )
    );
    return;
  }
  const { runOnboarding: runOnboardingWizard } = await import('./onboarding/onboarding_wizard.js');
  await runOnboardingWizard(args, print);
}

export const runOnboarding = defineScript({
  name: 'onboarding',
  flags: ['json', 'dry-run', 'quiet'],
  run: ({ argv, print }) => main(argv, print),
});

if (
  isDirectScript(import.meta.url, 'onboarding.ts') ||
  isDirectScript(import.meta.url, 'onboarding.js')
)
  void runOnboarding();
