import {
  isRecord,
  nowIso,
  parsePersistedPipelineStrategy,
  parseSafeJsonInput,
  parseSafeJsonObjectValue,
  readJson,
} from '@agent/core/foundation';
import type { AdfEngineContext, AdfRunResult, AdfStep } from '@agent/core/pipeline/adf-engine';
import { logger } from '@agent/core/core';
import {
  safeReadFile,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  safeReaddir,
  safeLstat,
  assertSafeRepositoryPath,
} from '@agent/core/secure-io';
import {
  runAdfActuatorPipeline,
  defineActuatorPipelineBase,
} from '@agent/core/actuator/actuator-sdk';
import {
  DEFAULT_MAX_PIPELINE_STEPS,
  DEFAULT_PIPELINE_TIMEOUT_MS,
} from '@agent/core/contracts/execution-bounds';
import { evaluateCondition, resolveWriteArtifactSpec } from '@agent/core/pipeline/logic-utils';
import * as pathResolver from '@agent/core/path-resolver';
import {
  loadCapabilityRegistry,
  scanProviderCapabilities,
} from '@agent/core/provider/provider-capability-scanner';
import { retry, getRetryDefaults } from '@agent/core/async-utils';

import { runGovernedCommand, runGovernedShellScript } from '@agent/core/command-runner';
import { createActuatorTrace, finalizeActuatorTrace } from '@agent/core/actuator/actuator-trace';
import { ensureDefaultOpPreflight } from '@agent/core/pipeline/op-preflight-defaults';
import { runOpPreflight } from '@agent/core/pipeline/op-preflight';
import type { TraceContext } from '@agent/core/analysis/trace';
import { getAllFiles } from '@agent/core/fs-utils';
import type { EvidenceMeta } from '@agent/core/contracts/evidence';
import { retainOversizedResult } from './retained-result.js';
import * as path from 'node:path';
import * as vm from 'node:vm';
import type { PipelineStep } from '@agent/core/actuator/actuator-op-registry';

const DEFAULT_CODE_RETRY = getRetryDefaults('code-actuator:defaults');

function resolveCodeRepositoryPath(rootDir: string, value: unknown, label: string): string {
  const requested = String(value ?? '').trim();
  if (!requested) throw new Error(`[${label}] path is required`);
  return assertSafeRepositoryPath(path.resolve(rootDir, requested), {
    allowMissingLeaf: true,
  });
}

function isExistingRegularFile(filePath: string): boolean {
  if (!safeExistsSync(filePath)) return false;
  try {
    return safeLstat(filePath).isFile();
  } catch {
    return false;
  }
}

function readCodeJson(filePath: string, label: string): unknown {
  if (!isExistingRegularFile(filePath)) {
    throw new Error(`${label} must be an existing regular file: ${filePath}`);
  }
  return readJson(filePath);
}

const {
  buildRetryOptions,
  assertUnsafeShellAllowed,
  gates: { assertUnsafeJsAllowed },
} = defineActuatorPipelineBase({
  manifestPath: pathResolver.rootResolve('libs/actuators/code-actuator/manifest.json'),
  retryDefaults: DEFAULT_CODE_RETRY,
  retryFallbackCategories: ['resource_unavailable', 'timeout'],
  unsafeGates: { assertUnsafeJsAllowed: { env: 'KYBERION_ALLOW_UNSAFE_JS', label: 'JS' } },
});

/**
 * Code-Actuator v2.1.0 [AUTONOMOUS CONTROL ENABLED]
 * Strictly compliant with Layer 2 (Shield).
 * Generic data pipeline engine for source code analysis with Control Flow and Safety Guards.
 */

export type { PipelineStep };

export interface CodeAction {
  action: 'pipeline' | 'reconcile';
  steps?: PipelineStep[];
  strategy_path?: string;
  context?: Record<string, unknown>;
  options?: {
    max_steps?: number;
    timeout_ms?: number;
  };
}

interface GlobalSkillIndexEntry {
  n: string;
  path: string;
  d: string;
  s: string;
  version?: string;
  capability_count?: number;
}

interface GlobalSkillIndex {
  v?: string;
  t?: number;
  u?: string;
  s?: GlobalSkillIndexEntry[];
}

export async function handleAction(input: CodeAction) {
  if (input.action === 'reconcile') {
    ensureDefaultOpPreflight();
    const preflight = await runOpPreflight({
      op: 'code:reconcile',
      params: {
        ...(input.strategy_path ? { strategy_path: input.strategy_path } : {}),
        ...(input.options ? { options: input.options } : {}),
      },
      context: input.context,
      source: 'actuator',
    });
    if (preflight.decision !== 'allow') {
      throw new Error(
        `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || 'Operation code:reconcile was not admitted.'}`
      );
    }
    const strategyPath =
      typeof preflight.input.strategy_path === 'string'
        ? preflight.input.strategy_path
        : input.strategy_path;
    const options =
      preflight.input.options && typeof preflight.input.options === 'object'
        ? (preflight.input.options as CodeAction['options'])
        : input.options;
    return await performReconcile({ ...input, strategy_path: strategyPath, options });
  }
  if (input.action !== 'pipeline') {
    throw new Error(`Unsupported action: ${input.action}`);
  }
  const traceCtx = createActuatorTrace('code-actuator', 'pipeline');
  traceCtx.startSpan('code:pipeline', {
    stepCount: Array.isArray(input.steps) ? input.steps.length : 0,
  });
  try {
    const result = await executePipeline(
      input.steps || [],
      input.context || {},
      input.options,
      traceCtx
    );
    traceCtx.endSpan('ok');
    return { ...result, ...finalizeActuatorTrace(traceCtx) };
  } catch (err: unknown) {
    const message = errorMessage(err);
    traceCtx.endSpan('error', message);
    return {
      status: 'error',
      message,
      ...finalizeActuatorTrace(traceCtx),
    };
  }
}

// AR-01 Task 2: hand-rolled loop replaced by the canonical engine. traceCtx
// span parity is preserved by wrapping each op handler (span per step, same
// code:<type>:<op> naming); nested control failures now propagate instead of
// being silently absorbed (AR-06 no-silent-failure).
export async function executePipeline(
  steps: PipelineStep[],
  initialCtx: AdfEngineContext = {},
  options: CodeAction['options'] = {},
  traceCtx?: TraceContext
) {
  const rootDir = pathResolver.rootDir();
  const MAX_STEPS = options.max_steps || DEFAULT_MAX_PIPELINE_STEPS;
  const TIMEOUT = options.timeout_ms || DEFAULT_PIPELINE_TIMEOUT_MS;

  let ctx: AdfEngineContext = { ...initialCtx, root: rootDir };
  const contextPath =
    typeof initialCtx.context_path === 'string' && initialCtx.context_path
      ? assertSafeRepositoryPath(path.resolve(rootDir, initialCtx.context_path), {
          allowMissingLeaf: true,
        })
      : undefined;

  if (contextPath && safeExistsSync(contextPath)) {
    const saved = await retry(
      async () =>
        parseSafeJsonObjectValue(readCodeJson(contextPath, 'code context'), 'code context'),
      buildRetryOptions()
    );
    ctx = { ...ctx, ...saved };
  }

  let spanCount = 0;
  const traced = async <T>(type: string, op: string, run: () => Promise<T>): Promise<T> => {
    spanCount += 1;
    traceCtx?.startSpan?.(`code:${type}:${op}`, { stepCount: spanCount });
    try {
      const value = await run();
      traceCtx?.endSpan?.('ok');
      return value;
    } catch (err: unknown) {
      traceCtx?.endSpan?.('error', errorMessage(err));
      throw err;
    }
  };

  const result = await runAdfActuatorPipeline({
    actuatorId: 'code',
    steps,
    context: ctx,
    options: { maxSteps: MAX_STEPS, timeoutMs: TIMEOUT },
    handlers: {
      capture: (op, params, currentCtx, resolve) =>
        traced('capture', op, () => opCapture(op, params, currentCtx, resolve)),
      transform: (op, params, currentCtx, resolve) =>
        traced('transform', op, () => opTransform(op, params, currentCtx, resolve)),
      apply: (op, params, currentCtx, resolve) =>
        traced('apply', op, async () => {
          await opApply(op, params, currentCtx, resolve);
          return currentCtx;
        }),
      control: (op, params, currentCtx, runSteps, resolve) =>
        traced('control', op, () => opControl(op, params, currentCtx, runSteps, resolve)),
    },
  });

  ctx = result.context;

  if (contextPath) {
    await retry(async () => {
      safeWriteFile(contextPath, JSON.stringify(ctx, null, 2));
      return undefined;
    }, buildRetryOptions());
  }

  return result;
}

/** Params of one code op: an open record whose context-key fields are text. */
type CodeOpParams = Record<string, unknown> & {
  export_as?: string;
  from?: string;
  repo_path_from?: string;
  requirements_from?: string;
};
type CodeResolve = (value: unknown) => unknown;
const CODE_CONTEXT_KEYS = ['export_as', 'from', 'repo_path_from', 'requirements_from'] as const;

/**
 * Parses the params the engine hands an op. Absent params read as `{}`; a
 * non-object, or a context-key field that is not text, is rejected — those
 * name the context slot the op reads or writes.
 */
function parseCodeOpParams(op: string, raw: unknown): CodeOpParams {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    throw new Error(
      `[INVALID_OP_INPUT] code:${op} params must be an object | evidence: params=${Array.isArray(raw) ? 'array' : typeof raw}`
    );
  }
  const params: CodeOpParams = { ...raw };
  for (const key of CODE_CONTEXT_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null || value === '') {
      delete params[key];
    } else if (typeof value === 'string') {
      params[key] = value;
    } else {
      throw new Error(
        `[INVALID_OP_INPUT] code:${op} ${key} must be a context key string | evidence: ${key}=${typeof value}`
      );
    }
  }
  return params;
}

function isAdfStepLike(value: unknown): value is AdfStep {
  return isRecord(value) && typeof value.type === 'string' && typeof value.op === 'string';
}

/** A nested step list of a control op (`then` / `else` / `pipeline`). */
function nestedSteps(op: string, key: string, value: unknown): AdfStep[] {
  if (Array.isArray(value) && value.every(isAdfStepLike)) return value;
  throw new Error(
    `[INVALID_OP_INPUT] code:${op} ${key} must be a list of steps ({ type, op, params }) | evidence: ${key}=${Array.isArray(value) ? 'array with a non-step entry' : typeof value}`
  );
}

/** Keys a json_update may not set: they rewrite the object's prototype instead of a field. */
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** The `updates` of json_update: a list of `{ key, value }` with a plain field key. */
function parseJsonUpdates(op: string, value: unknown): Array<{ key: string; value: unknown }> {
  if (!Array.isArray(value)) {
    throw new Error(
      `[INVALID_OP_INPUT] code:${op} updates must be a list of { key, value } | evidence: updates=${typeof value}`
    );
  }
  return value.map((entry, index) => {
    const key = isRecord(entry) ? entry.key : undefined;
    if (typeof key !== 'string' && typeof key !== 'number') {
      throw new Error(
        `[INVALID_OP_INPUT] code:${op} updates[${index}].key must be a field name | evidence: key=${typeof key}`
      );
    }
    if (FORBIDDEN_JSON_KEYS.has(String(key))) {
      throw new Error(
        `[INVALID_OP_INPUT] code:${op} updates[${index}].key '${String(key)}' would rewrite the object prototype, not a field`
      );
    }
    return { key: String(key), value: isRecord(entry) ? entry.value : undefined };
  });
}

/**
 * The semgrep `--config` value. Registry ids (`auto`, `p/…`, `r/…`) and
 * http(s) URLs pass through (both fetch rules over the network — semgrep's
 * own egress); a value that starts with `-` would be read as another flag and
 * is rejected; anything else is a rules file that must sit inside the repository.
 */
function resolveSemgrepConfig(rootDir: string, value: unknown): string {
  const config = String(value || 'auto').trim() || 'auto';
  if (config.startsWith('-')) {
    throw new Error(
      `[INVALID_OP_INPUT] code:semgrep_scan config must not start with "-" — it would be parsed as a semgrep flag | evidence: config=${config.slice(0, 64)}`
    );
  }
  if (config === 'auto' || /^(?:p|r|s)\//.test(config) || /^https?:\/\//.test(config)) {
    return config;
  }
  return resolveCodeRepositoryPath(rootDir, config, 'semgrep_scan config');
}

/** The sandbox console of run_js: lines go to the shared logger, never raw stdout. */
const RUN_JS_CONSOLE = {
  log: (...args: unknown[]) => logger.info(`[JS-LOG] ${args.map(String).join(' ')}`),
  error: (...args: unknown[]) => logger.error(`[JS-ERROR] ${args.map(String).join(' ')}`),
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function opControl(
  op: string,
  rawParams: unknown,
  ctx: AdfEngineContext,
  runSteps: (steps: AdfStep[], seedCtx?: AdfEngineContext) => Promise<AdfRunResult>,
  _resolve: CodeResolve
): Promise<AdfEngineContext> {
  const params = parseCodeOpParams(op, rawParams);
  const runNested = async (steps: AdfStep[], seedCtx: AdfEngineContext) => {
    const res = await runSteps(steps, seedCtx);
    if (res.status === 'failed') {
      throw new Error(
        res.results.find((entry) => entry.status === 'failed')?.error || 'nested pipeline failed'
      );
    }
    return res.context;
  };

  const handlers: Record<string, () => Promise<AdfEngineContext>> = {
    if: async () => {
      if (evaluateCondition(params.condition, ctx)) {
        return await runNested(nestedSteps(op, 'then', params.then), ctx);
      } else if (params.else) {
        return await runNested(nestedSteps(op, 'else', params.else), ctx);
      }
      return ctx;
    },
    while: async () => {
      let iterations = 0;
      const requestedMax = Number(params.max_iterations);
      const maxIter = Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : 100;
      const body = nestedSteps(op, 'pipeline', params.pipeline);
      while (evaluateCondition(params.condition, ctx) && iterations < maxIter) {
        ctx = await runNested(body, ctx);
        iterations++;
      }
      return ctx;
    },
  };
  const handler = handlers[op];
  if (!handler) throw new Error(`[UNKNOWN_OP] Unknown op: ${op}`);
  return handler();
}

async function opCapture(
  op: string,
  rawParams: unknown,
  ctx: AdfEngineContext,
  resolve: CodeResolve
): Promise<AdfEngineContext> {
  const params = parseCodeOpParams(op, rawParams);
  const rootDir = pathResolver.rootDir();
  const handlers: Record<string, () => Promise<AdfEngineContext>> = {
    read_file: async () => {
      return {
        ...ctx,
        [params.export_as || 'last_capture']: await retry(
          async () =>
            safeReadFile(resolveCodeRepositoryPath(rootDir, resolve(params.path), 'read_file'), {
              encoding: 'utf8',
            }),
          buildRetryOptions()
        ),
      };
    },
    glob_files: async () => {
      return {
        ...ctx,
        [params.export_as || 'file_list']: retainOversizedResult(
          await retry(
            async () =>
              getAllFiles(resolveCodeRepositoryPath(rootDir, resolve(params.dir), 'glob_files'))
                .filter((f) => !params.ext || f.endsWith(String(params.ext)))
                .map((f) => path.relative(rootDir, f)),
            buildRetryOptions()
          ),
          'code-op-results'
        ),
      };
    },
    shell: async () => {
      assertUnsafeShellAllowed();
      return {
        ...ctx,
        [params.export_as || 'last_capture']: await retry(async () => {
          const result = runGovernedShellScript('/bin/sh', String(resolve(params.cmd) ?? ''), {
            maxOutputMB: 10,
          });
          if (result.error) throw result.error;
          if (result.status !== 0) {
            throw new Error(result.stderr || `Command failed with exit code ${result.status}`);
          }
          return String(result.stdout || '').trim();
        }, buildRetryOptions()),
      };
    },
    discover_capabilities: async () => {
      const actuatorsRootDir = path.join(rootDir, 'libs/actuators');
      const capabilities: CodeCapabilityEntry[] = [];
      if (safeExistsSync(actuatorsRootDir)) {
        const actuatorDirs = await retry(
          async () =>
            safeReaddir(actuatorsRootDir).filter((f) =>
              safeLstat(path.join(actuatorsRootDir, f)).isDirectory()
            ),
          buildRetryOptions()
        );
        for (const dir of actuatorDirs) {
          capabilities.push({
            name: dir,
            path: path.join('libs/actuators', dir),
            category: 'actuator',
          });
        }
      }
      capabilities.push(...discoverProviderCliCapabilities());
      return { ...ctx, [params.export_as || 'capabilities_list']: capabilities };
    },
    semgrep_scan: async () => {
      return {
        ...ctx,
        [params.export_as || 'semgrep_findings']: retainOversizedResult(
          await retry(async () => {
            const target = resolveCodeRepositoryPath(
              rootDir,
              resolve(params.target_dir),
              'semgrep_scan'
            );
            const config = resolveSemgrepConfig(rootDir, resolve(params.config));
            const args = ['--config', config, target, '--json'];
            const result = runGovernedCommand('semgrep', args, { maxOutputMB: 10 });
            if (result.error) {
              throw result.error;
            }
            const stdout = String(result.stdout || '');
            if (result.status !== 0 && !stdout) {
              throw new Error(
                `[SEMGREP_ERROR] Scan failed: ${result.stderr || `exit code ${result.status}`}`
              );
            }
            try {
              const parsed = parseSafeJsonInput(stdout, 'semgrep response') as Record<
                string,
                unknown
              >;
              // semgrep reports partial-scan problems in `errors`; surface them
              // as limitations instead of letting a degraded scan read as clean.
              const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
              const limitations = errors
                .slice(0, 10)
                .map((entry) =>
                  String(
                    (entry as Record<string, unknown>)?.message ??
                      (entry as Record<string, unknown>)?.type ??
                      entry
                  )
                );
              if (errors.length > limitations.length) {
                limitations.push(`and ${errors.length - limitations.length} more semgrep errors`);
              }
              return {
                ...parsed,
                confidence: 'observed',
                authority: 'shipped-artifact',
                limitations,
                unknowns: [],
              };
            } catch {
              if (result.status === 0) {
                throw new Error('[SEMGREP_ERROR] Scan succeeded but did not return valid JSON.');
              }
              try {
                return parseSafeJsonInput(String(result.stderr || ''), 'semgrep error response');
              } catch {
                throw new Error(
                  `[SEMGREP_ERROR] Scan failed: ${result.stderr || `exit code ${result.status}`}`
                );
              }
            }
          }, buildRetryOptions()),
          'code-op-results'
        ),
      };
    },
    run_tests: async () => {
      const testPath = String(resolve(params.test_path || '')).trim();
      const framework = String(resolve(params.framework || ''))
        .trim()
        .toLowerCase();
      if (!testPath) throw new Error('[run_tests] test_path is required');
      const absoluteTestPath = resolveCodeRepositoryPath(rootDir, testPath, 'run_tests');
      const relativeTestPath = path.relative(rootDir, absoluteTestPath);
      if (
        relativeTestPath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeTestPath) ||
        !safeExistsSync(absoluteTestPath)
      ) {
        throw new Error(`[run_tests] test_path must point to a workspace file: ${testPath}`);
      }
      const command = framework === 'pytest' ? 'pytest' : framework === 'go-test' ? 'go' : 'pnpm';
      const args =
        framework === 'pytest'
          ? [relativeTestPath]
          : framework === 'go-test'
            ? ['test', `./${path.dirname(relativeTestPath) || '.'}`]
            : framework === 'jest'
              ? ['exec', 'jest', '--runInBand', relativeTestPath]
              : framework === 'playwright'
                ? ['exec', 'playwright', 'test', relativeTestPath]
                : ['exec', 'vitest', 'run', relativeTestPath];
      const result = await retry(
        async () => runGovernedCommand(command, args, { maxOutputMB: 20 }),
        buildRetryOptions()
      );
      return {
        ...ctx,
        [params.export_as || 'test_execution']: retainOversizedResult(
          {
            test_path: relativeTestPath.replaceAll(path.sep, '/'),
            framework: framework || 'vitest',
            status: result.status === 0 ? 'passed' : 'failed',
            exit_code: result.status,
            stdout: String(result.stdout || '').trim(),
            stderr: String(result.stderr || '').trim(),
            confidence: 'observed',
            authority: 'controlled-replay',
            limitations: [],
            unknowns: [
              'pass/fail status is derived from the exit code; the test framework did not emit machine-readable results',
            ],
          },
          'code-op-results'
        ),
      };
    },
    discover_skills: async () => {
      return { ...ctx, [params.export_as || 'skills_list']: discoverGovernedSkills() };
    },
  };
  const handler = handlers[op];
  if (!handler) throw new Error(`[UNKNOWN_OP] Unknown op: ${op}`);
  return handler();
}

/** One entry of discover_capabilities / discover_skills. */
interface CodeCapabilityEntry {
  name: string;
  path: string;
  category: string;
  [field: string]: unknown;
}

function discoverProviderCliCapabilities(): CodeCapabilityEntry[] {
  const registry = loadCapabilityRegistry();
  return scanProviderCapabilities(registry, undefined, { includeUnavailable: false }).map(
    (capability) => ({
      name: capability.source.name,
      path: `${capability.source.provider} ${capability.source.name}`.trim(),
      category: capability.source.type,
      provider: capability.source.provider,
      capability_id: capability.capability_id,
      status: capability.discovery_status === 'available' ? capability.status : 'blocked',
      description: capability.notes || capability.capability_id,
      evidence: capability.evidence || capability.provider_probe.evidence,
      discovery_status: capability.discovery_status,
    })
  );
}

function discoverGovernedSkills(): CodeCapabilityEntry[] {
  const skillIndexPath = assertSafeRepositoryPath(
    pathResolver.knowledge('product/orchestration/global_skill_index.json'),
    { allowMissingLeaf: true }
  );
  if (!safeExistsSync(skillIndexPath)) {
    return [];
  }

  try {
    const parsed = readJson<GlobalSkillIndex>(skillIndexPath);
    const entries = Array.isArray(parsed.s) ? parsed.s : [];
    return entries.map((entry) => ({
      name: entry.n,
      path: entry.path,
      category: 'skill',
      description: entry.d,
      status: entry.s,
      version: entry.version || 'unknown',
      capability_count: entry.capability_count ?? 0,
      catalog: 'global_skill_index',
    }));
  } catch (err: unknown) {
    logger.warn(`[CODE_DISCOVERY] Failed to read global_skill_index.json: ${errorMessage(err)}`);
    return [];
  }
}

async function opTransform(
  op: string,
  rawParams: unknown,
  ctx: AdfEngineContext,
  resolve: CodeResolve
): Promise<AdfEngineContext> {
  const params = parseCodeOpParams(op, rawParams);
  const handlers: Record<string, () => Promise<AdfEngineContext>> = {
    regex_replace: async () => {
      return {
        ...ctx,
        [params.export_as || 'last_transform']: String(
          ctx[params.from || 'last_capture'] || ''
        ).replace(
          new RegExp(typeof params.pattern === 'string' ? params.pattern : '', 'g'),
          String(resolve(params.template) ?? '')
        ),
      };
    },
    json_update: async () => {
      const json = parseSafeJsonObjectValue(
        parseSafeJsonInput(
          String(ctx[params.from || 'last_capture'] ?? ''),
          'code json_update input'
        ),
        'code json_update input'
      );
      for (const update of parseJsonUpdates(op, params.updates)) {
        json[update.key] = resolve(update.value);
      }
      return {
        ...ctx,
        [params.export_as || 'last_transform']: JSON.stringify(json, null, 2) + '\n',
      };
    },
    run_js: async () => {
      assertUnsafeJsAllowed();
      const sandbox = {
        Buffer,
        process: { env: { ...process.env } },
        console: RUN_JS_CONSOLE,
        ctx: { ...ctx },
      };
      vm.createContext(sandbox);
      await new vm.Script(String(resolve(params.code) ?? '')).runInContext(sandbox);
      return { ...sandbox.ctx };
    },
    impact_analysis: async () => {
      return {
        ...ctx,
        [params.export_as || 'impact_analysis']: await impactAnalysisOp({
          repo_path: String(
            resolve(params.repo_path) || ctx[params.repo_path_from || 'repo_path'] || ''
          ),
          requirements:
            params.requirements !== undefined
              ? resolve(params.requirements)
              : ctx[params.requirements_from || 'requirements_draft'],
          output_path:
            params.output_path === undefined
              ? undefined
              : String(resolve(params.output_path) ?? ''),
        }),
      };
    },
  };
  const handler = handlers[op];
  if (!handler) throw new Error(`[UNKNOWN_OP] Unknown op: ${op}`);
  return handler();
}

// ---------------------------------------------------------------------------
// E2E-06 Task 6: impact analysis — "既存資産への変更明記" as a first-class
// artifact. Deterministic file inventory + reasoning-backend judgment,
// validated into impact-analysis.schema.json shape. The size (S/M/L) feeds
// the price-book estimate_rules for quoting.
// ---------------------------------------------------------------------------

const IMPACT_CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.swift',
  '.kt',
  '.kts',
  '.java',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.md',
  '.yml',
  '.yaml',
  '.gradle',
]);

export interface ImpactAnalysisResult extends EvidenceMeta {
  kind: 'impact-analysis';
  generated_at: string;
  repo_path: string;
  summary: string;
  files: Array<{ path: string; change: string }>;
  risks: string[];
  size: 'S' | 'M' | 'L';
}

export async function impactAnalysisOp(input: {
  repo_path: string;
  requirements: unknown;
  output_path?: string;
}): Promise<ImpactAnalysisResult> {
  if (!input.repo_path) throw new Error('[impact_analysis] requires repo_path');
  if (!input.requirements) throw new Error('[impact_analysis] requires requirements');
  const rootDir = pathResolver.rootDir();
  const repoPath = resolveCodeRepositoryPath(rootDir, input.repo_path, 'impact_analysis');
  if (!safeExistsSync(repoPath)) throw new Error(`[impact_analysis] repo not found: ${repoPath}`);
  const MAX_INVENTORY_FILES = 400;
  const MAX_REQUIREMENTS_CHARS = 8000;
  const inventoried = getAllFiles(repoPath)
    .filter((file) => IMPACT_CODE_EXTENSIONS.has(path.extname(file)))
    .filter((file) => !/node_modules|\.git\/|dist\//.test(file));
  const files = inventoried
    .slice(0, MAX_INVENTORY_FILES)
    .map((file) => path.relative(repoPath, file));

  const limitations: string[] = [
    'files under node_modules/, .git/, and dist/ are not inventoried',
    'summary, files, risks, and size are reasoning-backend judgment on the inventory — not runtime-observed behavior',
  ];
  if (inventoried.length > files.length) {
    limitations.push(
      `file inventory truncated to ${MAX_INVENTORY_FILES} of ${inventoried.length} matching files`
    );
  }
  const requirementsText =
    typeof input.requirements === 'string'
      ? input.requirements
      : JSON.stringify(input.requirements, null, 1);
  if (typeof input.requirements !== 'string' && requirementsText.length > MAX_REQUIREMENTS_CHARS) {
    limitations.push(`requirements truncated to ${MAX_REQUIREMENTS_CHARS} characters`);
  }
  const unknowns: string[] = [
    'files with extensions outside the known code set are not inventoried',
  ];

  const { getReasoningBackend } = await import('@agent/core/reasoning/reasoning-backend');
  const prompt = [
    'You are performing an impact analysis for a change request against an existing codebase.',
    'Return JSON only, exactly this shape:',
    '{ "summary": string, "files": [{ "path": string, "change": string }], "risks": string[], "size": "S" | "M" | "L" }',
    '- files: which existing files must change and how (paths MUST come from the inventory below)',
    '- size: S = hours, M = days, L = a week or more',
    '',
    '--- REPOSITORY FILE INVENTORY ---',
    files.join('\n'),
    '',
    '--- CHANGE REQUEST / REQUIREMENTS ---',
    typeof input.requirements === 'string'
      ? input.requirements
      : JSON.stringify(input.requirements, null, 1).slice(0, 8000),
  ].join('\n');

  const raw = await getReasoningBackend().prompt(prompt);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('[impact_analysis] backend did not return JSON');
  }
  const parsed = parseSafeJsonObjectValue(
    parseSafeJsonInput(raw.slice(start, end + 1), 'impact analysis response'),
    'impact analysis response'
  ) as Partial<ImpactAnalysisResult>;
  const size =
    parsed.size === 'S' || parsed.size === 'M' || parsed.size === 'L' ? parsed.size : 'M';
  const result: ImpactAnalysisResult = {
    kind: 'impact-analysis',
    generated_at: nowIso(),
    repo_path: input.repo_path,
    summary: String(parsed.summary || '').trim(),
    files: Array.isArray(parsed.files)
      ? parsed.files
          .filter(
            (entry): entry is { path: string; change: string } =>
              isRecord(entry) && Boolean(entry.path)
          )
          .map((entry) => ({ path: String(entry.path), change: String(entry.change || '') }))
      : [],
    risks: Array.isArray(parsed.risks) ? parsed.risks.map(String) : [],
    size,
    confidence: 'inferred',
    authority: 'analyst-inference',
    limitations,
    unknowns,
  };
  if (input.output_path) {
    const outPath = resolveCodeRepositoryPath(rootDir, input.output_path, 'impact_analysis');
    if (!safeExistsSync(path.dirname(outPath)))
      safeMkdir(path.dirname(outPath), { recursive: true });
    safeWriteFile(outPath, JSON.stringify(result, null, 2));
  }
  return result;
}

async function opApply(
  op: string,
  rawParams: unknown,
  ctx: AdfEngineContext,
  resolve: CodeResolve
): Promise<void> {
  const params = parseCodeOpParams(op, rawParams);
  const rootDir = pathResolver.rootDir();
  const handlers: Record<string, () => Promise<void>> = {
    write_file: async () => handlers['write_artifact']!(),
    write_artifact: async () => {
      const spec = resolveWriteArtifactSpec(params, ctx, resolve);
      const out = resolveCodeRepositoryPath(rootDir, spec.path, 'write_file');
      const content =
        typeof spec.content === 'string'
          ? spec.content
          : spec.content === undefined
            ? ''
            : JSON.stringify(spec.content, null, 2);
      if (!safeExistsSync(path.dirname(out))) safeMkdir(path.dirname(out), { recursive: true });
      await retry(async () => {
        safeWriteFile(out, content);
        return undefined;
      }, buildRetryOptions());
    },
    log: async () => {
      logger.info(`[CODE_LOG] ${resolve(params.message || 'Action completed')}`);
    },
  };
  const handler = handlers[op];
  if (handler) await handler();
}

async function performReconcile(input: CodeAction) {
  const strategyPath = resolveCodeRepositoryPath(
    pathResolver.rootDir(),
    input.strategy_path || 'knowledge/product/governance/code-strategy.json',
    'reconcile'
  );
  if (!isExistingRegularFile(strategyPath)) throw new Error(`Strategy not found: ${strategyPath}`);
  const config = await retry(
    async () =>
      parsePersistedPipelineStrategy(readCodeJson(strategyPath, 'code strategy'), 'code strategy'),
    buildRetryOptions()
  );
  for (const strategy of config.strategies) {
    await executePipeline(strategy.pipeline, strategy.params || {}, input.options);
  }
  return { status: 'reconciled' };
}
