#!/usr/bin/env node
import { pathResolver } from '@agent/core/path-resolver';
import { resolveMissionDir } from '@agent/core/owner-scope';
import { resolveOperatorDisplayName } from '@agent/core/surface/operator-identity';
import { resolveLocale as resolveUnifiedLocale, type SupportedLocale } from '@agent/core/locale';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeExec,
  safeExecShellScript,
  safeWriteFile,
  safeReaddir,
  safeStat,
  safeLstat,
} from '@agent/core/secure-io';
import { loadActuatorExampleCatalog } from '@agent/core/actuator/actuator-example-catalog';
import type { ActuatorExampleRecord } from '@agent/core/actuator/actuator-example-catalog';
import { loadActuatorManifestCatalog } from '@agent/core/actuator-manifest-index';
import { renderStatus } from '@agent/core/ux-vocabulary';
import { t as coreT } from '@agent/core/t';
import type { VocabularyKey } from '@agent/core/t';
import {
  loadMobileAppProfileIndex,
  loadWebAppProfileIndex,
} from '@agent/core/app-profile-index-loader';
import { loadStateAtPath } from '@agent/core/mission/mission-state';
import type { MobileAppProfileIndex } from '@agent/core/types';
import * as path from 'node:path';
import { isMacOS, isWindows } from '@agent/core/platform';
import chalk from 'chalk';
import { getRegisteredEnvText } from '@agent/core/foundation/env';
import { nowIso } from '@agent/core/foundation/time';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import { readTextFile } from '@agent/core/foundation/text';
import {
  cliCommandCredentialRequirement,
  type CredentialRequirement,
} from '@agent/core/foundation/command-credential-policy';
import { DiagnosticError } from '@agent/core/logger';
import { defineScript, isDirectScript } from './lib/harness.js';
import { createCliCommandHandlers, type CliCommandHandler } from './cli/cli-command-handlers.js';
export { parseOffboardArgs } from './cli/cli-offboard-args.js';
import { isWorkflowDryRun, parseCliWorkflowOptions } from './cli/cli-offboard-args.js';
import {
  printBranchBanner,
  printHeader,
  withPresentationOutputPrinter,
} from './cli/cli-presentation.js';
import { parseInteractionPacket } from './cli/cli-packet-parser.js';
export { parseInteractionPacket } from './cli/cli-packet-parser.js';

type Print = (value: unknown) => void;

interface RawActuatorEntry {
  n?: string;
  name?: string;
  path: string;
  d?: string;
  description?: string;
  s?: string;
  status?: string;
  contract_schema?: string;
}

interface OperatorPacketAction {
  id: string;
  priority?: 'now' | 'next' | 'later';
  next_action_type?: 'execute_now' | 'inspect' | 'clarify' | 'start_mission' | 'resume_mission';
  action: string;
  reason?: string;
  suggested_command?: string;
  suggested_pipeline_path?: string;
  suggested_followup_request?: string;
}

interface OperatorInteractionPacket {
  kind: 'operator-interaction-packet';
  interaction_type: 'clarification' | 'execution-preview' | 'status-summary' | 'delivery-summary';
  headline: string;
  summary: string;
  readiness?: string;
  confidence?: number;
  missing_inputs?: string[];
  omitted_question_count?: number;
  questions?: Array<{
    id: string;
    question: string;
    reason: string;
    default_assumption?: string;
    impact?: string;
  }>;
  next_actions?: OperatorPacketAction[];
  suggested_response_style?: 'clarify-first' | 'preview-and-confirm' | 'status-summary';
  refresh_command?: string;
  refresh_packet_path?: string;
}

interface SystemStatusReportLike {
  kind: 'system-status-report';
  headline: string;
  summary: string;
  findings?: Array<{ id: string; severity: string; message: string; detail?: string }>;
  next_actions?: OperatorPacketAction[];
}

interface NextActionExecutionOutcome {
  kind: 'next-action-execution-outcome';
  action_id: string;
  action_title: string;
  source_packet_path: string;
  executed_via: 'command' | 'pipeline';
  executed_target: string;
  execution_failed: boolean;
  failure_summary?: string;
  recommended_next_action_type:
    'execute_now' | 'inspect' | 'clarify' | 'start_mission' | 'resume_mission';
  deterministic_reason: string;
  llm_consult_recommended: boolean;
  llm_consult_prompt?: string;
  timestamp: string;
}

interface OperatorResponsePreview {
  kind: 'operator-response-preview';
  format: 'plain-text';
  text: string;
}

type PacketFile = OperatorInteractionPacket | SystemStatusReportLike | OperatorResponsePreview;

const APPROVED_PACKET_COMMAND_SCRIPTS = new Set([
  'dist/scripts/cli.js',
  'dist/scripts/mission_controller.js',
  'dist/scripts/run_pipeline.js',
]);

export interface ActuatorRecord {
  name: string;
  path: string;
  description: string;
  status: string;
  contractSchema?: string;
}

type MobileAppProfileRecord = MobileAppProfileIndex['profiles'][number];
interface WebAppProfileIndexRecord {
  id: string;
  platform: 'browser';
  title: string;
  path: string;
  description: string;
  tags?: string[];
}

const rootDir = pathResolver.rootDir();

export function readCliTextFile(filePath: string, label: string): string {
  if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) {
    throw new DiagnosticError({
      code: 'CLI_INPUT_INVALID',
      what: `${label} must be a regular file`,
      evidence: filePath,
      next: 'pass a readable file path inside the repository',
    });
  }
  return readTextFile(filePath);
}
const ORCHESTRATOR_PACKET_DIR = path.join(rootDir, 'active/shared/tmp/orchestrator');
let activeCliArgs: string[] = [];
let activeCliPrint: Print = () => undefined;

function printText(value: unknown = ''): void {
  const rendered = typeof value === 'string' ? value : String(value);
  activeCliPrint(rendered.endsWith('\n') ? rendered.slice(0, -1) : rendered);
}

/**
 * @deprecated Thin wrapper over `@agent/core`'s `resolveLocale`. `--locale`
 * takes the `explicit` slot of the unified precedence chain; when absent,
 * resolution now falls through identity → `KYBERION_LOCALE` →
 * `KYBERION_UI_LOCALE` (deprecated) → `LANG` → catalog default, instead of
 * the old CLI-only chain (`--locale` → `KYBERION_UI_LOCALE` → `LANG` →
 * `'en'`). This is the I18N-01 unification: every locale resolver now
 * agrees on the same result for the same environment.
 */
function resolveLocale(args: string[] = activeCliArgs): SupportedLocale {
  const localeArgIndex = args.indexOf('--locale');
  const localeArg = localeArgIndex >= 0 ? args[localeArgIndex + 1] : undefined;
  return resolveUnifiedLocale({ explicit: localeArg });
}

function stripLocaleArg(args: string[]): string[] {
  const nextArgs = [...args];
  const localeArgIndex = nextArgs.indexOf('--locale');
  if (localeArgIndex === -1) {
    return nextArgs;
  }
  nextArgs.splice(localeArgIndex, nextArgs[localeArgIndex + 1] ? 2 : 1);
  return nextArgs;
}

export function stripNpmSeparatorArg(args: string[]): string[] {
  return args.filter((arg) => arg !== '--');
}

/** Node argv for `pnpm kyberion run <actuator>`. Forwards `--dry-run` unchanged. */
export function buildKyberionRunNodeArgs(script: string, rawArgs: string[]): string[] {
  const { args } = extractBranchArg(rawArgs);
  return [script, ...stripNpmSeparatorArg(args)];
}

/**
 * I18N-02: thin wrapper delegating to `@agent/core`'s type-safe `t()`. Kept
 * as a local `(key, locale)` shim rather than calling `coreT` directly at
 * every one of this file's ~90 call sites, since those all pass a bare
 * (unqualified) key with no `params` argument.
 */
function t(key: VocabularyKey, locale = resolveLocale()): string {
  return coreT(key, undefined, locale);
}

export function normalizeActuators(index: {
  s?: RawActuatorEntry[];
  actuators?: RawActuatorEntry[];
  skills?: RawActuatorEntry[];
}): ActuatorRecord[] {
  const rawActuators = index.actuators || index.s || index.skills || [];

  return rawActuators
    .map((actuator) => ({
      name: actuator.n || actuator.name || path.basename(actuator.path),
      path: actuator.path,
      description: actuator.d || actuator.description || 'No description available.',
      status: actuator.s || actuator.status || 'unknown',
      contractSchema: actuator.contract_schema,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function loadActuators(): ActuatorRecord[] {
  return loadActuatorManifestCatalog().map((entry) => ({
    name: entry.n,
    path: entry.path,
    description: entry.d,
    status: entry.s,
    contractSchema: entry.contract_schema,
  }));
}

export function searchActuators(actuators: ActuatorRecord[], query: string): ActuatorRecord[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return actuators;
  }

  return actuators.filter(
    (actuator) =>
      actuator.name.toLowerCase().includes(normalizedQuery) ||
      actuator.description.toLowerCase().includes(normalizedQuery) ||
      actuator.path.toLowerCase().includes(normalizedQuery)
  );
}

export function extractBranchArg(args: string[]): { branchId?: string; args: string[] } {
  const nextArgs = [...args];
  const branchIndex = nextArgs.indexOf('--branch');

  if (branchIndex === -1) {
    return { args: nextArgs };
  }

  const branchId = nextArgs[branchIndex + 1];
  nextArgs.splice(branchIndex, branchId ? 2 : 1);

  return { branchId, args: nextArgs };
}

export function resolveMissionStatePathForBanner(missionId: string): string {
  // The mission's own location; an unknown mission throws OWNER_NOT_FOUND,
  // which the banner treats like a missing state file (no banner).
  const missionPath = resolveMissionDir(missionId);
  return assertSafeRepositoryPath(path.join(missionPath, 'mission-state.json'));
}

function printMissionContextBanner(missionId?: string) {
  if (!missionId) {
    return;
  }

  let statePath: string;
  try {
    statePath = resolveMissionStatePathForBanner(missionId);
  } catch {
    return;
  }
  if (!safeExistsSync(statePath)) {
    return;
  }

  try {
    const state = loadStateAtPath(statePath);
    if (!state) return;
    printText(
      chalk.cyan(
        `\n🧠 BRAIN: Context hydrated from mission "${missionId}" (Status: ${state.status || 'unknown'})\n`
      )
    );
  } catch {
    // Keep the console usable even if mission metadata is malformed.
  }
}

/**
 * SX-08 compatibility route: the legacy intent command now uses the
 * operator's canonical surface entrypoint for both inspection and execution.
 * The old --run flag remains accepted by the argument parser as a
 * compatibility alias; ask already owns the governed execution decision.
 */
export async function routeLegacyIntentToAsk(
  utterance: string,
  mode: 'explain' | 'clarify' = 'explain',
  print: Print = () => undefined
): Promise<void> {
  const askFlag = mode === 'clarify' ? '--clarify' : '--explain';
  print(
    `[DEPRECATED] \`pnpm kyberion intent\` is now routed to \`pnpm kyberion ask ${askFlag}\`; use the latter directly.`
  );
  const { main: operatorHomeMain } = await import('./kyberion_home.js');
  await operatorHomeMain(['ask', utterance, askFlag], print);
}

function printActuatorList(actuators: ActuatorRecord[]) {
  printHeader();

  if (actuators.length === 0) {
    printText('No actuators were found in the actuator catalog.');
    return;
  }

  printText(`Indexed actuators: ${actuators.length}\n`);
  actuators.forEach((actuator) => {
    printText(`- ${chalk.bold(actuator.name)} (${actuator.status})`);
    printText(`  ${actuator.description}`);
    printText(`  ${chalk.gray(actuator.path)}`);
  });
}

function printActuatorExampleSummary(actuators: ActuatorRecord[]) {
  printHeader();
  printText('Actuator-owned examples\n');

  let totalExamples = 0;
  for (const actuator of actuators) {
    const examples = loadActuatorExamples(actuator);
    if (examples.length === 0) continue;
    totalExamples += examples.length;
    printText(`- ${chalk.bold(actuator.name)} (${examples.length})`);
    printText(`  ${examples.map((example) => example.id).join(', ')}`);
  }

  if (totalExamples === 0) {
    printText('No actuator-owned examples found.');
    return;
  }

  printText(`\nTotal examples: ${totalExamples}`);
}

function printActuatorInfo(actuator: ActuatorRecord) {
  printHeader();
  printText(`${chalk.bold(actuator.name)} (${actuator.status})`);
  printText(actuator.description);
  printText(`Path: ${actuator.path}`);

  const runnableScript = resolveActuatorPath(actuator.path);
  printText(`Runnable: ${runnableScript ? runnableScript : 'Not built yet (run pnpm build)'}`);
  if (actuator.contractSchema) {
    printText(`Contract schema: ${actuator.contractSchema}`);
  }
  const examples = loadActuatorExamples(actuator);
  printText(`Examples: ${examples.length}`);
}

function resolveActuatorExamplesCatalogPath(actuator: ActuatorRecord): string {
  return assertSafeRepositoryPath(path.join(rootDir, actuator.path, 'examples', 'catalog.json'), {
    allowMissingLeaf: true,
  });
}

export function resolveAppProfileResourcePath(relativePath: string): string {
  const resolved = assertSafeRepositoryPath(
    pathResolver.rootResolve(String(relativePath || '').trim()),
    {
      allowMissingLeaf: false,
    }
  );
  if (!safeLstat(resolved).isFile()) {
    throw new DiagnosticError({
      code: 'APP_PROFILE_RESOURCE_INVALID',
      what: 'resource must be a regular file',
      evidence: relativePath,
      next: 'point the profile entry at an existing file in the repository',
    });
  }
  return resolved;
}

function loadActuatorExamples(actuator: ActuatorRecord): ActuatorExampleRecord[] {
  const catalogPath = resolveActuatorExamplesCatalogPath(actuator);
  if (!safeExistsSync(catalogPath) || !safeLstat(catalogPath).isFile()) {
    return [];
  }

  try {
    return loadActuatorExampleCatalog(catalogPath).examples;
  } catch {
    return [];
  }
}

function printActuatorExamples(actuator: ActuatorRecord) {
  printHeader();
  const examples = loadActuatorExamples(actuator);
  printText(`${chalk.bold(actuator.name)} examples\n`);

  if (examples.length === 0) {
    printText('No actuator-owned examples found.');
    return;
  }

  examples.forEach((example) => {
    printText(`- ${chalk.bold(example.id)}: ${example.title}`);
    printText(`  ${example.description}`);
    printText(`  ${chalk.gray(example.path)}`);
    printText(`  run: node dist/${actuator.path}/src/index.js --input ${example.path}`);
    if (example.tags?.length) {
      printText(`  tags: ${example.tags.join(', ')}`);
    }
  });
}

function resolveMobileAppProfileIndexPath(): string {
  return pathResolver.knowledge('product/orchestration/mobile-app-profiles/index.json');
}

function loadMobileAppProfiles(): MobileAppProfileRecord[] {
  const indexPath = resolveMobileAppProfileIndexPath();
  if (!safeExistsSync(indexPath) || !safeLstat(indexPath).isFile()) {
    return [];
  }
  return loadMobileAppProfileIndex(indexPath, (relativePath) =>
    safeExistsSync(resolveAppProfileResourcePath(relativePath))
  ).profiles;
}

function resolveWebAppProfileIndexPath(): string {
  return pathResolver.knowledge('product/orchestration/web-app-profiles/index.json');
}

function loadWebAppProfiles(): WebAppProfileIndexRecord[] {
  const indexPath = resolveWebAppProfileIndexPath();
  if (!safeExistsSync(indexPath) || !safeLstat(indexPath).isFile()) return [];
  return loadWebAppProfileIndex(indexPath, (relativePath) =>
    safeExistsSync(resolveAppProfileResourcePath(relativePath))
  ).profiles;
}

// ─── Generic profile printer (shared by mobile + web) ──────────────────────────
type AppProfileRecord = {
  id: string;
  platform: string;
  title: string;
  description: string;
  path: string;
  tags?: string[];
};

function printAppProfilesSummary(profiles: AppProfileRecord[], kind: string): void {
  printHeader();
  printText(`${kind} profiles\n`);
  if (profiles.length === 0) {
    printText(`No shared ${kind.toLowerCase()} profiles found.`);
    return;
  }
  profiles.forEach((profile) => {
    printText(`- ${chalk.bold(profile.id)} (${profile.platform})`);
    printText(`  ${profile.title}`);
    printText(`  ${profile.description}`);
    printText(`  ${chalk.gray(profile.path)}`);
    if (profile.tags?.length) printText(`  tags: ${profile.tags.join(', ')}`);
  });
}

function printAppProfile(profiles: AppProfileRecord[], profileId: string, kind: string): void {
  const profile = profiles.find((entry) => entry.id === profileId);
  if (!profile) {
    throw new DiagnosticError({
      code: 'APP_PROFILE_NOT_FOUND',
      what: `${kind} profile "${profileId}" not found`,
      next: 'run the same command without an id to list available profiles',
    });
  }
  printHeader();
  printText(`${chalk.bold(profile.id)} (${profile.platform})`);
  printText(profile.title);
  printText(profile.description);
  printText(`Path: ${profile.path}`);
  if (profile.tags?.length) printText(`Tags: ${profile.tags.join(', ')}`);
}

function printMobileAppProfilesSummary() {
  printAppProfilesSummary(loadMobileAppProfiles(), 'Mobile app');
}
function printMobileAppProfile(profileId: string) {
  printAppProfile(loadMobileAppProfiles(), profileId, 'Mobile app');
}
function printWebAppProfilesSummary() {
  printAppProfilesSummary(loadWebAppProfiles(), 'Web app');
}
function printWebAppProfile(profileId: string) {
  printAppProfile(loadWebAppProfiles(), profileId, 'Web app');
}

function printArtifactInfo(targetPath: string) {
  const resolvedPath = path.resolve(rootDir, targetPath);
  if (!safeExistsSync(resolvedPath)) {
    throw new DiagnosticError({
      code: 'ARTIFACT_NOT_FOUND',
      what: 'artifact not found',
      evidence: targetPath,
      next: 'check the path relative to the repository root',
    });
  }
  const stat = safeStat(resolvedPath);
  const ext = path.extname(resolvedPath).toLowerCase();
  printHeader();
  printText(chalk.bold(path.basename(resolvedPath)));
  printText(`Path: ${targetPath}`);
  printText(`Size: ${stat.size} bytes`);
  printText(`Modified: ${stat.mtime.toISOString()}`);
  if (['.json', '.md', '.txt', '.log', '.adf', '.xml', '.yaml', '.yml'].includes(ext)) {
    const content = readCliTextFile(resolvedPath, 'artifact');
    const preview = content.split('\n').slice(0, 40).join('\n');
    printText('\nPreview:\n');
    printText(preview);
    if (content.split('\n').length > 40) {
      printText('\n... truncated ...');
    }
    return;
  }
  printText('\nBinary artifact. Review this path with an appropriate local viewer if needed.');
}

type OpenArtifactCommand =
  { kind: 'exec'; command: string; args: string[] } | { kind: 'cmd-start'; args: string[] };

function resolveOpenArtifactCommand(targetPath: string): OpenArtifactCommand {
  if (isMacOS()) {
    return { kind: 'exec', command: 'open', args: [targetPath] };
  }
  if (isWindows()) {
    // `cmd /c start "" <path>` is a shell invocation, so it runs through the
    // dedicated secure-io shell-script helper rather than safeExec.
    return { kind: 'cmd-start', args: ['', targetPath] };
  }
  return { kind: 'exec', command: 'xdg-open', args: [targetPath] };
}

async function openArtifact(targetPath: string, reveal = false) {
  if (reveal) {
    const { revealLocalArtifact } = await import('./cli/cli-artifact-reveal.js');
    revealLocalArtifact(rootDir, targetPath);
    printText(`Reveal requested in Finder: ${targetPath}`);
    return;
  }
  const resolvedPath = path.resolve(rootDir, targetPath);
  if (!safeExistsSync(resolvedPath)) {
    throw new DiagnosticError({
      code: 'ARTIFACT_NOT_FOUND',
      what: 'artifact not found',
      evidence: targetPath,
      next: 'check the path relative to the repository root',
    });
  }
  const opener = resolveOpenArtifactCommand(resolvedPath);
  printHeader();
  printText(chalk.bold(path.basename(resolvedPath)));
  printText(`Opening: ${targetPath}`);
  if (opener.kind === 'cmd-start') {
    printText(`Command: ${['cmd', '/c', 'start', ...opener.args].join(' ')}\n`);
    safeExecShellScript('cmd', 'start', {
      scriptArgs: opener.args,
      cwd: rootDir,
      timeoutMs: 120000,
    });
    return;
  }
  printText(`Command: ${[opener.command, ...opener.args].join(' ')}\n`);
  safeExec(opener.command, opener.args, { cwd: rootDir, timeoutMs: 120000 });
}

export function formatOperatorPacketLines(packet: OperatorInteractionPacket): string[] {
  const locale = resolveLocale();
  const lines = [chalk.bold(packet.headline), packet.summary];
  if (packet.readiness) {
    lines.push(
      `${t('cli_readiness', locale)}: ${renderStatus('readiness', packet.readiness, locale)}`
    );
  }
  if (typeof packet.confidence === 'number') {
    lines.push(`${t('cli_confidence', locale)}: ${packet.confidence}`);
  }
  if (packet.missing_inputs?.length) {
    lines.push(`${t('cli_missing_inputs', locale)}: ${packet.missing_inputs.join(', ')}`);
  }
  if (typeof packet.omitted_question_count === 'number' && packet.omitted_question_count > 0) {
    lines.push(
      t('cli_more_questions', locale).replace('{count}', String(packet.omitted_question_count))
    );
  }
  if (packet.suggested_response_style) {
    lines.push(`${t('cli_response_style', locale)}: ${packet.suggested_response_style}`);
  }
  if (packet.questions?.length) {
    lines.push('', `${t('cli_questions', locale)}:`);
    packet.questions.forEach((question) => {
      lines.push(`- ${chalk.bold(question.id)}: ${question.question}`);
      lines.push(`  ${t('cli_reason', locale)}: ${question.reason}`);
      if (question.default_assumption)
        lines.push(`  ${t('cli_default', locale)}: ${question.default_assumption}`);
      if (question.impact) lines.push(`  ${t('cli_impact', locale)}: ${question.impact}`);
    });
  }
  if (packet.next_actions?.length) {
    lines.push('', `${t('cli_next_actions', locale)}:`);
    packet.next_actions.forEach((action) => {
      lines.push(
        `- ${chalk.bold(action.id)}${action.priority ? ` [${action.priority}]` : ''}${action.next_action_type ? ` <${action.next_action_type}>` : ''}: ${action.action}`
      );
      if (action.reason) lines.push(`  ${t('cli_reason', locale)}: ${action.reason}`);
      if (action.suggested_command)
        lines.push(`  ${t('cli_command', locale)}: ${action.suggested_command}`);
      if (action.suggested_pipeline_path)
        lines.push(`  ${t('cli_pipeline', locale)}: ${action.suggested_pipeline_path}`);
      if (action.suggested_followup_request)
        lines.push(`  ${t('cli_follow_up', locale)}: ${action.suggested_followup_request}`);
    });
  }
  return lines;
}

function printOperatorPacket(packet: OperatorInteractionPacket) {
  printHeader();
  for (const line of formatOperatorPacketLines(packet)) {
    printText(line);
  }
}

function printSystemStatusReport(report: SystemStatusReportLike) {
  printHeader();
  printText(chalk.bold(report.headline));
  printText(report.summary);
  if (report.findings?.length) {
    printText(`\n${t('cli_findings')}:`);
    report.findings.forEach((finding) => {
      printText(`- ${chalk.bold(finding.id)} [${finding.severity}]: ${finding.message}`);
      if (finding.detail) printText(`  ${t('cli_detail')}: ${finding.detail}`);
    });
  }
  if (report.next_actions?.length) {
    printText(`\n${t('cli_next_actions')}:`);
    report.next_actions.forEach((action) => {
      printText(
        `- ${chalk.bold(action.id)}${action.priority ? ` [${action.priority}]` : ''}${action.next_action_type ? ` <${action.next_action_type}>` : ''}: ${action.action}`
      );
      if (action.reason) printText(`  ${t('cli_reason')}: ${action.reason}`);
      if (action.suggested_command) printText(`  ${t('cli_command')}: ${action.suggested_command}`);
      if (action.suggested_pipeline_path)
        printText(`  ${t('cli_pipeline')}: ${action.suggested_pipeline_path}`);
      if (action.suggested_followup_request)
        printText(`  ${t('cli_follow_up')}: ${action.suggested_followup_request}`);
    });
  }
}

function printResponsePreview(preview: OperatorResponsePreview) {
  printHeader();
  printText(preview.text);
}

function loadPacketFile(targetPath: string): PacketFile {
  const resolvedPath = path.resolve(rootDir, targetPath);
  assertPacketPathAllowed(resolvedPath);
  if (!safeExistsSync(resolvedPath)) {
    throw new DiagnosticError({
      code: 'PACKET_NOT_FOUND',
      what: 'packet file not found',
      evidence: targetPath,
      next: 'check the path relative to the repository root',
    });
  }
  const content = readCliTextFile(resolvedPath, 'packet file');
  let parsed: unknown;
  try {
    parsed = parseSafeJsonInput(content, 'Packet file');
  } catch (error) {
    throw new DiagnosticError({
      code: 'PACKET_INVALID',
      what: 'packet file contains invalid JSON',
      why: error instanceof Error ? error.message : String(error),
      evidence: targetPath,
      next: 'fix the JSON or regenerate the packet',
    });
  }
  const packet = parseInteractionPacket(parsed);
  if (!packet) {
    throw new DiagnosticError({
      code: 'PACKET_INVALID',
      what: 'packet file contains an invalid packet shape',
      evidence: targetPath,
      next: 'regenerate the packet with the originating pipeline',
    });
  }
  return packet;
}

function isPathWithin(basePath: string, targetPath: string): boolean {
  const relative = path.relative(basePath, targetPath);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function assertPacketPathAllowed(resolvedPath: string): void {
  if (
    resolvedPath === ORCHESTRATOR_PACKET_DIR ||
    isPathWithin(ORCHESTRATOR_PACKET_DIR, resolvedPath)
  ) {
    return;
  }
  throw new DiagnosticError({
    code: 'PACKET_PATH_DENIED',
    what: 'packet path is outside the allowed directory',
    evidence: resolvedPath,
    next: `keep packet files under ${path.relative(rootDir, ORCHESTRATOR_PACKET_DIR)}`,
  });
}

export function assertApprovedNextActionCommand(command: string): void {
  const [bin, ...args] = tokenizeSuggestedCommand(command);
  if (bin !== 'node') {
    throw new DiagnosticError({
      code: 'PACKET_COMMAND_DENIED',
      what: 'only node-based packet commands are allowed',
      why: `received: ${bin || 'empty'}`,
      next: 'suggest a `node dist/scripts/...` command in the packet',
    });
  }
  const script = args[0];
  if (!script || script.startsWith('-')) {
    throw new DiagnosticError({
      code: 'PACKET_COMMAND_DENIED',
      what: 'packet commands must target an approved dist/scripts entrypoint',
      next: 'suggest a `node dist/scripts/...` command in the packet',
    });
  }
  if (!APPROVED_PACKET_COMMAND_SCRIPTS.has(script)) {
    throw new DiagnosticError({
      code: 'PACKET_COMMAND_DENIED',
      what: 'packet command script is not approved',
      evidence: script,
      next: 'choose one of the approved dist/scripts entrypoints',
    });
  }
}

export function assertApprovedPipelinePath(pipelinePath: string): void {
  const resolvedPath = path.resolve(rootDir, pipelinePath);
  const allowed =
    isPathWithin(path.join(rootDir, 'pipelines'), resolvedPath) ||
    isPathWithin(ORCHESTRATOR_PACKET_DIR, resolvedPath);
  if (!allowed || path.extname(resolvedPath) !== '.json') {
    throw new DiagnosticError({
      code: 'PIPELINE_PATH_DENIED',
      what: 'pipeline path is not approved',
      evidence: pipelinePath,
      next: 'use a .json pipeline under pipelines/ or the orchestrator packet dir',
    });
  }
}

function printInteractionPacketFile(targetPath: string) {
  const parsed = loadPacketFile(targetPath);
  if (parsed.kind === 'operator-interaction-packet') {
    printOperatorPacket(parsed);
    return;
  }
  if (parsed.kind === 'system-status-report') {
    printSystemStatusReport(parsed);
    return;
  }
  if (parsed.kind === 'operator-response-preview') {
    printResponsePreview(parsed);
    return;
  }
}

function loadPacketLike(targetPath: string): OperatorInteractionPacket | SystemStatusReportLike {
  const parsed = loadPacketFile(targetPath);
  if (parsed.kind === 'operator-interaction-packet' || parsed.kind === 'system-status-report') {
    return parsed;
  }
  throw new DiagnosticError({
    code: 'PACKET_KIND_UNSUPPORTED',
    what: `unsupported packet kind: ${parsed.kind || 'unknown'}`,
    next: 'expected operator-interaction-packet or system-status-report — regenerate the packet',
  });
}

function tokenizeSuggestedCommand(command: string): string[] {
  const tokens = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return tokens.map((token) => token.replace(/^['"]|['"]$/g, ''));
}

export function classifyNextActionExecutionOutcome(
  packetPath: string,
  action: OperatorPacketAction,
  executedVia: 'command' | 'pipeline',
  executedTarget: string,
  executionFailed: boolean,
  failureSummary: string | undefined,
  output: string
): NextActionExecutionOutcome {
  const normalizedOutput = String(output || '').toLowerCase();
  const explicitType = action.next_action_type;

  let recommended: NextActionExecutionOutcome['recommended_next_action_type'] =
    explicitType || 'inspect';
  let deterministicReason = explicitType
    ? `The action declared next_action_type=${explicitType}.`
    : 'No explicit next_action_type was provided, so inspection is the safe default.';

  if (!explicitType) {
    if (normalizedOutput.includes('missing input') || normalizedOutput.includes('clarification')) {
      recommended = 'clarify';
      deterministicReason =
        'The execution output suggests that additional clarification is still required.';
    } else if (
      normalizedOutput.includes('mission_controller.js resume') ||
      normalizedOutput.includes('resum')
    ) {
      recommended = 'resume_mission';
      deterministicReason = 'The execution path or output indicates a mission resume action.';
    } else if (
      normalizedOutput.includes('mission_controller.js start') ||
      normalizedOutput.includes('activate')
    ) {
      recommended = 'start_mission';
      deterministicReason =
        'The execution path or output indicates mission creation or activation.';
    } else if (executedVia === 'pipeline') {
      recommended = 'inspect';
      deterministicReason =
        'Pipeline execution completed; the next safe step is to inspect outputs and evidence.';
    } else if (action.suggested_command) {
      recommended = 'inspect';
      deterministicReason =
        'Command execution completed; the next safe step is to inspect resulting state or artifacts.';
    }
  }

  const llmConsultRecommended =
    recommended === 'clarify' ||
    normalizedOutput.includes('error') ||
    normalizedOutput.includes('failed') ||
    normalizedOutput.includes('warning');

  return {
    kind: 'next-action-execution-outcome',
    action_id: action.id,
    action_title: action.action,
    source_packet_path: packetPath,
    executed_via: executedVia,
    executed_target: executedTarget,
    execution_failed: executionFailed,
    ...(failureSummary ? { failure_summary: failureSummary } : {}),
    recommended_next_action_type: recommended,
    deterministic_reason: deterministicReason,
    llm_consult_recommended: llmConsultRecommended,
    ...(llmConsultRecommended
      ? {
          llm_consult_prompt: `Classify the outcome of next action "${action.id}" and propose the safest follow-up. Deterministic classification suggested "${recommended}". Output observed: ${output.slice(0, 1200)}`,
        }
      : {}),
    timestamp: nowIso(),
  };
}

function acceptNextAction(packetPath: string, actionId: string) {
  const packet = loadPacketLike(packetPath);
  const nextActions = Array.isArray(packet.next_actions) ? packet.next_actions : [];
  const action = nextActions.find((item) => item.id === actionId);
  if (!action) {
    throw new DiagnosticError({
      code: 'PACKET_ACTION_NOT_FOUND',
      what: `next action "${actionId}" not found in packet`,
      why: nextActions.length
        ? `available: ${nextActions.map((item) => item.id).join(', ')}`
        : 'the packet declares no next_actions',
      next: 'pass one of the action ids listed in the packet',
    });
  }
  printHeader();
  printText(chalk.bold(`Executing next action: ${action.id}`));
  printText(action.action);
  let output = '';
  let executedVia: 'command' | 'pipeline' = 'command';
  let executedTarget = '';
  let executionFailed = false;
  let failureSummary: string | undefined;
  try {
    if (action.suggested_command) {
      assertApprovedNextActionCommand(action.suggested_command);
      const [command, ...args] = tokenizeSuggestedCommand(action.suggested_command);
      if (!command) {
        throw new DiagnosticError({
          code: 'PACKET_ACTION_INVALID',
          what: `next action "${actionId}" has an empty suggested_command`,
          next: 'regenerate the packet with the originating pipeline',
        });
      }
      printText(`Command: ${action.suggested_command}\n`);
      output = safeExec(command, args, { cwd: rootDir, timeoutMs: 120000 });
      executedVia = 'command';
      executedTarget = action.suggested_command;
    } else if (action.suggested_pipeline_path) {
      assertApprovedPipelinePath(action.suggested_pipeline_path);
      printText(`Pipeline: ${action.suggested_pipeline_path}\n`);
      output = safeExec(
        'node',
        ['dist/scripts/run_pipeline.js', '--input', action.suggested_pipeline_path],
        {
          cwd: rootDir,
          timeoutMs: 120000,
        }
      );
      executedVia = 'pipeline';
      executedTarget = action.suggested_pipeline_path;
    } else {
      throw new DiagnosticError({
        code: 'PACKET_ACTION_INVALID',
        what: `next action "${actionId}" has neither suggested_command nor suggested_pipeline_path`,
        why: 'the packet may be malformed or was generated by an outdated pipeline',
        next: 're-run the originating pipeline or ask the orchestrator to regenerate the packet',
      });
    }
  } catch (error: unknown) {
    executionFailed = true;
    const err = error as { message?: string; stdout?: string; stderr?: string };
    failureSummary = err?.message || String(error);
    const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
    const stderr = typeof err?.stderr === 'string' ? err.stderr : '';
    output = [stdout, stderr, failureSummary].filter(Boolean).join('\n');
    if (!executedTarget) {
      if (action.suggested_command) {
        executedVia = 'command';
        executedTarget = action.suggested_command;
      } else if (action.suggested_pipeline_path) {
        executedVia = 'pipeline';
        executedTarget = action.suggested_pipeline_path;
      } else {
        throw error;
      }
    }
  }
  if (output) {
    printText(output);
  }
  const outcome = classifyNextActionExecutionOutcome(
    packetPath,
    action,
    executedVia,
    executedTarget,
    executionFailed,
    failureSummary,
    output
  );
  const outcomePath = path.join(
    rootDir,
    'active/shared/tmp/orchestrator',
    `next-action-outcome-${action.id}.json`
  );
  safeWriteFile(outcomePath, JSON.stringify(outcome, null, 2));
  printText(`\nOutcome classification: ${outcome.recommended_next_action_type}`);
  printText(`Reason: ${outcome.deterministic_reason}`);
  printText(`LLM consult recommended: ${outcome.llm_consult_recommended ? 'yes' : 'no'}`);
  printText(`Outcome artifact: ${outcomePath}`);
  if (
    packet.kind === 'operator-interaction-packet' &&
    packet.refresh_command &&
    packet.refresh_packet_path
  ) {
    printText('\nRefreshing status packet...\n');
    assertApprovedNextActionCommand(packet.refresh_command);
    const [refreshCommand, ...refreshArgs] = tokenizeSuggestedCommand(packet.refresh_command);
    if (!refreshCommand) {
      throw new DiagnosticError({
        code: 'PACKET_REFRESH_INVALID',
        what: 'refresh_command is empty',
        next: 'regenerate the packet with a valid refresh command',
      });
    }
    const refreshOutput = safeExec(refreshCommand, refreshArgs, {
      cwd: rootDir,
      timeoutMs: 120000,
    });
    if (refreshOutput) {
      printText(refreshOutput);
    }
    printInteractionPacketFile(packet.refresh_packet_path);
  }
}

async function printApprovalRequests(channelArg?: string): Promise<void> {
  const { listApprovalRequests } = await import('@agent/core/governance/approval-store');
  printHeader();
  const storageChannels = channelArg ? [channelArg] : undefined;
  const requests = listApprovalRequests({
    storageChannels,
    status: 'pending',
  });

  if (requests.length === 0) {
    printText('No pending approval requests found.');
    return;
  }

  printText(`Pending approvals: ${requests.length}\n`);
  for (const request of requests) {
    printText(`- ${chalk.bold(request.id)} [${request.kind}]`);
    printText(`  ${request.title}`);
    printText(
      `  status: ${request.status} · channel: ${request.storageChannel} · requested by: ${request.requestedBy}${request.requestedByDisplayName ? ` (${request.requestedByDisplayName})` : ''}`
    );
    if (request.veto) {
      printText(
        `  veto window (${request.veto.windowMinutes} min active): ${
          request.veto.deliveredAt
            ? `delivered — proceeds at ${request.veto.proceedsAt ?? 'computed'} unless denied; silence consents`
            : 'awaiting delivery — the clock starts when the notification reaches the operator'
        }`
      );
    }
    if (request.target) {
      printText(
        `  target: ${request.target.serviceId}/${request.target.secretKey} (${request.target.mutation})`
      );
    }
    if (request.risk) {
      printText(
        `  risk: ${request.risk.level} · restart: ${request.risk.restartScope} · strong auth: ${request.risk.requiresStrongAuth ? 'yes' : 'no'}`
      );
    }
    if (request.justification?.reason) {
      printText(`  reason: ${request.justification.reason}`);
    }
    if (request.workflow) {
      const pendingRoles = request.workflow.approvals
        .filter((approval) => approval.status === 'pending')
        .map((approval) => approval.role);
      printText(
        `  workflow: ${request.workflow.workflowId} · pending roles: ${pendingRoles.join(', ') || 'none'}`
      );
    }
  }
}

async function applyApprovalDecision(
  command: 'approve' | 'reject',
  requestId: string | undefined,
  channelArg?: string
): Promise<void> {
  if (!requestId) {
    throw new DiagnosticError({
      code: 'CLI_USAGE',
      what: `Usage: pnpm kyberion ${command} <request-id> [storage-channel]`,
      next: 'run `pnpm kyberion approvals` first to list pending request IDs',
    });
  }

  const { listApprovalRequests } = await import('@agent/core/governance/approval-store');
  const { decideApprovalFromCli } = await import('./lib/approval-cli-decision.js');
  const requests = listApprovalRequests({
    storageChannels: channelArg ? [channelArg] : undefined,
    status: 'pending',
  });
  const request = requests.find((entry) => entry.id === requestId);
  if (!request) {
    throw new DiagnosticError({
      code: 'APPROVAL_NOT_FOUND',
      what: `pending approval request "${requestId}" not found`,
      next: 'run `pnpm kyberion approvals` to list pending request IDs',
    });
  }

  const decision = command === 'approve' ? 'approved' : 'rejected';
  const decided = await decideApprovalFromCli(request, {
    decision,
    note: `decision submitted from terminal via pnpm kyberion ${command}`,
  });

  printHeader();
  printText(`${chalk.bold(decided.id)} ${decision}`);
  printText(`${decided.title}`);
  printText(`storage channel: ${decided.storageChannel}`);
  if (decided.target) {
    printText(
      `target: ${decided.target.serviceId}/${decided.target.secretKey} (${decided.target.mutation})`
    );
  }
  if (decided.workflow) {
    const completedRoles = decided.workflow.approvals
      .filter((approval) => approval.status === decision)
      .map((approval) => approval.role);
    printText(`workflow roles updated: ${completedRoles.join(', ') || 'none'}`);
  }
}

async function requestProjectTrust(
  inputPath: string,
  json = false,
  options: { allowUnattended?: boolean; runsPerDay?: number } = {}
): Promise<void> {
  // A JSON pipeline's request carries its Run Manifest (v2), so one approval
  // pre-approves its external steps; other files keep file-only (v1) trust.
  const { requestPipelineFileTrust } = await import('@agent/core/pipeline/run-manifest');
  const { cliApprovalRequester } = await import('./lib/cli/cli-approval-requester.js');
  const { record, fileOnlyReason } = requestPipelineFileTrust({
    inputPath,
    allowUnattended: options.allowUnattended === true,
    ...(options.runsPerDay !== undefined ? { runsPerDay: options.runsPerDay } : {}),
    requester: cliApprovalRequester(undefined, resolveOperatorDisplayName()),
  });
  if (json) {
    printText(JSON.stringify(record, null, 2));
    return;
  }
  printHeader();
  printText(`${chalk.bold(record.id)} ${record.status}`);
  printText(record.title);
  printText(record.summary);
  if (fileOnlyReason)
    printText(
      `file-only trust (no run manifest): ${fileOnlyReason.replace(/^\[[A-Z_]+\]\s*/u, '')}`
    );
  // The card the approver will be shown (manifest lines for a v2 request).
  for (const line of String(record.details ?? '').split('\n')) {
    if (line.trim()) printText(`  ${line}`);
  }
  printText(`storage channel: ${record.storageChannel}`);
  printText(`Approve after review with: pnpm kyberion approvals --approve ${record.id}`);
  printText(
    `Run after approval with: pnpm pipeline --input ${inputPath} --project-trust-approval ${record.id}`
  );
}

export function resolveActuatorPath(actuatorPath: string): string | null {
  const candidates = [path.join(rootDir, 'dist', actuatorPath, 'src')];

  for (const candidate of candidates) {
    if (!safeExistsSync(candidate)) {
      continue;
    }

    const files = safeReaddir(candidate);
    const main = files.find((file) => file === 'index.js' || file === 'main.js');
    if (main) {
      return path.join(candidate, main);
    }
  }

  return null;
}

function findActuator(actuators: ActuatorRecord[], name: string): ActuatorRecord | undefined {
  const normalizedName = name.trim().toLowerCase();
  return actuators.find((actuator) => actuator.name.toLowerCase() === normalizedName);
}

function runActuator(
  actuators: ActuatorRecord[],
  actuatorName: string | undefined,
  rawArgs: string[],
  missionId?: string
) {
  if (!actuatorName) {
    throw new DiagnosticError({
      code: 'CLI_USAGE',
      what: 'missing actuator name',
      next: 'run `pnpm kyberion list` to see available actuators',
    });
  }

  const actuator = findActuator(actuators, actuatorName);
  if (!actuator) {
    const suggestions = searchActuators(actuators, actuatorName)
      .slice(0, 5)
      .map((match) => match.name);
    throw new DiagnosticError({
      code: 'ACTUATOR_NOT_FOUND',
      what: `actuator "${actuatorName}" not found`,
      ...(suggestions.length > 0 ? { why: `did you mean: ${suggestions.join(', ')}?` } : {}),
      next: 'run `pnpm kyberion list` to see available actuators',
    });
  }

  const { branchId } = extractBranchArg(rawArgs);
  printBranchBanner(branchId);

  const script = resolveActuatorPath(actuator.path);
  if (!script) {
    throw new DiagnosticError({
      code: 'ACTUATOR_BUILD_MISSING',
      what: `actuator "${actuator.name}" is indexed but has no runnable build output`,
      next: 'run `pnpm build` first',
    });
  }

  printText(chalk.blue(`🚀 ACTUATING: ${actuator.name}...\n`));

  try {
    const output = safeExec('node', buildKyberionRunNodeArgs(script, rawArgs), {
      env: { ...process.env, MISSION_ID: missionId || '' },
      timeoutMs: 1800000, // 30 minutes for long-running actuators (media generation, etc.)
    });

    if (output) {
      printText(output);
    }
  } catch (err: any) {
    const isTimeout = /timed?\s*out|timeout|deadline|ETIMEDOUT/i.test(err.message || '');
    const timeoutHint = isTimeout
      ? ' (30-minute timeout exceeded — for long-running tasks, run the actuator directly: `node dist/<path>/src/index.js --input <file>`)'
      : '';
    printText(
      chalk.red(
        `\n${t('cli_error_execution_failed').replace('{message}', err.message)}${timeoutHint}\n`
      )
    );
    if (err.stdout) {
      printText(err.stdout.toString());
    }
    throw err;
  }
}

const READ_ONLY_COMMANDS_WITHOUT_RUNTIME_BOOTSTRAP = new Set([
  'help',
  '--help',
  '-h',
  'list',
  'search',
  'info',
  'examples',
  'mobile-profiles',
  'web-profiles',
  'artifact',
  'open-artifact',
  'packet',
  'approvals',
  'project-trust',
  // Document reading needs no reasoning / embedding / voice runtime.
  'read',
  // Document authoring resolves design catalogs from disk; same cost profile.
  'write',
  // Design diff distills two documents from disk; same cost profile.
  'diff',
  // Perception commands bind only the bridges they need (OCR / STT / ffmpeg).
  'see',
  'listen',
  'watch',
  // Native capture/record resolve their own consent and device bridges.
  'capture',
  'record',
  // permissions status/warmup only talk to the macOS TCC probe helper.
  'permissions',
  // grants list/check/grant/revoke read and write grant records and approvals only.
  'grants',
  // browser-bridge request/status/wait read and write the extension mailbox only.
  'browser-bridge',
  // browser control sessions and steps touch only the control store + mailbox.
  'browser',
  'memory',
  // speak routes through the voice actuator's engine registry, not the
  // bootstrapped python voice bridge / reasoning backends.
  'speak',
  // draw binds only the image-generation bridge it routes through.
  'draw',
  // Pipeline schedule registry edits read and write one JSON file.
  'schedule',
]);

/**
 * LC-13: metadata/status commands must not pay the provider, embedding, or
 * voice bootstrap cost.
 *
 * R03a: readiness observations never need the reasoning bootstrap — it would
 * die on CREDENTIAL_BINDING_REQUIRED under a persisted tenant scope before
 * the probe even runs. The per-verb credential requirement is declared in
 * `@agent/core/foundation/command-credential-policy`: 'none' verbs skip the
 * bootstrap, 'degrading' verbs run on the stub chain when unbound, and real
 * connection verbs keep 'required' — deny-without-claim unchanged.
 */
export function cliCredentialRequirement(args: string[]): CredentialRequirement {
  const normalizedArgs = stripNpmSeparatorArg(stripLocaleArg(args));
  const command = normalizedArgs[0] || 'help';
  // Command-level help is discovery, including model-backed command nouns.
  if (normalizedArgs.slice(0, 2).some((arg) => arg === '--help' || arg === '-h')) return 'none';
  if (READ_ONLY_COMMANDS_WITHOUT_RUNTIME_BOOTSTRAP.has(command)) return 'none';
  if (
    command === 'email' &&
    normalizedArgs[1] === 'deliver' &&
    isWorkflowDryRun(parseCliWorkflowOptions(normalizedArgs.slice(2)))
  )
    return 'none';
  return cliCommandCredentialRequirement({ command, subcommand: normalizedArgs[1] });
}

export function shouldBootstrapRuntime(args: string[]): boolean {
  return cliCredentialRequirement(args) !== 'none';
}

const CLI_COMMAND_HANDLERS: Record<string, CliCommandHandler> = createCliCommandHandlers({
  printText,
  searchActuators,
  findActuator,
  readCliTextFile,
  routeLegacyIntentToAsk,
  applyApprovalDecision,
  acceptNextAction,
  printApprovalRequests,
  printActuatorList,
  printActuatorInfo,
  printActuatorExamples,
  printActuatorExampleSummary,
  printMobileAppProfile,
  printMobileAppProfilesSummary,
  printWebAppProfile,
  printWebAppProfilesSummary,
  printArtifactInfo,
  openArtifact,
  printInteractionPacketFile,
  requestProjectTrust,
  runActuator,
});

async function mainImpl(args: string[] = [], print: Print = () => undefined) {
  activeCliArgs = [...args];
  const missionId = getRegisteredEnvText('MISSION_ID');
  printMissionContextBanner(missionId);

  const actuators = loadActuators();
  const locale = resolveLocale(args);
  const normalizedArgs = stripNpmSeparatorArg(stripLocaleArg(args));
  const [command = 'help', firstArg, ...restArgs] = normalizedArgs;

  const credentialRequirement = cliCredentialRequirement(normalizedArgs);
  if (credentialRequirement !== 'none') {
    // installReasoningBackends already installs the voice bridge; load both
    // modules only for commands that reach a backend.
    const { installReasoningBackends } = await import('@agent/core/reasoning/reasoning-bootstrap');
    installReasoningBackends({ credentialRequirement });
  }

  // Legacy model/effect handlers do not all parse help themselves. Terminate
  // command-level help through the shared renderer before entering those paths.
  const commandHelp = normalizedArgs[1] === '--help' || normalizedArgs[1] === '-h';
  const helpOnly = commandHelp && !READ_ONLY_COMMANDS_WITHOUT_RUNTIME_BOOTSTRAP.has(command);
  const handler = CLI_COMMAND_HANDLERS[helpOnly ? 'help' : command];
  if (handler) {
    await handler({
      command,
      firstArg,
      restArgs,
      normalizedArgs,
      args,
      actuators,
      locale,
      print,
      missionId,
    });
    return;
  }

  throw new DiagnosticError({
    code: 'CLI_UNKNOWN_COMMAND',
    what: t('cli_error_unknown_command', locale).replace('{command}', command),
  });
}

export async function main(args: string[] = [], print: Print = () => undefined) {
  const previousPrint = activeCliPrint;
  activeCliPrint = print;
  try {
    return await withPresentationOutputPrinter(print, () => mainImpl(args, print));
  } finally {
    activeCliPrint = previousPrint;
  }
}

export const runCli = defineScript({
  name: 'cli',
  flags: [],
  run: ({ argv, print }) => main(argv, print),
});

if (
  isDirectScript(import.meta.url, 'cli.ts') ||
  isDirectScript(import.meta.url, 'cli.js') ||
  isDirectScript(import.meta.url, 'cli.bundle.js')
)
  void runCli();
