#!/usr/bin/env node
import { validateStartupEnv } from '@agent/core/env-validator';
import { logger } from '@agent/core/core';
import {
  loadCliManifest,
  resolveCliModulePath,
  type CliCommand,
  type CliManifest,
  type CliScriptCommand,
} from './check/check_cli_manifest.js';
import { assertGovernedExec, buildSafeExecEnv, safeExecResultAsync } from '@agent/core/secure-io';
import { constants as osConstants } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnManagedProcess } from '@agent/core/managed-process';
import { executableName, getPlatformFacts } from '@agent/core/platform-facts';
import { pathResolver } from '@agent/core/path-resolver';
import { getRegisteredEnvText } from '@agent/core/foundation/env';
import { resolveLocale, type SupportedLocale } from '@agent/core/locale';
import { t } from '@agent/core/t';
import { DiagnosticError } from '@agent/core/logger';
import { defineScript, isDirectScript, ScriptExitError } from './lib/harness.js';
import { hasHelpFlag } from './lib/cli/cli-guard.js';
import {
  describeRegisteredCommand,
  formatCliManifestHelp,
  formatUnknownCommand,
  routedCommandName,
} from './lib/cli/cli-help.js';
import {
  findDeprecatedCommandAlias,
  formatScopeHelp,
  formatUnknownScope,
  rewriteDeprecatedCommand,
  routeScopedCommand,
} from './lib/cli/cli-scopes.js';

export { formatCliManifestHelp, formatUnknownCommand } from './lib/cli/cli-help.js';

interface CliEntrypoint {
  id: string;
  module: string;
  commands: string[];
}

function findUniqueCommand(
  command: string,
  manifest: ReturnType<typeof loadCliManifest>
): CliCommand | undefined {
  const matches = manifest.commands.filter((candidate) => candidate.command === command);
  if (matches.length > 1) {
    throw new DiagnosticError({
      code: 'CLI_REGISTRY_DUPLICATE',
      what: `CLI command registry has duplicate command: ${command || '<default>'}`,
      next: 'fix the duplicated entry in cli-commands.json and regenerate the manifest',
    });
  }
  return matches[0];
}

function findUniqueScriptCommand(
  command: string,
  manifest: CliManifest
): CliScriptCommand | undefined {
  const scriptCommands = manifest.script_commands || [];
  const exactMatches = scriptCommands.filter((candidate) => candidate.command === command);
  const matches =
    exactMatches.length > 0 || command.includes(' ')
      ? exactMatches
      : scriptCommands.filter((candidate) => candidate.command === `${command} default`);
  if (matches.length > 1) {
    throw new DiagnosticError({
      code: 'CLI_REGISTRY_DUPLICATE',
      what: `CLI script command registry has duplicate command: ${command}`,
      next: 'fix the duplicated entry in cli-commands.json and regenerate the manifest',
    });
  }
  return matches[0];
}

export function selectEntrypoint(command: string, manifest = loadCliManifest()): CliEntrypoint {
  const registered = findUniqueCommand(command, manifest);
  if (!registered) {
    throw new DiagnosticError({
      code: 'CLI_UNKNOWN_COMMAND',
      what: `unknown kyberion command: ${command}`,
      next: 'run `pnpm kyberion help` to list commands',
    });
  }
  const entrypoint = manifest.entrypoints.find((candidate) => candidate.id === registered.entry);
  if (!entrypoint) {
    throw new DiagnosticError({
      code: 'CLI_REGISTRY_INVALID',
      what: `CLI command ${command || '<default>'} references missing entrypoint: ${registered.entry}`,
      next: 'regenerate the CLI manifest (`pnpm generate:cli-reference`)',
    });
  }
  if (!entrypoint.commands.includes(command)) {
    throw new DiagnosticError({
      code: 'CLI_REGISTRY_INVALID',
      what: `CLI command registry mismatch: ${command || '<default>'} -> ${registered.entry}`,
      next: 'regenerate the CLI manifest (`pnpm generate:cli-reference`)',
    });
  }
  return entrypoint;
}

export function resolveCommand(
  command: string,
  manifest = loadCliManifest()
): CliCommand | undefined {
  return findUniqueCommand(command, manifest);
}

/** Resolve the longest governed noun/verb prefix without consuming payload args. */
export function resolveCommandPath(args: string[], manifest = loadCliManifest()): string {
  const declaredPaths = [
    ...manifest.commands,
    ...(manifest.script_commands ?? []),
    ...(manifest.deprecated_command_aliases ?? []),
  ];
  const maxDepth = Math.max(1, ...declaredPaths.map((entry) => entry.command.split(' ').length));
  for (let length = Math.min(maxDepth, args.length); length >= 1; length -= 1) {
    const candidate = args.slice(0, length).join(' ');
    if (
      findUniqueCommand(candidate, manifest) ||
      findUniqueScriptCommand(candidate, manifest) ||
      findDeprecatedCommandAlias(candidate, manifest)
    ) {
      return candidate;
    }
  }
  return args[0] ?? '';
}

export function resolveScriptCommand(
  command: string,
  manifest = loadCliManifest()
): CliScriptCommand | undefined {
  return findUniqueScriptCommand(command, manifest);
}

async function runScriptCommand(
  command: string,
  args: string[],
  manifest: CliManifest,
  print: (value: unknown) => void
): Promise<void> {
  const scriptCommand = resolveScriptCommand(command, manifest);
  if (!scriptCommand) {
    const helpArgs = args.slice(command.split(' ').length);
    if (helpArgs.length === 1 && hasHelpFlag(helpArgs)) {
      const subcommands = (manifest.script_commands ?? []).filter((entry) =>
        entry.command.startsWith(`${command} `)
      );
      if (subcommands.length > 0) {
        print(formatCliManifestHelp({ ...manifest, commands: [], script_commands: subcommands }));
        return;
      }
    }
    // Show what the operator typed (up to noun + verb), not just the first token.
    const typed = args
      .slice(0, 2)
      .filter((arg) => !arg.startsWith('-'))
      .join(' ');
    throw new ScriptExitError(1, formatUnknownCommand(typed || command, manifest));
  }
  if (scriptCommand.script === 'kyberion') {
    throw new DiagnosticError({
      code: 'CLI_DISPATCH_RECURSION',
      what: 'the kyberion package script cannot dispatch itself',
      next: 'fix the script_commands entry in cli-commands.json',
    });
  }
  const commandArgs = args.slice(command.split(' ').length);
  // CU-01: a target without its own guarded --help never runs for --help.
  if (hasHelpFlag(commandArgs) && !scriptCommand.native_help) {
    print(formatGuardedScriptHelp(scriptCommand));
    return;
  }
  const childArgs = scriptCommand.module
    ? [
        '--import',
        pathToFileURL(pathResolver.rootResolve('scripts/ts-loader.mjs')).href,
        resolveCliModulePath(scriptCommand.module),
        ...(scriptCommand.args || []),
        ...commandArgs,
      ]
    : ['run', scriptCommand.script!, ...commandArgs];
  const childCommand = scriptCommand.module ? process.execPath : pnpmExecutable();
  const credentialEnv =
    scriptCommand.id === 'script.pr.create' &&
    scriptCommand.module === 'scripts/publish/publish_pull_request.ts'
      ? {
          GH_TOKEN: getRegisteredEnvText('GH_TOKEN'),
          GITHUB_TOKEN: getRegisteredEnvText('GITHUB_TOKEN'),
        }
      : {};
  // CU-02: terminals, servers, daemons, and multi-minute jobs get the
  // operator's terminal and no router timeout instead of a buffered 2-minute run.
  if (scriptCommand.interactive || scriptCommand.long_running) {
    await runStreamingScriptCommand(
      childCommand,
      childArgs,
      scriptCommand.id,
      raiseSignalOnSelf,
      credentialEnv
    );
    return;
  }
  // The buffered child gets the same operator `KYBERION_*` configuration as the
  // streamed path (tenant binding, backend, locale, ...). Without it a
  // tenant-scoped operator command such as `dot migrate-state` would lose
  // KYBERION_TENANT, which is not on the secure-io env allowlist.
  const childEnv = { ...kyberionConfigEnv(), ...credentialEnv };
  const result = scriptCommand.module
    ? await safeExecResultAsync(
        process.execPath,
        [
          '--import',
          pathToFileURL(pathResolver.rootResolve('scripts/ts-loader.mjs')).href,
          resolveCliModulePath(scriptCommand.module),
          ...(scriptCommand.args || []),
          ...commandArgs,
        ],
        { cwd: pathResolver.rootDir(), timeoutMs: 120_000, env: childEnv }
      )
    : await safeExecResultAsync(pnpmExecutable(), ['run', scriptCommand.script!, ...commandArgs], {
        cwd: pathResolver.rootDir(),
        timeoutMs: 120_000,
        env: childEnv,
      });
  if (result.stdout.trim()) print(result.stdout.trim());
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.error?.message || 'script command failed';
    throw new ScriptExitError(result.status || 1, detail);
  }
}

function formatGuardedScriptHelp(scriptCommand: CliScriptCommand): string {
  const routed = routedCommandName(scriptCommand.command);
  return [
    t('cli:cli_guard_usage', { usage: `pnpm kyberion ${routed} [arguments]` }),
    '',
    ...describeRegisteredCommand(scriptCommand).map((line) => `  ${line}`),
    '',
    t('cli:cli_guard_help_only', { command: routed }),
  ].join('\n');
}

/** The pnpm launcher for this platform (use the native Windows executable, not a .cmd shim). */
export function pnpmExecutable(platform: NodeJS.Platform = process.platform): string {
  return executableName('pnpm', getPlatformFacts(platform));
}

/**
 * The operator's own `KYBERION_*` configuration (locale, backend, tier, ...)
 * must reach a streamed child like any `pnpm run` invocation; everything else
 * is dropped by the secure-io env allowlist.
 */
// Operator diagnostic controls are not KYBERION_*-prefixed but are equally
// operator intent: without them `LOG_LEVEL=debug pnpm kyberion …` reaches the
// buffered/streamed child with the default info threshold and every adapter's
// debug line silently dies (warns still pass, which hides the drop).
const OPERATOR_DIAGNOSTIC_ENV = ['LOG_LEVEL', 'LOG_FORMAT'] as const;

function kyberionConfigEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        (entry[0].startsWith('KYBERION_') ||
          (OPERATOR_DIAGNOSTIC_ENV as readonly string[]).includes(entry[0])) &&
        entry[1] !== undefined
    )
  );
}

/** Re-raise a signal on this process once its handlers are restored, so the parent sees a signal death. */
function raiseSignalOnSelf(signal: NodeJS.Signals): void {
  process.kill(process.pid, signal);
}

/**
 * Run a script command attached to the operator terminal (inherited stdio, no
 * timeout). The spawn goes through the same exec policy as the buffered path
 * (shell-script, sensitive-text and execute_command checks, allowlisted env).
 */
export async function runStreamingScriptCommand(
  command: string,
  args: string[],
  commandId: string,
  raiseSignal: (signal: NodeJS.Signals) => void = raiseSignalOnSelf,
  credentialEnv: Record<string, string | undefined> = {}
): Promise<void> {
  assertGovernedExec(command, args);
  const { child } = spawnManagedProcess({
    resourceId: `kyberion-cli:${commandId}:${Date.now().toString(36)}`,
    kind: 'service',
    ownerId: 'kyberion-cli',
    ownerType: 'script',
    command,
    args,
    spawnOptions: {
      cwd: pathResolver.rootDir(),
      env: buildSafeExecEnv({ ...kyberionConfigEnv(), ...credentialEnv }),
      stdio: 'inherit',
    },
    metadata: { source: 'kyberion-cli', commandId },
  });
  // Ctrl-C reaches the child through the shared terminal; the router stays
  // alive until the child has finished its own shutdown. SIGTERM and SIGHUP
  // (terminal closed) are forwarded.
  const ignoreInterrupt = (): void => undefined;
  const forwardTerminate = (): void => {
    child.kill('SIGTERM');
  };
  const forwardHangup = (): void => {
    child.kill('SIGHUP');
  };
  process.on('SIGINT', ignoreInterrupt);
  process.on('SIGTERM', forwardTerminate);
  process.on('SIGHUP', forwardHangup);
  let exit: { code: number | null; signal: NodeJS.Signals | null };
  try {
    exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  } finally {
    process.off('SIGINT', ignoreInterrupt);
    process.off('SIGTERM', forwardTerminate);
    process.off('SIGHUP', forwardHangup);
  }
  if (exit.signal) {
    // Report the child's death by signal faithfully instead of a generic exit 1.
    raiseSignal(exit.signal);
    throw new ScriptExitError(128 + (osConstants.signals[exit.signal] ?? 0), '', true);
  }
  const code = exit.code ?? 1;
  if (code !== 0) throw new ScriptExitError(code, '', true);
}

/** Where operators fix a startup environment failure, named in the error itself. */
const ENV_REGISTRY_PATH = 'knowledge/product/governance/env-registry.json';
const ENV_STRICT_FLAG = 'KYBERION_ENV_REGISTRY_STRICT';

/** Validate required registered settings before dispatching any CLI command. */
export function assertRequiredEnvironment(report: {
  errors: readonly Readonly<{ name: string; issue: string }>[];
}): void {
  if (report.errors.length === 0) return;
  const details = report.errors.map((issue) => `${issue.name} (${issue.issue})`).join(', ');
  throw new DiagnosticError({
    code: 'ENV_REQUIRED_MISSING',
    what: `required environment is not configured: ${details}`,
    next: `register or correct each variable in ${ENV_REGISTRY_PATH} (regenerate with \`pnpm generate:env-registry\`); to downgrade unregistered/mistyped KYBERION_* variables to warnings, set ${ENV_STRICT_FLAG}=0 (strict applies by default only when CI is set)`,
  });
}

export function validateKyberionStartupEnvironment(
  env: Record<string, string | undefined> = process.env
): void {
  // Strict only in CI or when KYBERION_ENV_REGISTRY_STRICT is set explicitly; otherwise
  // unknown names warn once and invalid values of known variables still fail.
  const report = validateStartupEnv(env);
  for (const warning of report.warnings) logger.warn(warning);
  assertRequiredEnvironment(report);
}

function helpLocale(args: string[]): SupportedLocale | undefined {
  const index = args.indexOf('--locale');
  return index >= 0 && args[index + 1] ? resolveLocale({ explicit: args[index + 1] }) : undefined;
}

/**
 * CU-08 / CU-09: rewrite a deprecated command or a `doctor --scope` /
 * `setup <area>` scope to the registered command it stands for. Returns the
 * arguments to dispatch (unchanged when nothing applies).
 */
export function rewriteRoutedArgs(
  args: string[],
  manifest: CliManifest,
  warn: (message: string) => void = (message) => logger.warn(message)
): string[] {
  let current = args;
  // Each hop strictly consumes an alias or a scope; the registry check forbids
  // scope → scope routes, so two hops (alias, then scope) is the maximum.
  for (let hop = 0; hop < 3; hop += 1) {
    const command = resolveCommandPath(current, manifest);
    const alias = findDeprecatedCommandAlias(command, manifest);
    if (alias) {
      warn(t('cli:cli_deprecated_command', { old: alias.command, new: alias.replaced_by }));
      current = rewriteDeprecatedCommand(alias, current);
      continue;
    }
    const registered = findUniqueCommand(command, manifest);
    if (!registered?.scopes) return current;
    const routed = routeScopedCommand(registered, current);
    if (routed.kind === 'unknown') {
      throw new ScriptExitError(1, formatUnknownScope(registered, routed.scope));
    }
    if (routed.kind === 'none') return current;
    current = routed.args;
  }
  return current;
}

export async function main(
  args: string[] = [],
  print: (value: unknown) => void = () => undefined
): Promise<void> {
  // pnpm forwards the `--` separator literally (npm strips it); drop it so
  // `pnpm run kyberion -- <command>` keeps working (legacy cli.ts behavior).
  let normalizedArgs = args.filter((arg) => arg !== '--');
  // CU-03: `kyberion --help`, `-h`, and `help` share one registry renderer;
  // only `--detail` (per-verb argument syntax) needs the operator CLI.
  if (['--help', '-h', 'help'].includes(normalizedArgs[0] ?? '')) {
    if (!normalizedArgs.includes('--detail')) {
      print(
        formatCliManifestHelp(undefined, {
          all: normalizedArgs.includes('--all'),
          locale: helpLocale(normalizedArgs),
        })
      );
      return;
    }
    normalizedArgs = ['help', ...normalizedArgs.slice(1)];
  }
  validateKyberionStartupEnvironment();
  const manifest = loadCliManifest();
  normalizedArgs = rewriteRoutedArgs(normalizedArgs, manifest);
  const command = resolveCommandPath(normalizedArgs, manifest);
  const registeredEntrypoint = findUniqueCommand(command, manifest);
  if (!registeredEntrypoint) {
    await runScriptCommand(command, normalizedArgs, manifest, print);
    return;
  }
  const entrypoint = selectEntrypoint(command, manifest);
  switch (entrypoint.id) {
    case 'operator-cli': {
      const { main: operatorCliMain } = await import('./cli.js');
      // Pass the printer through: without it every operator-cli command
      // (list / search / info / read …) rendered into a no-op sink.
      await operatorCliMain(normalizedArgs, print);
      return;
    }
    case 'organization-model':
    case 'project-controller': {
      const { runGovernedController } = await import('./kyberion-governed-controllers.js');
      await runGovernedController(entrypoint.id, normalizedArgs.slice(1), print);
      return;
    }
    case 'operator-home': {
      const { main: operatorHomeMain } = await import('./kyberion_home.js');
      await operatorHomeMain(normalizedArgs, print);
      return;
    }
    case 'pipeline-runner': {
      const { main: pipelineMain, resolvePipelinePresetArgs } = await import('./run_pipeline.js');
      await pipelineMain(resolvePipelinePresetArgs(normalizedArgs.slice(1)), print);
      return;
    }
    case 'operator-readiness': {
      const { main: vitalMain } = await import('./vital/vital_check.js');
      const result = await vitalMain(normalizedArgs.slice(1));
      if (result.help) print(result.help);
      else if (result.report) {
        const output = result.text ?? result.report;
        print(output);
      }
      if (result.status !== 0) {
        const { ScriptExitError } = await import('./lib/harness.js');
        throw new ScriptExitError(result.status, '', true, result);
      }
      return;
    }
    case 'operator-setup': {
      if (command === 'setup') {
        // CU-09: a bare `setup` (or `setup --help`) lists the areas it routes to.
        const registered = findUniqueCommand(command, manifest);
        if (registered) print(formatScopeHelp(registered, helpLocale(normalizedArgs)));
        return;
      }
      const { runSetupReportCli } = await import('./setup/setup_report.js');
      await runSetupReportCli(normalizedArgs.slice(2));
      return;
    }
    case 'operator-voice': {
      const { runVoiceSetupScript } = await import('./voice/voice_setup.js');
      await runVoiceSetupScript(normalizedArgs.slice(2));
      return;
    }
    default:
      throw new DiagnosticError({
        code: 'CLI_ENTRYPOINT_UNSUPPORTED',
        what: `unsupported kyberion entrypoint: ${entrypoint.id}`,
        next: 'register a dispatch case for the entrypoint or fix cli-commands.json',
      });
  }
}

if (
  isDirectScript(import.meta.url, 'kyberion.ts') ||
  isDirectScript(import.meta.url, 'kyberion.js')
)
  void defineScript({
    name: 'kyberion',
    flags: [],
    run: ({ argv, print }) => main(argv, print),
  })();
