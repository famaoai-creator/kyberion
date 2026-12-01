/* eslint-disable no-restricted-imports -- IP-08 で managed-process 経由へ移行予定 (docs/developer/improvement-plans-2026-07/IP-08_ERROR_HANDLING_DISCIPLINE.ja.md) */
import { spawn } from 'node:child_process';
import { parseCodexCliUsage, recordCliUsage } from './cli-usage-metering.js';
import path from 'node:path';
import { z, type ZodType } from 'zod';
import { logger } from '../core.js';
import { recordSandboxSubstrate } from '../governance/sandbox-enforcement.js';
import { parseSafeJsonInput } from '../foundation/safe-json.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { resolveManagedProviderCliBinary } from './provider-managed-env.js';
import { readTextFile } from '../foundation/text.js';
import * as pathResolver from '../path-resolver.js';
import { safeExecResult, safeLstat, safeRmSync, safeWriteFile } from '../secure-io.js';
import { locateCommandInvocation, platformFacts } from '../platform-facts.js';
import {
  buildDelegationSpawnEnvWithRelay,
  newDelegationSessionId,
  spawnWithDelegationEnv,
} from './provider-spawn-env.js';
import {
  resolveEffectiveProviderPermissionProfile,
  resolveProviderPermissionArgs,
  type ProviderPermissionProfileName,
} from './provider-permission-profiles.js';
import { resolveRuntimeModelId } from '../tool/runtime-model-defaults.js';
import {
  redactProviderOutputError,
  redactProviderStructuredResult,
} from './provider-output-redaction.js';
import { resolveCodexHome, resolveCodexProfileName } from './codex-profile.js';
import {
  delegationChildHandleFromChildProcess,
  withWallClockBudget,
  DelegationWallClockExceededError,
} from '../mission/delegation-concurrency.js';
import { withDelegationHostLeafIo } from '../workforce/delegated-task-observability.js';

export interface CodexCliQueryOptions {
  bin?: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  timeoutMs?: number;
  extraArgs?: string[];
  cwd?: string;
  signal?: AbortSignal;
  codexProfile?: string;
}

export interface RunCodexCliQueryParams<T> {
  systemPrompt: string;
  userPrompt: string;
  schema: ZodType<T>;
  mode?: 'read-only' | 'workspace-write';
  /**
   * XP-02 follow-up: KD-05 capability profile. When set, its provider
   * permission mapping (see {@link resolveProviderPermissionArgs}) supplies
   * the `--sandbox` argv fragment instead of `mode`. Omit (the historical
   * default) to keep `mode`-driven argv byte-identical to callers that
   * predate this option.
   */
  profile?: ProviderPermissionProfileName;
  options?: CodexCliQueryOptions;
}

function envText(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return getRegisteredEnvText(name, { env });
}

/**
 * Re-label a codex failure without losing its structure: the original error
 * stays as `cause`, and the spawn facts (`code`, `errno`, `syscall`, `path`)
 * plus an explicit R5 `executionStarted` marker are copied over, so a spawn
 * that never produced a process (`code: 'ENOENT'`) is still recognised as
 * pre-start by `delegationExecutionStartedFromError` after the rewrap.
 */
export function rewrapCodexError(message: string, error: unknown): Error {
  const wrapped = new Error(message, { cause: error });
  if (!error || typeof error !== 'object') return wrapped;
  const source = error as Record<string, unknown>;
  const target = wrapped as unknown as Record<string, unknown>;
  // System-call facts travel together: a bare `code: 'ENOENT'` without its
  // `syscall` (e.g. a missing output file after codex ran) must never be
  // re-read as a spawn that never happened.
  if (typeof source.syscall === 'string') {
    for (const key of ['code', 'errno', 'syscall', 'path'] as const) {
      if (source[key] !== undefined) target[key] = source[key];
    }
  }
  if (typeof source.executionStarted === 'boolean') {
    target.executionStarted = source.executionStarted;
  }
  return wrapped;
}

export async function runCodexCliQuery<T>({
  systemPrompt,
  userPrompt,
  schema,
  mode = 'read-only',
  profile,
  options = {},
}: RunCodexCliQueryParams<T>): Promise<T> {
  const query = new CodexCliQuery(options);
  return query.runStructured({ systemPrompt, userPrompt, schema, mode, profile });
}

class CodexCliQuery {
  private readonly options: CodexCliQueryOptions;
  private readonly bin: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly extraArgs: string[];
  private readonly cwd: string;

  constructor(options: CodexCliQueryOptions = {}) {
    this.options = options;
    this.bin = options.bin ?? resolveCodexBinary();
    this.model = options.model ?? resolveRuntimeModelId('codex-default');
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
    this.extraArgs = options.extraArgs ?? [];
    this.cwd = options.cwd ?? pathResolver.rootDir();
  }

  async runStructured<T>(params: {
    systemPrompt: string;
    userPrompt: string;
    schema: ZodType<T>;
    mode: 'read-only' | 'workspace-write';
    profile?: ProviderPermissionProfileName;
  }): Promise<T> {
    // Resolved before any file I/O or spawn so a typed refusal (e.g.
    // planner, which codex has no safe no-exec mode for) never touches the
    // filesystem or attempts to spawn the CLI.
    if (this.options.signal?.aborted) throw new Error('[codex-cli] query aborted before spawn');
    const effectiveProfile = resolveEffectiveProviderPermissionProfile('codex', params.profile);
    const sandboxArgs = effectiveProfile
      ? this.resolvePermissionArgs(effectiveProfile)
      : ['--sandbox', params.mode];

    const schemaJson = normalizeCodexSchema(
      z.toJSONSchema(params.schema) as Record<string, unknown>
    );
    const schemaPath = this.tempFilePath('codex-schema', 'json');
    const outputPath = this.tempFilePath('codex-output', 'json');
    let preserveFailedOutput = false;
    // Adapter scaffolding, not a model effect: an advisory (read-only)
    // delegation still needs its --output-schema leaf on disk — write it
    // through the exact-leaf host-IO narrowing instead of the ambient policy.
    withDelegationHostLeafIo(schemaPath, () =>
      safeWriteFile(schemaPath, JSON.stringify(schemaJson, null, 2), { mkdir: true })
    );

    try {
      const prompt = [
        params.systemPrompt.trim(),
        '',
        params.userPrompt.trim(),
        '',
        'Return exactly one JSON object that matches the provided output schema.',
        'Do not wrap the JSON in markdown fences.',
      ].join('\n');
      const args = [
        'exec',
        ...sandboxArgs,
        '--model',
        this.model,
        '--json',
        ...(this.options.effort ? ['-c', `model_reasoning_effort=${this.options.effort}`] : []),
        '--output-schema',
        schemaPath,
        '--output-last-message',
        outputPath,
        '--color',
        'never',
        '-C',
        this.cwd,
        // With a projection in force, extras must not re-widen it.
        ...(effectiveProfile ? stripCodexPermissionArgs(this.extraArgs) : this.extraArgs),
        '-',
      ];

      const started = Date.now();
      const capture = { stdout: '', requestNotSent: true };
      let completionChars = 0;
      let status: 'success' | 'error' = 'error';
      try {
        recordSandboxSubstrate({
          kind: 'provider-sandbox',
          enforcement: 'cooperative',
          mechanism: 'codex-cli-sandbox-request',
        });
        await this.spawnCli(
          args,
          prompt,
          effectiveProfile ?? (params.mode === 'workspace-write' ? 'implementer' : undefined),
          capture
        );
        assertRegularCodexOutputPath(outputPath);
        const raw = readTextFile(outputPath);
        completionChars = raw.length;
        const clean = extractJsonPayload(raw);
        let parsedJson: unknown;
        try {
          parsedJson = parseSafeJsonInput(clean, 'Codex CLI structured response');
        } catch (err) {
          // Keep the offending last-message file for post-mortem diagnosis;
          // the finally cleanup skips it and tmp GC reclaims it later.
          preserveFailedOutput = true;
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`${detail} (raw output preserved: ${outputPath})`);
        }
        let parsed = params.schema.safeParse(parsedJson);
        if (!parsed.success) {
          // `normalizeCodexSchema` makes optional properties nullable for the
          // strict output schema, so the model legitimately answers `null` for a
          // declined optional field while zod `.optional()` only accepts absent.
          // Strip null-valued properties (the inverse transform) and retry once
          // before declaring a schema failure. See: distill `experience: null`.
          const reparsed = params.schema.safeParse(stripNullObjectProperties(parsedJson));
          if (reparsed.success) parsed = reparsed;
        }
        if (!parsed.success) {
          throw new Error(`[codex-cli] schema validation failed: ${parsed.error.message}`);
        }
        status = 'success';
        // Output exit: the parsed answer is redacted value-wise.
        return redactProviderStructuredResult(parsed.data);
      } finally {
        recordCliUsage('codex-cli', this.model, started, status, {
          report: parseCodexCliUsage(capture.stdout),
          promptChars: prompt.length,
          completionChars,
          requestNotSent: capture.requestNotSent,
        });
      }
    } catch (err: any) {
      throw redactProviderOutputError(
        rewrapCodexError(
          `[codex-cli] structured query failed: ${err?.message ?? String(err)}`,
          redactProviderOutputError(err)
        )
      );
    } finally {
      // Scaffold cleanup must not surface under advisory read-only policy
      // either: narrow to the tmp leaf, and never let a denied cleanup mask
      // the turn's real outcome.
      try {
        withDelegationHostLeafIo(outputPath, () => {
          safeRmSync(schemaPath, { force: true });
          if (!preserveFailedOutput) safeRmSync(outputPath, { force: true });
        });
      } catch (err) {
        logger.debug(
          `[codex-cli] scaffold cleanup failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  /**
   * XP-06: real async `spawn` (not `spawnSync`), so the wall-clock budget is
   * enforced against a real, killable handle via {@link withWallClockBudget}
   * — expiry actually SIGTERM's then SIGKILL's this CLI process.
   */
  private async spawnCli(
    args: string[],
    stdin: string,
    profile?: ProviderPermissionProfileName,
    capture: { stdout: string; requestNotSent: boolean } = { stdout: '', requestNotSent: true }
  ): Promise<void> {
    // XP-02: minimal allowlisted env, scoped to codex's own required vars;
    // WS-02: private git index for write-capable runs.
    const pendingSpawnEnv = buildDelegationSpawnEnvWithRelay({
      provider: 'codex',
      cwd: this.cwd,
      sessionId: newDelegationSessionId('codex'),
      baseEnv: {
        ...process.env,
        CODEX_HOME: resolveCodexHome(this.options.codexProfile, process.env),
      },
      ...(profile ? { profile } : {}),
    });
    // Await only when a credential relay had to start (no extra tick otherwise).
    const spawnEnv = pendingSpawnEnv instanceof Promise ? await pendingSpawnEnv : pendingSpawnEnv;
    const child = spawnWithDelegationEnv(spawnEnv, () =>
      spawn(this.bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnEnv.env,
        cwd: this.cwd,
      })
    );
    capture.requestNotSent = false;

    return withWallClockBudget(
      {
        provider: 'codex',
        budgetMs: this.timeoutMs,
        child: delegationChildHandleFromChildProcess(child),
        signal: this.options.signal,
      },
      () =>
        new Promise<void>((resolve, reject) => {
          let stderr = '';
          let stdout = '';
          let spawned = false;
          child.once('spawn', () => {
            spawned = true;
          });
          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            capture.stdout = stdout;
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
          });
          child.on('close', (code) => {
            if (code !== 0) {
              reject(
                new Error(
                  `[codex-cli] CLI exited with code ${code}. stderr: ${stderr.slice(0, 1000)} stdout: ${stdout.slice(0, 500)}`
                )
              );
              return;
            }
            resolve();
          });
          child.on('error', (err) => {
            if (!spawned && !stdout) capture.requestNotSent = true;
            reject(rewrapCodexError(`[codex-cli] spawn failed: ${err.message}`, err));
          });
          child.stdin.write(stdin);
          child.stdin.end();
        })
    ).catch((err) => {
      if (err instanceof DelegationWallClockExceededError) {
        spawnEnv.dispose();
        throw new Error(`[codex-cli] timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    });
  }

  /**
   * XP-02 follow-up: resolve a KD-05 capability profile to codex CLI argv
   * fragments (the `--sandbox <mode>` pair). A typed refusal (e.g. planner
   * — codex has no verified no-exec mode) throws before any spawn.
   */
  private resolvePermissionArgs(profile: ProviderPermissionProfileName): string[] {
    const resolution = resolveProviderPermissionArgs(profile, 'codex');
    if (resolution.kind === 'refused') {
      throw new Error(`[codex-cli] permission profile "${profile}" refused: ${resolution.reason}`);
    }
    return [...resolution.args];
  }

  private tempFilePath(prefix: string, extension: string): string {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return path.join(pathResolver.sharedTmp(), `kyberion-${prefix}-${id}.${extension}`);
  }
}

/**
 * Drop caller extras that would override a permission projection: sandbox
 * selection (`--sandbox`/`-s`, `--full-auto`), sandbox bypass
 * (`--dangerously-*`), extra writable roots (`--add-dir`) and `-c`/`--config`
 * overrides of `sandbox*` / `approval_policy` keys.
 */
export function stripCodexPermissionArgs(extraArgs: readonly string[]): string[] {
  const withValue = new Set(['--sandbox', '-s', '--add-dir']);
  const isPermissionConfig = (value: string | undefined) =>
    /^(sandbox|approval_policy)/u.test(value ?? '');
  const filtered: string[] = [];
  for (let index = 0; index < extraArgs.length; index += 1) {
    const arg = extraArgs[index]!;
    if (withValue.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith('--sandbox=') || arg.startsWith('--add-dir=')) continue;
    if (arg === '--full-auto' || arg.startsWith('--dangerously-')) continue;
    if (arg === '-c' || arg === '--config') {
      if (isPermissionConfig(extraArgs[index + 1])) {
        index += 1;
        continue;
      }
    }
    if (arg.startsWith('--config=') && isPermissionConfig(arg.slice('--config='.length))) continue;
    filtered.push(arg);
  }
  return filtered;
}

/** Map the provider-neutral live voice tier to Codex's fast model family. */
export function resolveCodexModelForTier(
  tier: 'fast' | 'standard' | 'deep' | undefined,
  defaultModel: string
): string {
  if (tier === 'fast') return resolveRuntimeModelId('codex-fast');
  return defaultModel;
}

function assertRegularCodexOutputPath(outputPath: string): void {
  if (!safeLstat(outputPath).isFile()) {
    throw new Error(`[codex-cli] structured output must be a regular file: ${outputPath}`);
  }
}

function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  // A fence inside an already-valid JSON payload is string content, not a
  // wrapper — only fall back to fence extraction when the raw text itself
  // does not parse (e.g. prose around a ```json block).
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    /* not raw JSON — try fence extraction */
  }
  const fenced = trimmed.match(/```json\s*([\s\S]*?)```/u) || trimmed.match(/```\s*([\s\S]*?)```/u);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  return trimmed;
}

/**
 * Inverse of the optional→nullable normalization in {@link normalizeCodexSchema}:
 * returns a copy of `value` with every `null`-valued object property removed
 * (arrays keep their elements; `null` elements inside arrays are left alone).
 * Use only as a validation retry — a required nullable property still parses
 * on the first pass untouched.
 */
export function stripNullObjectProperties(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNullObjectProperties);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null) continue;
    out[key] = stripNullObjectProperties(entry);
  }
  return out;
}

/**
 * Codex `--output-schema` (OpenAI strict structured output) requires every
 * property to be listed in `required`; optional zod fields become nullable.
 */
export function normalizeCodexSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(schema);
  normalizeSchemaNode(clone);
  return clone;
}

function normalizeSchemaNode(node: unknown): void {
  if (!node || typeof node !== 'object') return;

  if (Array.isArray(node)) {
    for (const item of node) normalizeSchemaNode(item);
    return;
  }

  const record = node as Record<string, unknown>;

  if (
    record.properties &&
    typeof record.properties === 'object' &&
    !Array.isArray(record.properties)
  ) {
    const properties = record.properties as Record<string, unknown>;
    const originalRequired = Array.isArray(record.required)
      ? new Set(
          (record.required as unknown[]).filter(
            (value): value is string => typeof value === 'string'
          )
        )
      : new Set<string>();
    for (const [key, value] of Object.entries(properties)) {
      normalizeSchemaNode(value);
      properties[key] = originalRequired.has(key) ? value : ensureNullable(value);
    }
    record.required = Object.keys(properties);
  }

  if (record.items) normalizeSchemaNode(record.items);
  if (Array.isArray(record.anyOf)) record.anyOf.forEach(normalizeSchemaNode);
  if (Array.isArray(record.oneOf)) record.oneOf.forEach(normalizeSchemaNode);
  if (Array.isArray(record.allOf)) record.allOf.forEach(normalizeSchemaNode);
}

function ensureNullable(node: unknown): unknown {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const record = node as Record<string, unknown>;

  if (record.anyOf && Array.isArray(record.anyOf)) {
    if (!record.anyOf.some((entry) => isNullSchema(entry))) {
      record.anyOf = [...record.anyOf, { type: 'null' }];
    }
    return record;
  }

  if (record.oneOf && Array.isArray(record.oneOf)) {
    if (!record.oneOf.some((entry) => isNullSchema(entry))) {
      record.oneOf = [...record.oneOf, { type: 'null' }];
    }
    return record;
  }

  const typeValue = record.type;
  if (typeof typeValue === 'string') {
    if (typeValue !== 'null') {
      record.type = [typeValue, 'null'];
    }
    return record;
  }

  if (Array.isArray(typeValue)) {
    if (!typeValue.includes('null')) {
      record.type = [...typeValue, 'null'];
    }
  }

  return record;
}

function isNullSchema(node: unknown): boolean {
  return Boolean(
    node &&
    typeof node === 'object' &&
    !Array.isArray(node) &&
    (node as Record<string, unknown>).type === 'null'
  );
}

export function buildCodexCliQueryOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): CodexCliQueryOptions {
  const bin =
    envText(env, 'KYBERION_CODEX_CLI_BIN')?.trim() ||
    resolveManagedProviderCliBinary('codex') ||
    undefined;
  const model = envText(env, 'KYBERION_CODEX_CLI_MODEL')?.trim();
  const timeoutRaw = envText(env, 'KYBERION_CODEX_CLI_TIMEOUT_MS')?.trim();
  const timeoutMs = timeoutRaw ? parseInt(timeoutRaw, 10) : undefined;
  const extraRaw = envText(env, 'KYBERION_CODEX_CLI_EXTRA_ARGS')?.trim();
  const extraArgs = extraRaw ? extraRaw.split(/\s+/u).filter(Boolean) : undefined;
  const codexProfile = resolveCodexProfileName(env);
  const cwd = envText(env, 'KYBERION_CODEX_CLI_CWD')?.trim();

  logger.debug(
    `[codex-cli] query helper ready (bin=${bin ?? '<deferred>'}, model=${model ?? resolveRuntimeModelId('codex-default', env)})`
  );

  return {
    // Keep binary discovery lazy. Building a reasoning backend is safe during
    // CI/bootstrap even when Codex is not installed; the actual query
    // constructor resolves the binary immediately before spawning it.
    ...(bin ? { bin } : {}),
    ...(model ? { model } : {}),
    ...(timeoutMs && !isNaN(timeoutMs) ? { timeoutMs } : {}),
    ...(extraArgs ? { extraArgs } : {}),
    ...(codexProfile ? { codexProfile } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

// SYNC, NOT WALL-CLOCK-BUDGETED (XP-06): binary discovery, not a delegation's
// unit of work — `safeExecResult` below runs a synchronous `which -a codex`
// (its own short, hardcoded 5s timeout) and never goes through `spawnCli`/
// `withWallClockBudget`. Nothing to register or kill mid-flight from the
// same thread; this function has already returned by the time any caller
// could try.
export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = envText(env, 'KYBERION_CODEX_CLI_BIN')?.trim();
  if (explicit) return explicit;

  const repoRoot = pathResolver.rootDir();
  // `which` is not a stock Windows command.  Using it on Git Bash can also
  // return POSIX-style `/c/...` paths which Node resolves incorrectly as
  // `C:\\c\\...`; ask the native resolver on Windows instead.
  const [resolver, ...resolverArgs] = locateCommandInvocation('codex', platformFacts, {
    all: true,
  });
  const whichResult = safeExecResult(resolver, resolverArgs, {
    env,
    cwd: repoRoot,
    timeoutMs: 5000,
  });
  const candidates = whichResult.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    // Use a separator-independent abstract path for resolver output. This
    // keeps Windows-style `C:\\...` candidates testable on POSIX and avoids
    // host-specific path resolution in the policy itself.
    const normalized = candidate.replaceAll('\\', '/');
    if (isProjectLocalCodexShim(normalized)) continue;
    return candidate;
  }

  throw new Error(
    '[codex-cli] no acceptable Codex binary found on PATH; all discovered candidates were project-local shims. Set KYBERION_CODEX_CLI_BIN to an explicit executable.'
  );
}

function isProjectLocalCodexShim(candidate: string): boolean {
  const normalized = candidate.replaceAll('\\', '/').toLocaleLowerCase('en-US');
  return (
    normalized.includes('/node_modules/.bin/codex') ||
    normalized.includes('/.codex/tmp/arg0/codex') ||
    normalized.includes('/.pnpm/@openai+codex') ||
    normalized.includes('/node_modules/@openai/codex/')
  );
}
