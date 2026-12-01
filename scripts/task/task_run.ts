#!/usr/bin/env node
import { hasCliFlag } from '@agent/core/cli-guard';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { physicalScopedPath } from '@agent/core/physical-namespace';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeReaddir,
  safeReadFileSnapshot,
} from '@agent/core/secure-io';
import { currentScope } from '@agent/core/scope-context';
import { resolveCliOperatorIdentity } from '@agent/core/governance/cli-operator-principal';
import { getRegisteredEnvText } from '@agent/core/foundation';
import { parseSafeJsonObjectInput } from '../lib/json-input.js';
import { defineScript, isDirectScript } from '../lib/harness.js';
import { loadTaskRecord, loadTaskScenario, type TaskScenario } from '../lib/task-scenario.js';
import { sha256Hex } from '@agent/core/foundation/hash';

type TaskRunArgs = {
  scenarioId?: string;
  profile?: string;
  execute?: boolean;
  result?: string;
  outcome?: 'helpful' | 'missed';
  help?: boolean;
};

type TaskRunOptions = {
  allowExternalProfilePath?: boolean;
};

const DEFAULT_SCENARIO_DIR = pathResolver.rootResolve('knowledge/product/task-scenarios');
const PERSONAL_TASK_PROFILE_DIR = pathResolver.rootResolve('knowledge/personal/task-profiles');

function resolveScenarioDir(): string {
  const override = getRegisteredEnvText('KYBERION_TASK_SCENARIO_DIR')?.trim();
  return override
    ? assertSafeRepositoryPath(path.resolve(override), { allowMissingLeaf: true })
    : DEFAULT_SCENARIO_DIR;
}

function loadScenarioFiles(scenarioDir = resolveScenarioDir()): string[] {
  const safeScenarioDir = assertSafeRepositoryPath(scenarioDir, { allowMissingLeaf: true });
  if (!safeExistsSync(safeScenarioDir) || !safeLstat(safeScenarioDir).isDirectory()) return [];
  return safeReaddir(safeScenarioDir)
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => assertSafeRepositoryPath(path.join(safeScenarioDir, entry)))
    .filter((filePath) => safeLstat(filePath).isFile())
    .sort((left, right) => left.localeCompare(right));
}

function loadScenario(filePath: string): TaskScenario {
  return loadTaskScenario(filePath);
}

function loadScenarioById(scenarioId: string): TaskScenario | undefined {
  return loadScenarioFiles()
    .map(loadScenario)
    .find((scenario) => scenario.id === scenarioId);
}

function parseArgs(argv: string[]): TaskRunArgs {
  const args = argv.filter((arg) => arg !== '--json' && arg !== '--quiet');
  const parsed: TaskRunArgs = {};

  if (args.length > 0 && (args[0] === 'help' || args[0] === '--help' || args[0] === '-h')) {
    parsed.help = true;
    return parsed;
  }
  if (args.length > 0 && !args[0].startsWith('--')) {
    parsed.scenarioId = args.shift();
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--profile') {
      parsed.profile = args[++i];
    } else if (arg === '--result') {
      parsed.result = args[++i];
      if (!parsed.result || parsed.result.startsWith('--'))
        throw new Error('Supply a result run ID');
    } else if (arg === '--outcome') {
      const outcome = args[++i];
      if (outcome !== 'helpful' && outcome !== 'missed')
        throw new Error('Choose helpful or missed');
      parsed.outcome = outcome;
    } else if (arg === '--dry-run') {
      if (hasCliFlag(args, '--execute')) throw new Error('Use either --dry-run or --execute');
    } else if (arg === '--execute') {
      parsed.execute = true;
    } else {
      throw new Error(`Unknown task run option: ${arg}`);
    }
  }

  if (parsed.result && (parsed.execute || parsed.profile || hasCliFlag(args, '--dry-run')))
    throw new Error('Use --result separately from running or previewing a task');
  if (parsed.outcome && !parsed.result) throw new Error('Use --outcome with --result');
  return parsed;
}

export function taskRunUsage(): string {
  return 'Usage: pnpm task:run <scenario-id> [--profile <path>] [--dry-run | --execute] [--json] or pnpm task:run <scenario-id> --result <run-id> [--outcome helpful|missed] [--json]';
}

function resolveProfilePath(
  scenario: TaskScenario,
  override?: string,
  options: TaskRunOptions = {}
): string {
  const resolved = assertSafeRepositoryPath(
    pathResolver.rootResolve(override || scenario.first_run.profile_output),
    { allowMissingLeaf: true }
  );
  const relative = path.relative(pathResolver.rootDir(), resolved);
  if (relative.startsWith('..')) {
    throw new Error(
      `Profile path must stay within the workspace: ${override || scenario.first_run.profile_output}`
    );
  }
  if (options.allowExternalProfilePath) {
    return resolved;
  }
  const personalProfileRelative = path.relative(PERSONAL_TASK_PROFILE_DIR, resolved);
  if (personalProfileRelative.startsWith('..') || path.isAbsolute(personalProfileRelative)) {
    throw new Error(
      `Profile path must stay within knowledge/personal/task-profiles/: ${override || scenario.first_run.profile_output}`
    );
  }
  return resolved;
}

function loadProfile(profilePath: string): Record<string, unknown> {
  return loadTaskRecord(profilePath, 'TaskScenario profile');
}

function renderApprovalBoundary(boundary: TaskScenario['approval_boundary']): string {
  const requiredFor = boundary.required_for.length > 0 ? boundary.required_for.join(', ') : 'none';
  return `${boundary.default_action} (required for: ${requiredFor})`;
}

function formatArtifactHint(artifact: string): string {
  if (artifact.startsWith('active/')) {
    return artifact;
  }
  return `active/shared/tmp/${artifact}`;
}

export function describeTaskRun(
  scenarioId: string,
  profileOverride?: string,
  options: TaskRunOptions = {}
): string {
  const scenario = loadScenarioById(scenarioId);
  if (!scenario) {
    throw new Error(`Unknown TaskScenario: ${scenarioId}`);
  }

  const profilePath = resolveProfilePath(scenario, profileOverride, options);
  const requiresProfile = scenario.repeat_run.params_from_profile;
  let profileReadDenied = false;
  let profile: Record<string, unknown> | null = null;
  if (requiresProfile || profileOverride) {
    try {
      if (safeExistsSync(profilePath) && safeLstat(profilePath).isFile())
        profile = loadProfile(profilePath);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('[ROLE_VIOLATION]'))) throw error;
      profileReadDenied = true;
    }
  }
  const reviewedDraft = Boolean(scenario.repeat_run.reviewed_pipeline_sha256);
  const artifactList = scenario.result.artifacts
    .flatMap((artifact) =>
      reviewedDraft
        ? [`- ${artifact}`]
        : [`- ${artifact}`, `  Likely path: ${formatArtifactHint(artifact)}`]
    )
    .join('\n');
  const nextActions =
    requiresProfile && profileReadDenied
      ? [
          'Check your personal access with pnpm kyberion onboarding check --json.',
          `Re-run pnpm task:run ${scenario.id} --dry-run from the verified personal scope.`,
        ]
      : requiresProfile && !profile
        ? [
            `Run pnpm task:init ${scenario.id} to create the profile.`,
            'Review the generated profile.',
            `Re-run pnpm task:run ${scenario.id} --dry-run.`,
          ]
        : [
            'Review the plan and expected artifacts.',
            scenario.repeat_run.reviewed_pipeline_sha256
              ? `Run pnpm task:run ${scenario.id} --execute to create the reviewed draft.`
              : 'Execution is unavailable until the scenario has a reviewed pipeline binding.',
          ];

  return [
    `TaskScenario: ${scenario.id}`,
    `Status: dry-run only; no external side effects`,
    `Title: ${scenario.title}`,
    `Description: ${scenario.description}`,
    `Inputs:`,
    `- Sources: ${scenario.input.sources.join(', ')}`,
    `- Profile: ${profilePath}`,
    profileReadDenied ? 'Profile access: unverified' : `Profile loaded: ${profile ? 'yes' : 'no'}`,
    `- Pipeline template: ${scenario.repeat_run.pipeline_template}`,
    ...scenario.input.required_params.map((name) => `- Required profile parameter: ${name}`),
    ...(scenario.repeat_run.personal_artifact_inputs ?? []).map(
      (name) =>
        `- ${scenario.input.required_params.includes(name) ? 'Required' : 'Optional'} personal artifact path: ${name}`
    ),
    ...Object.entries(scenario.repeat_run.profile_literals ?? {}).map(
      ([name, value]) => `- Required profile value: ${name} = ${JSON.stringify(value)}`
    ),
    `Expected result:`,
    ...(reviewedDraft
      ? ['Location: owner-only Artifact directory, with exact paths printed on execution.']
      : []),
    artifactList,
    `Approval required before:`,
    `- ${renderApprovalBoundary(scenario.approval_boundary)}`,
    `Next actions:`,
    ...nextActions.map((action, index) => `- ${index + 1}. ${action}`),
  ].join('\n');
}

export async function main(
  argv: string[] = [],
  print: (value: unknown) => void = () => undefined,
  json = false
): Promise<void> {
  const args = parseArgs(argv);
  if (args.help) {
    print(taskRunUsage());
    return;
  }
  if (!args.scenarioId) {
    print(taskRunUsage());
    throw new Error('Missing scenario id');
  }

  if (args.result) {
    const { evaluateTaskResult } = await import('./task_result_feedback.js');
    print(await evaluateTaskResult(args.scenarioId, args.result, args.outcome));
    return;
  }

  if (!args.execute) {
    const plan = describeTaskRun(args.scenarioId, args.profile);
    print(
      json || hasCliFlag(argv, '--json')
        ? { status: 'ok', scenarioId: args.scenarioId, dryRun: true, plan }
        : plan
    );
    return;
  }

  const scenario = loadScenarioById(args.scenarioId);
  if (!scenario) {
    throw new Error(`Unknown TaskScenario: ${args.scenarioId}`);
  }

  const profilePath = resolveProfilePath(scenario, args.profile);
  if (scenario.repeat_run.params_from_profile && !safeExistsSync(profilePath)) {
    throw new Error(`Missing profile for ${scenario.id}. Run pnpm task:init ${scenario.id} first.`);
  }
  const profile = scenario.repeat_run.params_from_profile ? loadProfile(profilePath) : undefined;
  const answers = profile?.answers;
  if (
    profile &&
    (profile.scenario_id !== scenario.id ||
      !answers ||
      typeof answers !== 'object' ||
      Array.isArray(answers))
  )
    throw new Error('[TASK_PROFILE_INVALID] Select a matching profile with reviewed answers');
  print(await executeReviewedTaskScenario(scenario.id, (answers ?? {}) as Record<string, unknown>));
}

/** Apply a reviewed product draft to values supplied by a trusted entry point. */
export async function executeReviewedTaskScenario(
  scenarioId: string,
  values: Record<string, unknown>
) {
  if (getRegisteredEnvText('KYBERION_TASK_SCENARIO_DIR')?.trim())
    throw new Error(
      '[TASK_EXECUTION_UNAVAILABLE] Execution requires the product TaskScenario catalog'
    );
  const scenario = loadScenarioById(scenarioId);
  if (!scenario) throw new Error(`Unknown TaskScenario: ${scenarioId}`);
  if (
    !/^knowledge\/product\/pipeline-templates\/[a-z0-9-]+\.json$/u.test(
      scenario.repeat_run.pipeline_template
    )
  )
    throw new Error('[TASK_PIPELINE_REVIEW_REQUIRED] Select a reviewed product template');

  const digest = scenario.repeat_run.reviewed_pipeline_sha256;
  if (!digest)
    throw new Error(
      '[TASK_EXECUTION_UNAVAILABLE] This scenario has no reviewed draft execution binding'
    );
  const required = scenario.input.required_params;
  if (
    required.some(
      (name) => !Object.hasOwn(values, name) || values[name] == null || values[name] === ''
    )
  )
    throw new Error(
      '[TASK_PROFILE_INVALID] Complete the required profile parameters before execution'
    );
  for (const [name, expected] of Object.entries(scenario.repeat_run.profile_literals ?? {})) {
    if (values[name] !== expected)
      throw new Error(
        `[TASK_PROFILE_INVALID] Set ${name} to ${JSON.stringify(expected)} for this reviewed draft`
      );
  }
  if (scenario.repeat_run.profile_literals) {
    const unsupported = (scenario.input.optional_params ?? []).find((name) => values[name] != null);
    if (unsupported) {
      throw new Error(
        `[TASK_PROFILE_INVALID] ${unsupported} is unavailable for this reviewed draft`
      );
    }
  }
  const context = Object.fromEntries(
    [...required, ...(scenario.input.optional_params ?? [])]
      .filter((name) => Object.hasOwn(values, name))
      .map((name) => [name, values[name]])
  );
  if (scenario.repeat_run.require_selected_tenant) {
    const { tenant_slug: tenant } = currentScope();
    const identity = tenant ? resolveCliOperatorIdentity({ tenantSlug: tenant }) : null;
    if (!tenant || context.tenant_slug !== tenant || !identity?.principalId || !identity.tenantRole)
      throw new Error(
        '[TASK_PROFILE_INVALID] Select the matching tenant with a verified operator membership'
      );
  }
  const owner = getRegisteredEnvText('KYBERION_NHI_ID')?.trim();
  if (!owner)
    throw new Error('[TASK_EXECUTION_IDENTITY_REQUIRED] Select a configured owner identity');
  const artifacts = scenario.result.artifacts;
  const directoryKey = scenario.repeat_run.output_directory_context_key;
  const bindings = Object.entries(
    scenario.repeat_run.output_bindings ?? (directoryKey ? {} : { output_path: artifacts[0] })
  );
  const filenames = new Set(artifacts);
  if (
    filenames.size !== artifacts.length ||
    artifacts.some((filename) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(filename)) ||
    (directoryKey
      ? bindings.length > 0
      : bindings.length !== artifacts.length ||
        new Set(bindings.map(([, filename]) => filename)).size !== artifacts.length ||
        bindings.some(([, filename]) => !filenames.has(filename)))
  ) {
    throw new Error(
      '[TASK_PIPELINE_REVIEW_REQUIRED] Each declared artifact requires a distinct output binding'
    );
  }
  const artifactScope = { tier: 'personal', scope_kind: 'system', nhi_id: owner } as const;
  const artifactRoot = pathResolver.rootResolve(
    physicalScopedPath('active/shared/artifacts', artifactScope)
  );
  for (const name of scenario.repeat_run.personal_artifact_inputs ?? []) {
    const value = context[name];
    if (value == null && !required.includes(name)) continue;
    if (typeof value !== 'string' || !value.trim() || /[{}]/u.test(value))
      throw new Error(`[TASK_PROFILE_INVALID] Set ${name} to a personal artifact file`);
    const resolved = assertSafeRepositoryPath(pathResolver.rootResolve(value), {
      allowMissingLeaf: true,
    });
    const relative = path.relative(artifactRoot, resolved);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      !safeExistsSync(resolved) ||
      !safeLstat(resolved).isFile()
    ) {
      throw new Error(
        `[TASK_PROFILE_INVALID] ${name} must be a regular file in your personal artifact scope`
      );
    }
    context[name] = path.relative(pathResolver.rootDir(), resolved).split(path.sep).join('/');
  }
  const runId = randomUUID();
  const runDirectory = physicalScopedPath(
    'active/shared/artifacts',
    artifactScope,
    'task-scenarios',
    runId
  );
  const artifactPaths = artifacts.map((filename) => path.posix.join(runDirectory, filename));
  const outputContext = directoryKey
    ? { [directoryKey]: runDirectory }
    : Object.fromEntries(
        bindings.map(([key, filename]) => [key, path.posix.join(runDirectory, filename)])
      );
  const { executePipelineFile } = await import('../run_pipeline.js');
  const result = await executePipelineFile(
    pathResolver.rootResolve(scenario.repeat_run.pipeline_template),
    {
      context: { ...context, ...outputContext },
      journalRunId: runId,
      hasHuman: true,
      payloadScope: { tier: 'personal' },
      validateLoadedPipeline: (_pipeline, source) => {
        if (sha256Hex(source) !== digest)
          throw new Error(
            '[TASK_PIPELINE_REVIEW_REQUIRED] The pipeline differs from its reviewed draft binding'
          );
      },
    }
  );
  const invalidArtifacts =
    result.status === 'succeeded'
      ? Object.entries(scenario.result.json_required_fields ?? {}).flatMap(([filename, fields]) => {
          if (!filenames.has(filename)) return [filename];
          try {
            const artifactPath = pathResolver.rootResolve(path.posix.join(runDirectory, filename));
            const parsed = parseSafeJsonObjectInput(
              safeReadFileSnapshot(artifactPath, 1024 * 1024).toString('utf8'),
              'TaskScenario result'
            );
            return fields.every((field) => Object.hasOwn(parsed, field)) ? [] : [filename];
          } catch {
            return [filename];
          }
        })
      : [];
  const pricing = scenario.result.aws_pricing;
  if (pricing && result.status === 'succeeded') {
    try {
      if (
        !filenames.has(pricing.workload) ||
        !filenames.has(pricing.output) ||
        typeof context.aws_region !== 'string'
      )
        throw new Error('[TASK_PRICING_INVALID] Review the pricing bindings');
      const { publishAwsCostBreakdown } = await import('./task_aws_pricing.js');
      publishAwsCostBreakdown({
        workloadPath: pathResolver.rootResolve(path.posix.join(runDirectory, pricing.workload)),
        summaryPath: pathResolver.rootResolve(path.posix.join(runDirectory, pricing.output)),
        priceListPath:
          typeof context.aws_price_list_path === 'string'
            ? pathResolver.rootResolve(context.aws_price_list_path)
            : undefined,
        region: context.aws_region,
      });
    } catch {
      invalidArtifacts.push(pricing.output);
    }
  }
  const report = scenario.result.html_report;
  if (report && result.status === 'succeeded' && !invalidArtifacts.includes(report.source)) {
    try {
      if (
        !filenames.has(report.source) ||
        !filenames.has(report.output) ||
        !report.source.endsWith('.md') ||
        !report.output.endsWith('.html') ||
        typeof context.tenant_theme_id !== 'string'
      )
        throw new Error('[TASK_REPORT_INVALID] Review the report artifact bindings');
      const { tenant_slug: tenant } = currentScope();
      const selectedTenant =
        tenant && resolveCliOperatorIdentity({ tenantSlug: tenant }).tenantRole
          ? tenant
          : undefined;
      const { publishTaskHtmlReport } = await import('./task_html_report.js');
      publishTaskHtmlReport({
        title: report.title,
        subtitle: report.subtitle,
        summaryPath: pathResolver.rootResolve(path.posix.join(runDirectory, report.source)),
        outputPath: pathResolver.rootResolve(path.posix.join(runDirectory, report.output)),
        designSystemId: context.tenant_theme_id,
        tenantSlug: selectedTenant,
      });
    } catch {
      invalidArtifacts.push(report.output);
    }
  }
  const status = invalidArtifacts.length ? 'artifact_validation_failed' : result.status;
  const resultFeedback =
    status === 'succeeded'
      ? (await import('./task_result_feedback.js')).publishTaskResultReceipt({
          owner,
          scenarioId: scenario.id,
          runId,
          runDirectory,
          artifactPaths,
        })
      : {};
  return {
    scenarioId: scenario.id,
    status,
    ...(invalidArtifacts.length ? { invalid_artifacts: invalidArtifacts } : {}),
    run_id: result.runId,
    dryRun: false,
    ...(status === 'succeeded'
      ? {
          ...resultFeedback,
          artifact_paths: artifactPaths,
          ...(artifactPaths.length === 1 ? { artifact_path: artifactPaths[0] } : {}),
        }
      : {}),
  };
}

const script = defineScript({
  name: 'task:run',
  flags: ['json', 'dry-run', 'quiet'],
  run: ({ argv, print, json, dryRun }) => {
    if (dryRun && (hasCliFlag(argv, '--execute') || hasCliFlag(argv, '--outcome')))
      throw new Error('Choose preview, execution, or evaluation before continuing');
    return main(argv, print, json);
  },
});
if (
  isDirectScript(import.meta.url, 'task_run.ts') ||
  isDirectScript(import.meta.url, 'task_run.js')
) {
  void script();
}
