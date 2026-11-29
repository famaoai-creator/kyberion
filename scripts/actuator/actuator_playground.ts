import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeExec,
  safeLstat,
  safeMkdir,
  safeReadFile,
  safeReaddir,
  safeWriteFile,
} from '@agent/core/secure-io';
import {
  loadActuatorManifest,
  type ActuatorManifestFile,
} from '@agent/core/actuator-manifest-index';
import {
  ACTUATOR_PIPELINE_STEP_TYPES,
  actuatorManifestAcceptsPipeline,
  buildSingleOpPipelinePayload,
  planActuatorDryRun,
  resolveCliActionKind,
  type ActuatorPipelineStepType,
} from '@agent/core/actuator/actuator-sdk';
import {
  config,
  createAjv,
  nowIso,
  readJson,
  readJsonIfPresent,
  slugify,
  writeJson,
} from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { compileSchemaFromPath } from '@agent/core/schema-loader';
import { determineActuatorStepType } from '@agent/core/actuator/actuator-op-registry';
import {
  ROLE_FROM_TYPE,
  validatePipelineAdf,
  type PipelineAdf,
} from '@agent/core/pipeline/pipeline-contract';
import {
  loadActuatorOpDiscoveryAtPath,
  type ActuatorOpDiscoveryOperation,
} from '@agent/core/actuator/actuator-op-discovery';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import { suggestClosestStrings } from '@agent/core/pipeline/op-suggestions';
import { resolveScopeContext } from '@agent/core/scope-context';
import {
  STORAGE_DATA_TIERS,
  classifyStorageFloorPath,
  resolveStorageFloor,
  type StorageDataTier,
} from '@agent/core/storage-layout';
import * as readline from 'node:readline';
import chalk from 'chalk';
import * as path from 'node:path';
import {
  defineScript,
  isDirectScript,
  ScriptExitError,
  stripSharedScriptFlags,
} from '../lib/harness.js';
import { editDistance } from '../lib/cli/cli-help.js';
import {
  parseSafeJsonInput,
  parseSafeJsonObjectInput,
  readSafeJsonFile,
} from '../lib/json-input.js';

type Print = (value: unknown) => void;

const PLAYGROUND_USAGE = `Usage: pnpm playground -- [options]

Discovery (read-only — never builds, writes scratch files, or invokes a handler):
  --list [--actuator <id>] [--op <op>] [--search <text>] [--json]
  --actuator <id> --op <op> --describe [--json]

Try a single op:
  --actuator <id> --op <op> [--params '<json>' | --params @file.json]
  --check    validate schema + contract only; never invokes a handler
  --dry-run  capture ops run the handler; apply/transform/control validate only
  (neither)  live execution

Record a session of live runs and emit a PipelineAdf draft:
  --record <name>            append this run's step to session <name> (successful
                             live runs, plus approval-gated stops as 'gated')
  --record <name> --reset    clear session <name> before this run
  --record <name> --drop-last
                             remove the last recorded step (with --actuator/--op,
                             drop it and record this run in its place)
  --sessions                 list recorded sessions
  --show <name>              print a session's recorded steps
  --emit-adf <name>          write <scoped-scratch>/<name>.adf.json
      [--name <slug>]        pipeline_id/name override (default: session name)
      [--out <path>]         output path override (repo-relative)
      [--request-trust]      open a project-trust approval request for the draft
      [--allow-unattended]   (with --request-trust) also approve unattended runs;
                             without it the request binds to terminal runs only
  Scratch root follows the active scope partition:
    active/shared/tmp/<tier>/<tenant|shared>/actuator-playground/
  Next steps (printed by --emit-adf): project-trust approve → pnpm pipeline run
  → public drafts: pipeline:promote --source-is-public
  → tenant drafts: pipeline:promote --tenant <slug>
  A charter that delegates 'pipeline_trust_grant' skips the approval round-trip:
  pnpm pipeline --input <adf>.json --delegated-trust [person|tenant:<slug>]

Choosing the surface:
  - Agent-driven interactive browsing: pnpm kyberion browser control
    (operator's real browser; page ops need the per-origin grant once).
  - A run stopped at the approval gate still records under --record, marked
    'gated': params are as-authored, never executed. --emit-adf flags them as
    _gated_ops so the draft can go through project-trust approval.
  - Read-only page fetches (GET) run approval-free via
    network-actuator fetch; only writes and credentialed surfaces ask.
  - terminal-actuator PTY sessions are per-invocation: spawn reports
    persistent:false and a separate call cannot poll it — drive spawn/poll/
    write as steps inside one envelope, or use 'pnpm terminal' (daemon).

Other flags: --json (machine output) --quiet (no narration; the result still
             prints as one line) --help
No flags:    interactive wizard

Examples:
  pnpm playground -- --list --search browser --json
  pnpm playground -- --actuator file-actuator --op read --describe --json
  pnpm playground -- --actuator file-actuator --op read --params '{"path":"package.json"}' --check
  pnpm playground -- --record login-flow --actuator browser-actuator --op goto --params '{"url":"https://example.com"}'
  pnpm playground -- --emit-adf login-flow --request-trust`;

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function question(query: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(query, (answer) => {
      resolve(answer.trim());
    });
  });
}

interface ParsedCliArgs {
  flags: Record<string, string>;
  positionals: string[];
  /** Keys set twice with different values — a silently-overridden intent. */
  duplicates: { key: string; values: [string, string] }[];
  /** Keys bound to '' — an empty value carries no intent for any flag here. */
  emptyValues: string[];
}

/**
 * GNU-shaped parsing: `--key value` and `--key=value` both bind; a bare `--`
 * ends flag parsing; everything else is a positional we refuse to drop
 * silently. `-h` is the only short flag (handled by the help branch).
 */
function parseCliArgs(args: string[]): ParsedCliArgs {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  const duplicates: { key: string; values: [string, string] }[] = [];
  const emptyValues: string[] = [];
  const bind = (key: string, value: string) => {
    if (flags[key] !== undefined && flags[key] !== value)
      duplicates.push({ key, values: [flags[key]!, value] });
    flags[key] = value;
    if (value === '') emptyValues.push(key);
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      positionals.push(...args.slice(i + 1).filter((t) => t !== '-h'));
      break;
    }
    if (token === '-h') continue;
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const body = token.substring(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      bind(body.substring(0, eq), body.substring(eq + 1));
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      bind(body, next);
      i++;
    } else {
      bind(body, 'true');
    }
  }
  return { flags, positionals, duplicates, emptyValues };
}

function tryCoerceValue(val: string): any {
  if (val.toLowerCase() === 'true') return true;
  if (val.toLowerCase() === 'false') return false;
  if (!isNaN(Number(val)) && val !== '') return Number(val);
  if (val.startsWith('{') || val.startsWith('[')) {
    try {
      return parseSafeJsonInput(val, 'actuator parameter');
    } catch (_) {
      // Fallback to string if parsing fails
    }
  }
  return val;
}

export function parsePlaygroundParams(raw: string, label = '--params'): Record<string, unknown> {
  return parseSafeJsonObjectInput(raw, label) || {};
}

/**
 * `--params @path/to/file.json` loads the parameter object from a repository
 * file — useful for payloads too large to paste inline. Anything else is
 * parsed as inline JSON.
 */
export function resolvePlaygroundParamsInput(raw: string): Record<string, unknown> {
  if (!raw.startsWith('@')) return parsePlaygroundParams(raw);
  const filePath = assertSafeRepositoryPath(pathResolver.rootResolve(raw.slice(1)));
  return readSafeJsonFile<Record<string, unknown>>(filePath, '--params file');
}

export function buildPlaygroundPayload(
  operation: string,
  params: Record<string, unknown>,
  flat = false
): Record<string, unknown> {
  if (flat) {
    // Flat contracts (build ops, `pipeline` envelopes) declare op fields at the
    // top level; keep the `params` bag nested otherwise.
    return { action: operation, op: operation, ...params };
  }
  return {
    action: operation,
    op: operation,
    params,
  };
}

/**
 * True when the contract schema declares op fields flat at the top level
 * (e.g. build-pipeline `{op, project_dir, ...}` or `pipeline` envelopes
 * `{action, steps, ...}`) instead of a nested `params` object. oneOf/anyOf
 * per-action schemas keep the nested convention.
 */
export function contractSchemaUsesFlatParams(contractSchemaPath?: string): boolean {
  if (!contractSchemaPath) return false;
  try {
    const raw = safeReadFile(pathResolver.rootResolve(contractSchemaPath));
    const schema = JSON.parse(String(raw));
    if (schema?.oneOf || schema?.anyOf) return false;
    const props = schema?.properties;
    if (!props || typeof props !== 'object') return false;
    if ('params' in props) return false;
    return 'steps' in props || 'op' in props;
  } catch {
    return false;
  }
}

/**
 * Contract schemas disagree on the discriminator key: newer authored schemas
 * require `{op, params}` while legacy handlers read `action`, and some schemas
 * (e.g. working-memory) declare op fields flat at the top level. Try the wire
 * payload first, then normalized variants, so the compatibility shim keys do
 * not fail strict `additionalProperties` schemas.
 */
export function buildContractValidationCandidates(
  payload: Record<string, unknown>
): Array<Record<string, unknown>> {
  const params =
    payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
      ? (payload.params as Record<string, unknown>)
      : {};
  const candidates: Array<Record<string, unknown>> = [payload];
  const push = (candidate: Record<string, unknown>) => {
    const key = JSON.stringify(candidate);
    if (!candidates.some((existing) => JSON.stringify(existing) === key)) {
      candidates.push(candidate);
    }
  };
  for (const [field, value] of [
    ['op', payload.op],
    ['action', payload.action],
  ] as const) {
    if (typeof value !== 'string' || value === '') continue;
    push({ [field]: value, params });
    push({ [field]: value, ...params });
    push({ [field]: value });
  }
  return candidates;
}

/**
 * Merge manifest capabilities with fine-grained describeOps from the
 * generated discovery index. Pipeline-style actuators (file/browser/media)
 * expose only `pipeline` in manifest.json while describeOps lists the real
 * single-op surface (e.g. file:read). Without this merge the playground
 * rejects valid ops with "Machine mode requires --op".
 */
export function loadDiscoveryOpsForActuator(actuatorId: string, dirId = ''): string[] {
  return loadDiscoveryOpDetailsForActuator(actuatorId, dirId).map((entry) => entry.op);
}

export function loadDiscoveryOpDetailsForActuator(
  actuatorId: string,
  dirId = ''
): ActuatorOpDiscoveryOperation[] {
  const catalog = loadActuatorOpDiscoveryAtPath();
  const match = catalog.actuators.find(
    (entry) =>
      entry?.n === actuatorId ||
      (dirId !== '' && (entry?.n === dirId || entry?.path?.endsWith(`/${dirId}`)))
  );
  return match?.ops || [];
}

export function lookupDiscoveryOpKind(actuatorId: string, op: string, dirId = ''): string | null {
  const details = loadDiscoveryOpDetailsForActuator(actuatorId, dirId);
  return details.find((entry) => entry.op === op)?.kind ?? null;
}

/**
 * Actuators whose CLI boundary accepts `{action:"pipeline", steps:[...]}`
 * (pure pipeline-driven like file/network/media, or mixed like browser/code).
 * A bare `{action:"read"}` fails there with "pure pipeline-driven" — wrap a
 * single describeOps selection into a one-step pipeline so playground try-out
 * matches the real ADF step shape. Actuators without a `pipeline` entry
 * (agent/secret/…) dispatch single actions directly and must NOT be wrapped.
 */
export function actuatorAcceptsPipeline(manifest: ActuatorManifestFile): boolean {
  return actuatorManifestAcceptsPipeline(manifest);
}
export function buildPipelineWrappedPayload(
  op: string,
  params: Record<string, unknown>,
  kind: string
): Record<string, unknown> {
  return buildSingleOpPipelinePayload(op, params, kind);
}

export function resolvePlaygroundCapabilities(
  manifest: ActuatorManifestFile,
  dirId = ''
): ActuatorManifestFile['capabilities'] {
  const base = Array.isArray(manifest.capabilities) ? [...manifest.capabilities] : [];
  const seen = new Set(base.map((capability) => capability.op));
  for (const op of loadDiscoveryOpsForActuator(manifest.actuator_id, dirId)) {
    if (seen.has(op)) continue;
    seen.add(op);
    base.push({ op, platforms: [] });
  }
  return base;
}

/**
 * Live secret:set with a value must go through `kyberion secret introduce` /
 * Concierge — playground may only dry-run / check that path.
 */
export function assertPlaygroundSecretMutationAllowed(args: {
  actuatorId: string;
  operation: string;
  params: Record<string, unknown>;
  dryRun?: boolean;
  check?: boolean;
}): void {
  const actuatorId = String(args.actuatorId || '').toLowerCase();
  const operation = String(args.operation || '').toLowerCase();
  if (actuatorId !== 'secret-actuator' || operation !== 'set') return;
  if (args.dryRun === true || args.check === true) return;
  if (typeof args.params?.value === 'string' && args.params.value.length > 0) {
    throw new Error(
      '[PLAYGROUND_SECRET_SET_BLOCKED] Live secret:set with a value is not allowed in playground. ' +
        'Use `pnpm kyberion secret introduce <serviceId> <secretKey>` or Concierge Introduce secret. ' +
        'Dry-run/check without applying a value remains available.'
    );
  }
}

// --- Session recording → ADF emit -------------------------------------
// `pnpm playground -- --record <name>` appends each successful live run to a
// session file; `--emit-adf <name>` converts the recorded steps into a
// PipelineAdf draft (`domain:op` + Typed Flow role) that `pnpm pipeline:promote`
// can lift into pipelines/. Session files and drafts stay on the scratch floor
// under the active scope partition
// (`active/shared/tmp/<tier>/<tenant|shared>/actuator-playground/`) — review
// them before promoting. Tenant trials land in the tenant partition so
// confidential browser discovery (e.g. 稟議 automation) never mixes into the
// legacy unpartitioned scratch root.

const PLAYGROUND_SESSION_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PLAYGROUND_SCRATCH_DOMAIN = 'actuator-playground';
/** Param keys whose recorded values are replaced by {{placeholders}} on emit. */
const SENSITIVE_PARAM_KEY =
  /pass|secret|token|otp|credential|api[-_]?key|private[-_]?key|cookie|authorization/i;
/** Manifest-boundary ops that dispatch as ADF step ops without a registry row. */
const NON_REGISTRY_STEP_OPS = new Set(['pipeline']);

/**
 * Errors that mean the run stopped at a human boundary, not in the op — the
 * step was never tried, but recording it is exactly what an agent needs to
 * assemble an egress ADF it cannot execute yet.
 */
const APPROVAL_BOUNDARY_ERROR =
  /\[(HUMAN_REQUIRED|EXTERNAL_APPROVAL_REQUIRED|EXTERNAL_ADMISSION_REQUIRED|TRUST_REQUIRED|APPROVAL_HUMAN_PROOF_REQUIRED)\]/;

export interface PlaygroundRecordedStep {
  id: string;
  actuator_id: string;
  domain: string;
  op: string;
  kind: string;
  params: Record<string, unknown>;
  recorded_at: string;
  /** Set when the step was recorded at the approval boundary — never executed. */
  gated?: boolean;
}

export interface PlaygroundSessionFile {
  session: string;
  created_at: string;
  steps: PlaygroundRecordedStep[];
  /** Set by listPlaygroundSessions when the file exists but cannot be parsed. */
  corrupt?: boolean;
}

export interface PlaygroundScratchLocation {
  absolutePath: string;
  /** Repo-relative POSIX path for printed commands. */
  repoPath: string;
  tier: StorageDataTier;
  /** Present when the active scope binds a tenant slug. */
  tenant?: string;
}

/** ADF domain prefix for an actuator (`browser-actuator` → `browser`). */
export function resolveActuatorDomain(actuatorId: string): string {
  return actuatorId.replace(/-actuator$/u, '');
}

/** Repo-relative POSIX path for printed commands. */
function playgroundRepoRelative(absolutePath: string): string {
  return path.relative(pathResolver.rootDir(), absolutePath).split(path.sep).join('/');
}

/**
 * Scratch root for playground sessions / ADF drafts / live input payloads.
 * Follows the active scope's storage partition so tenant trials stay tenant-owned.
 * Tests pass `scratchDir` to keep hermetic fixtures off the live floor.
 */
export function resolvePlaygroundScratchLocation(scratchDir?: string): PlaygroundScratchLocation {
  if (scratchDir) {
    const absolutePath = assertSafeRepositoryPath(scratchDir, { allowMissingLeaf: true });
    const classified = classifyStorageFloorPath(absolutePath);
    const partition = classified?.partition;
    if (partition && partition.kind === 'tier') {
      return {
        absolutePath,
        repoPath: playgroundRepoRelative(absolutePath),
        tier: partition.tier,
        ...(partition.tenant ? { tenant: partition.tenant } : {}),
      };
    }
    return {
      absolutePath,
      repoPath: playgroundRepoRelative(absolutePath),
      tier: 'public',
    };
  }
  const scope = resolveScopeContext();
  const candidateTier = scope.tier || 'public';
  const tier = (
    STORAGE_DATA_TIERS.includes(candidateTier as StorageDataTier) ? candidateTier : 'public'
  ) as StorageDataTier;
  const tenant = scope.tenant_slug?.trim() || undefined;
  const absolutePath = resolveStorageFloor(
    'scratch',
    { kind: 'tier', tier, ...(tenant ? { tenant } : {}) },
    PLAYGROUND_SCRATCH_DOMAIN
  );
  return {
    absolutePath,
    repoPath: playgroundRepoRelative(absolutePath),
    tier,
    ...(tenant ? { tenant } : {}),
  };
}

function playgroundScratchDir(scratchDir?: string): string {
  return resolvePlaygroundScratchLocation(scratchDir).absolutePath;
}

/** Tenant slug when an ADF / scratch path sits on a confidential|personal tenant partition. */
export function playgroundTenantFromPath(filePath: string): string | undefined {
  const classified = classifyStorageFloorPath(filePath);
  const partition = classified?.partition;
  if (!partition || partition.kind !== 'tier' || !partition.tenant) return undefined;
  if (partition.tier === 'public') return undefined;
  return partition.tenant;
}

/**
 * Run `fn` under the tenant-bound `actuator_playground_worker` role when the
 * playground scratch sits on a protected tier. Writes on the tmp floor are
 * admitted by default_allow, but session / ADF / live-input reads — and child
 * actuators that inherit MISSION_ROLE through buildSafeExecEnv — need an
 * authorized identity on that partition. Public scratch stays grant-less.
 * A protected location without a tenant throws [ROLE_TENANT_SCOPE_REQUIRED]
 * rather than assuming unbound.
 */
export async function withPlaygroundScratchRole<T>(
  location: PlaygroundScratchLocation,
  fn: () => T | Promise<T>
): Promise<T> {
  if (location.tier === 'public') return fn();
  return withExecutionContextAsync('actuator_playground_worker', fn, 'worker', location.tenant);
}

function resolveProtectedPlaygroundLocation(filePath: string): PlaygroundScratchLocation | null {
  let absolute: string;
  try {
    absolute = assertSafeRepositoryPath(pathResolver.rootResolve(filePath), {
      allowMissingLeaf: true,
    });
  } catch {
    return null;
  }
  const classified = classifyStorageFloorPath(absolute);
  const partition = classified?.partition;
  if (!partition || partition.kind !== 'tier' || partition.tier === 'public') return null;
  const rel = playgroundRepoRelative(absolute);
  if (!/(?:^|\/)actuator-playground(?:\/|$)/.test(rel)) return null;
  return {
    absolutePath: absolute,
    repoPath: rel,
    tier: partition.tier,
    ...(partition.tenant ? { tenant: partition.tenant } : {}),
  };
}

/**
 * When `filePath` sits on a protected-tier `actuator-playground/` partition,
 * run `fn` under {@link withPlaygroundScratchRole}. Used by `pnpm pipeline`
 * so a tenant scratch draft can be hashed, loaded, and re-read for the run
 * journal without a broader confidential grant. Non-playground paths (catalog
 * pipelines, knowledge/confidential/.../pipelines/, public scratch) are
 * unchanged.
 */
export async function withPlaygroundPathRole<T>(
  filePath: string,
  fn: () => T | Promise<T>
): Promise<T> {
  const location = resolveProtectedPlaygroundLocation(filePath);
  if (!location) return fn();
  return withPlaygroundScratchRole(location, fn);
}

/** Sync counterpart of {@link withPlaygroundPathRole} for sync ADF loaders. */
export function withPlaygroundPathRoleSync<T>(filePath: string, fn: () => T): T {
  const location = resolveProtectedPlaygroundLocation(filePath);
  if (!location || location.tier === 'public') return fn();
  return withExecutionContext('actuator_playground_worker', fn, 'worker', location.tenant);
}

export function resolvePlaygroundSessionPath(session: string, scratchDir?: string): string {
  if (!PLAYGROUND_SESSION_NAME.test(session)) {
    throw new Error(`Invalid session name '${session}' (use letters, digits, ., _, -).`);
  }
  return assertSafeRepositoryPath(
    path.join(playgroundScratchDir(scratchDir), 'sessions', `${session}.json`),
    { allowMissingLeaf: true }
  );
}

function loadPlaygroundSession(
  session: string,
  scratchDir?: string
): { filePath: string; file: PlaygroundSessionFile } {
  const filePath = resolvePlaygroundSessionPath(session, scratchDir);
  // A session file that exists but cannot be parsed is a corrupt artifact —
  // report it as such instead of misdiagnosing it as an empty session (which
  // would also let a later --record silently overwrite the broken content).
  if (safeExistsSync(filePath)) {
    try {
      const file = readJson<PlaygroundSessionFile>(filePath);
      if (!Array.isArray(file.steps)) file.steps = [];
      return { filePath, file };
    } catch (err) {
      throw new Error(
        `Playground session file exists but is unreadable/corrupt: ${playgroundRepoRelative(filePath)} (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }
  return {
    filePath,
    file: { session, created_at: nowIso(), steps: [] },
  };
}

function writePlaygroundJson(filePath: string, value: unknown): void {
  safeMkdir(path.dirname(filePath), { recursive: true });
  writeJson(filePath, value);
}

export function resetPlaygroundSession(session: string, scratchDir?: string): void {
  // Resolve the path directly — reset is the repair path for a corrupt file,
  // so it must not load the content it is about to discard.
  const filePath = resolvePlaygroundSessionPath(session, scratchDir);
  writePlaygroundJson(filePath, { session, created_at: nowIso(), steps: [] });
}

export function recordPlaygroundStep(
  session: string,
  entry: Omit<PlaygroundRecordedStep, 'id' | 'recorded_at'>,
  scratchDir?: string
): PlaygroundSessionFile {
  const { filePath, file } = loadPlaygroundSession(session, scratchDir);
  const ordinal = file.steps.length + 1;
  file.steps.push({
    ...entry,
    // Mask secret-named values at rest — the session file is durable state on
    // disk and must never hold cleartext credentials. Emit re-sanitizes into
    // the same {{name}} placeholders, so adf.parameters output is unchanged.
    params: sanitizeRecordedParams(entry.params, new Map()) as Record<string, unknown>,
    id: `step-${ordinal}-${entry.op}`,
    recorded_at: nowIso(),
  });
  writePlaygroundJson(filePath, file);
  return file;
}

/** Read a recorded session for inspection (`--show`). */
export function readPlaygroundSession(session: string, scratchDir?: string): PlaygroundSessionFile {
  return loadPlaygroundSession(session, scratchDir).file;
}

/** List every recorded session on the scratch floor (`--sessions`). */
export function listPlaygroundSessions(scratchDir?: string): PlaygroundSessionFile[] {
  const sessionsDir = path.join(playgroundScratchDir(scratchDir), 'sessions');
  if (!safeExistsSync(sessionsDir)) return [];
  return safeReaddir(sessionsDir)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((entry) => {
      const filePath = path.join(sessionsDir, entry);
      const parsed = readJsonIfPresent<PlaygroundSessionFile>(filePath);
      if (parsed?.session) return parsed;
      // Present but unparseable — keep the session visible and marked rather
      // than silently dropping it from the listing.
      return {
        session: entry.replace(/\.json$/u, ''),
        created_at: '',
        steps: [],
        corrupt: true,
      };
    });
}

/**
 * Remove the most recent step from a session (`--drop-last`). A step that ran
 * successfully but did the wrong thing should not force a full --reset.
 */
export function dropLastPlaygroundStep(
  session: string,
  scratchDir?: string
): { removed: PlaygroundRecordedStep; remaining: number } {
  const { filePath, file } = loadPlaygroundSession(session, scratchDir);
  const removed = file.steps.pop();
  if (!removed) {
    throw new Error(`Playground session '${session}' has no recorded steps to drop.`);
  }
  writePlaygroundJson(filePath, file);
  return { removed, remaining: file.steps.length };
}

function sanitizeRecordedParams(value: unknown, placeholders: Map<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRecordedParams(item, placeholders));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'string' && SENSITIVE_PARAM_KEY.test(key)) {
        const name = key.replace(/[^a-zA-Z0-9_]/g, '_');
        placeholders.set(name, key);
        out[key] = `{{${name}}}`;
      } else {
        out[key] = sanitizeRecordedParams(item, placeholders);
      }
    }
    return out;
  }
  return value;
}

/** Display-time secret mask for recorded params (--show / --drop-last). */
function maskRecordedParamsForDisplay(params: Record<string, unknown>): Record<string, unknown> {
  return sanitizeRecordedParams(params, new Map()) as Record<string, unknown>;
}

export interface PlaygroundCommandMatch {
  command: string;
  run: string;
  description?: string;
}

export interface PlaygroundPipelineMatch {
  pipeline: string;
  run: string;
  source: 'pipelines' | 'templates';
  description?: string;
}

/**
 * `--list --search` routes across surfaces: matching `pnpm kyberion` commands
 * from the cli-commands registry (descriptions resolved from the English
 * vocabulary) so the caller can tell a command answer from an op answer.
 */
export function searchKyberionCommands(term: string): PlaygroundCommandMatch[] {
  const registry = readJsonIfPresent<{ commands?: Array<Record<string, unknown>> }>(
    pathResolver.rootResolve('knowledge/product/governance/cli-commands.json')
  );
  const vocabulary = readJsonIfPresent<{ domains?: { cli?: Record<string, { en?: string }> } }>(
    pathResolver.rootResolve('knowledge/product/orchestration/user-facing-vocabulary.json')
  );
  const needle = term.toLowerCase();
  const describe = (key: unknown): string | undefined =>
    typeof key === 'string' ? vocabulary?.domains?.cli?.[key]?.en : undefined;
  return (registry?.commands ?? [])
    .filter((entry) => {
      const description = describe(entry.description);
      const haystack = [entry.id, entry.command, entry.noun, entry.verb, entry.group, description]
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    })
    .map((entry) => {
      const description = describe(entry.description);
      const command = String(entry.command ?? '').trim() || String(entry.noun ?? '');
      return {
        command,
        run: `pnpm kyberion ${command}`.trim(),
        ...(description ? { description } : {}),
      };
    });
}

/**
 * Matching pipelines: system pipelines in `pipelines/` (runnable via
 * `pnpm pipeline --input`) and parameterized templates in
 * `knowledge/product/pipeline-templates/` (instantiate before running — the
 * hint points at the README, not a dead run command).
 */
export function searchPipelines(term: string): PlaygroundPipelineMatch[] {
  const needle = term.toLowerCase();
  const matches: PlaygroundPipelineMatch[] = [];
  const scan = (
    dir: string,
    source: PlaygroundPipelineMatch['source'],
    runFor: (fileName: string, name: string) => string
  ) => {
    if (!safeExistsSync(dir)) return;
    for (const entry of safeReaddir(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()) {
      const parsed = readJsonIfPresent<Record<string, unknown>>(path.join(dir, entry));
      const name = String(parsed?.pipeline_id ?? parsed?.name ?? entry.replace(/\.json$/u, ''));
      const description = typeof parsed?.description === 'string' ? parsed.description : undefined;
      const haystack = `${name} ${description ?? ''}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
      matches.push({
        pipeline: name,
        run: runFor(entry, name),
        source,
        ...(description ? { description } : {}),
      });
    }
  };
  scan(
    pathResolver.rootResolve('pipelines'),
    'pipelines',
    (file) => `pnpm pipeline --input pipelines/${file}`
  );
  scan(
    pathResolver.rootResolve('knowledge/product/pipeline-templates'),
    'templates',
    () => 'instantiate a template first — see knowledge/product/pipeline-templates/README.md'
  );
  return matches;
}

/**
 * Convert a recorded session into a PipelineAdf draft. Steps carry the Typed
 * Flow role mapped from the recorded op kind, and sensitive param values are
 * replaced by {{placeholders}} declared in `parameters`.
 */
export function buildSessionAdf(
  session: PlaygroundSessionFile,
  options: { name?: string } = {}
): {
  adf: PipelineAdf;
  redacted_keys: string[];
  unverified_ops: string[];
  gated_ops: string[];
} {
  const placeholders = new Map<string, string>();
  const unverified = new Set<string>();
  const gated = new Set<string>();
  const steps = session.steps.map((step) => {
    const qualifiedOp = `${step.domain}:${step.op}`;
    if (step.gated) gated.add(qualifiedOp);
    if (!NON_REGISTRY_STEP_OPS.has(step.op)) {
      try {
        determineActuatorStepType(step.domain, step.op);
      } catch {
        unverified.add(qualifiedOp);
      }
    }
    return {
      id: step.id,
      role: ROLE_FROM_TYPE[step.kind] ?? 'sink',
      op: qualifiedOp,
      params: sanitizeRecordedParams(step.params, placeholders) as Record<string, unknown>,
    };
  });
  const slug = slugify(options.name || session.session) || 'playground-session';
  const adf: Record<string, unknown> = {
    action: 'pipeline',
    pipeline_id: slug,
    name: slug,
    description:
      `Recorded from playground session '${session.session}' (${steps.length} step(s)). ` +
      `Review steps and params before promoting.`,
    steps,
  };
  if (session.steps.some((step) => step.domain === 'browser')) {
    adf.session_id = session.session;
  }
  // Persist the verification gap inside the draft itself — the stdout warning
  // disappears once the session ends, but anyone opening this file later (or
  // promoting it) should still see which ops never proved dispatchable.
  if (unverified.size > 0) {
    adf._unverified_ops = [...unverified];
  }
  // Gated steps were recorded at the approval boundary and never executed —
  // the draft must carry that so a reviewer knows these params are as-authored,
  // not as-run.
  if (gated.size > 0) {
    adf._gated_ops = [...gated];
  }
  if (placeholders.size > 0) {
    adf.parameters = Object.fromEntries(
      [...placeholders.keys()].map((key) => [
        key,
        {
          type: 'string',
          description: 'Redacted playground param value — supply at run time.',
        },
      ])
    );
  }
  return {
    adf: adf as unknown as PipelineAdf,
    redacted_keys: [...placeholders.keys()],
    unverified_ops: [...unverified],
    gated_ops: [...gated],
  };
}

export function emitPlaygroundSessionAdf(args: {
  session: string;
  name?: string;
  out?: string;
  scratchDir?: string;
}): {
  output_path: string;
  steps: number;
  redacted_keys: string[];
  unverified_ops: string[];
  gated_ops: string[];
  adf: PipelineAdf;
} {
  const { file } = loadPlaygroundSession(args.session, args.scratchDir);
  if (file.steps.length === 0) {
    throw new Error(
      `Playground session '${args.session}' has no recorded steps. ` +
        `Record with: pnpm playground -- --record ${args.session} --actuator <id> --op <op> --params '{...}'`
    );
  }
  const { adf, redacted_keys, unverified_ops, gated_ops } = buildSessionAdf(file, {
    name: args.name,
  });
  validatePipelineAdf(adf);
  const outPath = args.out
    ? assertSafeRepositoryPath(pathResolver.rootResolve(args.out), { allowMissingLeaf: true })
    : assertSafeRepositoryPath(
        path.join(playgroundScratchDir(args.scratchDir), `${file.session}.adf.json`),
        { allowMissingLeaf: true }
      );
  writePlaygroundJson(outPath, adf);
  return {
    output_path: outPath,
    steps: file.steps.length,
    redacted_keys,
    unverified_ops,
    gated_ops,
    adf,
  };
}

/**
 * The verified-evidence chain a scratch ADF must complete before
 * `pipeline:promote` accepts it: the draft is project-local content, so it
 * needs a human-approved project-trust decision to run, and catalog promotion
 * needs the engine run id of that exact file. `--emit-adf` prints this card
 * instead of a bare promote command.
 */
export function buildPlaygroundEmitNextSteps(args: {
  adfRepoPath: string;
  redactedKeys: string[];
  /** Approved-or-pending trust request id bound to the current draft content. */
  trustRequestId?: string | null;
  /** True when the id came from `--request-trust` (still needs a human decision). */
  trustRequested?: boolean;
  /** True when the request was opened with --allow-unattended. */
  unattendedRequested?: boolean;
  storageChannel?: string;
  /** Scope whose charter already delegates the trust grant (`person` / `tenant:<slug>`). */
  delegatedScope?: string;
  /** Override tenant detection from the ADF path (tests / callers). */
  tenant?: string | null;
}): string[] {
  const contextArg =
    args.redactedKeys.length > 0
      ? ` --context '${JSON.stringify(
          Object.fromEntries(args.redactedKeys.map((key) => [key, '<value>']))
        )}'`
      : '';
  const tenant =
    args.tenant === null ? undefined : (args.tenant ?? playgroundTenantFromPath(args.adfRepoPath));
  const promote = tenant
    ? `pnpm pipeline:promote --input ${args.adfRepoPath} --run <run-id> --tenant ${tenant}`
    : `pnpm pipeline:promote --input ${args.adfRepoPath} --run <run-id> --source-is-public`;
  const approve = (id: string) =>
    `a human approves the request: pnpm kyberion approvals --approve ${id} ` +
    `(from an agent CLI append --new-window — the OS opens a terminal for the person)`;
  if (args.delegatedScope) {
    return [
      `pnpm pipeline --input ${args.adfRepoPath} --delegated-trust ${args.delegatedScope}${contextArg}`,
      promote,
    ];
  }
  if (args.trustRequestId && args.trustRequested) {
    const binding = args.unattendedRequested
      ? 'the request covers unattended runs — an agent or worker can run step 2'
      : 'the request binds to terminal runs only — an agent-side run of step 2 will be denied (re-emit with --allow-unattended to cover it)';
    return [
      approve(args.trustRequestId),
      `pnpm pipeline --input ${args.adfRepoPath} --project-trust-approval ${args.trustRequestId}${contextArg} (${binding})`,
      promote,
    ];
  }
  if (args.trustRequestId) {
    return [
      `pnpm pipeline --input ${args.adfRepoPath} --project-trust-approval ${args.trustRequestId}${contextArg}`,
      promote,
    ];
  }
  return [
    `pnpm kyberion project-trust request ${args.adfRepoPath} ` +
      `(if an agent or worker will run this draft, add --allow-unattended — the ` +
      `default approval binds to terminal runs only)`,
    approve('<request-id>'),
    `pnpm pipeline --input ${args.adfRepoPath} --project-trust-approval <request-id>${contextArg}`,
    promote,
  ];
}

export function evaluatePlaygroundDryRun(args: {
  actuatorId: string;
  operation: string;
  payload: Record<string, unknown>;
  contractSchemaPath?: string;
  inputSchema?: Record<string, unknown>;
  params?: Record<string, unknown>;
  /** Discovery-registry kind; when absent the payload heuristic decides. */
  kind?: string;
  mode?: 'dry-run' | 'check';
}): Record<string, unknown> {
  const kind = (
    args.kind && (ACTUATOR_PIPELINE_STEP_TYPES as readonly string[]).includes(args.kind)
      ? args.kind
      : resolveCliActionKind(args.payload)
  ) as ActuatorPipelineStepType;
  const plan = planActuatorDryRun({ kind, dryRun: true });
  let validated = true;
  let error: string | undefined;
  const marker = args.inputSchema?.['x-kyberion-contract'];
  const authoredSchema =
    args.inputSchema && marker !== 'legacy-open' && marker !== 'inferred-legacy'
      ? args.inputSchema
      : undefined;
  if (authoredSchema) {
    try {
      const validate = createAjv().compile(authoredSchema);
      if (!validate(args.params)) {
        validated = false;
        error = (validate.errors || [])
          .map(
            (item) =>
              `${item.instancePath || '/'} ${item.message || 'is invalid'} ${JSON.stringify(item.params)}`
          )
          .join('; ');
      }
    } catch (err) {
      validated = false;
      error = err instanceof Error ? err.message : String(err);
    }
  }
  if (args.contractSchemaPath) {
    try {
      const ajv = createAjv();
      const schemaPath = pathResolver.rootResolve(args.contractSchemaPath);
      const validate = compileSchemaFromPath(ajv, schemaPath);
      let matched = false;
      for (const candidate of buildContractValidationCandidates(args.payload)) {
        if (validate(candidate)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        validated = false;
        error = (validate.errors || [])
          .map((item) => `${item.instancePath || '/'} ${item.message || 'is invalid'}`)
          .join('; ');
      }
    } catch (err) {
      validated = false;
      error = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: validated,
    mode: args.mode ?? 'dry-run',
    actuator_id: args.actuatorId,
    operation: args.operation,
    kind,
    dry_run: true,
    handler: plan.skipHandler ? 'skipped' : 'capture',
    validated,
    parameter_validation: authoredSchema ? 'authored-schema' : 'not-available',
    ...(error ? { error } : {}),
    payload: args.payload,
  };
}

export type PlaygroundExecuteActuator = (args: {
  execPath: string;
  inputPath: string;
  extraArgs: string[];
}) => string;

interface PlaygroundRunOptions {
  dryRun?: boolean;
  check?: boolean;
  json?: boolean;
  quiet?: boolean;
  print?: Print;
  /** Test seam: stdin TTY state for the interactive-wizard guard. */
  stdinIsTTY?: boolean;
  /** Test seam: skip dist lookup. */
  resolveExecutable?: (actuatorId: string) => string | null;
  /** Test seam: intercept the compiled actuator process. */
  executeActuator?: PlaygroundExecuteActuator;
  /** Test seam: redirect the scratch dir used for session files and ADF drafts. */
  scratchDir?: string;
  /** Test seam: look up an existing valid project-trust approval for the draft. */
  findTrustApproval?: (adfRepoPath: string) => string | null | Promise<string | null>;
  /** Test seam: open a project-trust approval request for the draft. */
  requestTrustApproval?: (
    adfRepoPath: string,
    requestOptions?: { allowUnattended?: boolean }
  ) => { id: string; storageChannel: string } | Promise<{ id: string; storageChannel: string }>;
  /**
   * Test seam: ask an accountability charter whether it delegates the
   * pipeline_trust_grant decision for this draft (returns the scope string
   * to print, e.g. 'person' / 'tenant:<slug>', or null).
   */
  evaluateTrustDelegation?: (
    adfRepoPath: string
  ) =>
    | { delegatedScope: string; charterId: string }
    | null
    | Promise<{ delegatedScope: string; charterId: string } | null>;
}

function defaultExecuteActuator(args: {
  execPath: string;
  inputPath: string;
  extraArgs: string[];
}): string {
  // Child actuators are a fresh process: ALS does not cross the spawn, and
  // SAFE_EXEC_ENV_ALLOWLIST does not pass KYBERION_TENANT / SCOPE_ENV_PATH.
  // buildSafeExecEnv already mirrors MISSION_ROLE from the assumed playground
  // role; pass the active scope's tenant (and scope-env path) so
  // ${KYBERION_TENANT} grants expand the same way the parent ALS read did.
  const scope = resolveScopeContext();
  const childEnv: Record<string, string | undefined> = {};
  if (scope.tenant_slug) childEnv.KYBERION_TENANT = scope.tenant_slug;
  if (scope.tier) childEnv.KYBERION_TIER = scope.tier;
  const scopeEnvPath = config.text('KYBERION_SCOPE_ENV_PATH')?.trim();
  if (scopeEnvPath) {
    childEnv.KYBERION_SCOPE_ENV_PATH = scopeEnvPath;
  }
  return safeExec('node', [args.execPath, '--input', args.inputPath, ...args.extraArgs], {
    cwd: pathResolver.rootDir(),
    env: childEnv,
  });
}

async function defaultFindTrustApproval(adfRepoPath: string): Promise<string | null> {
  try {
    const { findValidProjectTrustApproval } = await import('@agent/core/project/project-trust');
    return findValidProjectTrustApproval(adfRepoPath);
  } catch {
    // The approvals store may not exist yet — treat as "no approval on file".
    return null;
  }
}

async function defaultRequestTrustApproval(
  adfRepoPath: string,
  requestOptions: { allowUnattended?: boolean } = {}
): Promise<{ id: string; storageChannel: string }> {
  // Carries the draft's Run Manifest (v2) so the approval also pre-approves its external steps.
  const { requestPipelineFileTrust } = await import('@agent/core/pipeline/run-manifest');
  const { record } = requestPipelineFileTrust({
    inputPath: adfRepoPath,
    requestedBy: 'actuator-playground',
    ...(requestOptions.allowUnattended === true ? { allowUnattended: true } : {}),
  });
  return { id: record.id, storageChannel: record.storageChannel };
}

/**
 * Probe every active charter scope (the person's own plus each tenant) and
 * return the first whose envelope delegates `pipeline_trust_grant` for this
 * draft — so the run card can skip the human round-trip when a charter
 * already covers it.
 */
async function defaultEvaluateTrustDelegation(
  adfRepoPath: string
): Promise<{ delegatedScope: string; charterId: string } | null> {
  try {
    const { evaluateProjectTrustDelegation } = await import('@agent/core/project/project-trust');
    const { isOrganizationCharterScope } =
      await import('@agent/core/governance/accountability-charter');
    const { listActiveCharters } =
      await import('@agent/core/governance/accountability-charter-registry');
    for (const charter of listActiveCharters(new Date())) {
      const scope = charter.scope;
      const result = evaluateProjectTrustDelegation({
        inputPath: adfRepoPath,
        scope,
        agentId: 'actuator-playground',
      });
      if (result.delegated === true) {
        return {
          delegatedScope: isOrganizationCharterScope(scope)
            ? `tenant:${scope.tenant_slug}`
            : 'person',
          charterId: result.charterId,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Collapse consecutive duplicate lines in captured child output — the browser
 * actuator logs its own failure several times, and printing the raw stream
 * turns one diagnostic into a wall of identical paragraphs.
 */
export function dedupePlaygroundOutput(text: string): string {
  const lines = String(text).split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() !== '' && out.length > 0 && out[out.length - 1] === line) continue;
    out.push(line);
  }
  return out.join('\n');
}

/**
 * The one line a human should read from a failed child run: the approval-boundary
 * diagnostic when present (its `| next:` guidance is the actionable text), else
 * the last "Step failed"/ERROR line, else the first non-empty message line.
 * `result.error` carries this so the ScriptExitError re-print stays short.
 */
export function extractPlaygroundPrimaryError(allText: string): string {
  const lines = String(allText).split('\n');
  const boundary = lines.filter((line) => APPROVAL_BOUNDARY_ERROR.test(line));
  if (boundary.length > 0) return boundary[boundary.length - 1].trim();
  const stepFailed = lines.filter(
    (line) => /Step failed|\[ERROR\]/u.test(line) && line.trim() !== ''
  );
  if (stepFailed.length > 0) return stepFailed[stepFailed.length - 1].trim();
  const firstNonEmpty = lines.find((line) => line.trim() !== '');
  return firstNonEmpty?.trim() ?? '';
}

/**
 * Every `--key` the playground actually reads. parseCliArgs accepts anything
 * — an unrecognized flag would ride through silently (a typo'd --check once
 * degraded a do-not-execute intent into a live run).
 */
const KNOWN_PLAYGROUND_FLAGS: ReadonlySet<string> = new Set([
  'actuator',
  'op',
  'params',
  'record',
  'reset',
  'drop-last',
  'emit-adf',
  'sessions',
  'show',
  'list',
  'describe',
  'search',
  'name',
  'out',
  'request-trust',
  'allow-unattended',
  'help',
  // Recognized but belongs to `pnpm pipeline` — kept known so misuse gets a
  // routed error instead of a generic "unknown flag" dead-end.
  'delegated-trust',
  // Shared harness flags — stripped before cliParams on the CLI path, but
  // direct callers pass raw argv where they still appear; they are known
  // vocabulary either way (behavior authority is `options`, not cliParams).
  'check',
  'dry-run',
  'json',
  'quiet',
]);

/** `--keys` in cliParams the playground never reads — silent intent swallow. */
export function unknownPlaygroundFlags(cliParams: Record<string, string>): string[] {
  return Object.keys(cliParams).filter((key) => !KNOWN_PLAYGROUND_FLAGS.has(key));
}

function closestPlaygroundFlag(flag: string): string | undefined {
  const [best] = suggestClosestStrings(flag, [...KNOWN_PLAYGROUND_FLAGS], 1);
  return best !== undefined && editDistance(flag, best) <= 2 ? best : undefined;
}

/**
 * Flags the invoked verb never reads — accepting them quietly swallows intent
 * (worst case, `--emit-adf X --check` still wrote the file while the caller
 * believed nothing would run). Rejected at fail-fast with the malformed-flag
 * rules. Companions that DO apply are absent: --emit-adf keeps
 * --name/--out/--request-trust/--allow-unattended; --list keeps
 * --actuator/--op/--search; --describe requires --actuator/--op.
 */
const INERT_FLAGS_UNDER_VERB: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '--emit-adf': [
    '--record',
    '--reset',
    '--drop-last',
    '--actuator',
    '--op',
    '--params',
    '--sessions',
    '--show',
    '--list',
    '--describe',
    '--search',
  ],
  '--sessions': [
    '--record',
    '--reset',
    '--drop-last',
    '--actuator',
    '--op',
    '--params',
    '--emit-adf',
    '--show',
    '--list',
    '--describe',
    '--search',
    '--name',
    '--out',
    '--request-trust',
    '--allow-unattended',
  ],
  '--show': [
    '--record',
    '--reset',
    '--drop-last',
    '--actuator',
    '--op',
    '--params',
    '--emit-adf',
    '--sessions',
    '--list',
    '--describe',
    '--search',
    '--name',
    '--out',
    '--request-trust',
    '--allow-unattended',
  ],
  '--list': [
    '--record',
    '--reset',
    '--drop-last',
    '--params',
    '--emit-adf',
    '--sessions',
    '--show',
    '--describe',
    '--name',
    '--out',
    '--request-trust',
    '--allow-unattended',
  ],
  '--describe': [
    '--record',
    '--reset',
    '--drop-last',
    '--params',
    '--emit-adf',
    '--sessions',
    '--show',
    '--list',
    '--search',
    '--name',
    '--out',
    '--request-trust',
    '--allow-unattended',
  ],
});

/**
 * Flags present in the invocation that `verb` would silently ignore. Shared
 * mode flags --json/--quiet are always safe; --check/--dry-run count as inert
 * only under --emit-adf, the one early verb that performs a write.
 */
export function inertPlaygroundFlags(
  verb: string,
  cliParams: Record<string, string>,
  options: { check?: boolean; dryRun?: boolean } = {}
): string[] {
  const inert = (INERT_FLAGS_UNDER_VERB[verb] ?? []).filter(
    (flag) => cliParams[flag.slice(2)] !== undefined
  );
  if (verb === '--emit-adf') {
    // Check either authority: options (CLI path strips shared flags there) or
    // raw argv (direct callers reach parseCliArgs unstripped).
    if (options.check === true || cliParams.check !== undefined) inert.push('--check');
    if (options.dryRun === true || cliParams['dry-run'] !== undefined) inert.push('--dry-run');
  }
  return inert;
}

function throwInertFlagCombo(verb: string, inert: readonly string[]): never {
  throw new ScriptExitError(
    1,
    `${inert.join(', ')} ${inert.length === 1 ? 'has' : 'have'} no effect with ${verb} — remove ${inert.length === 1 ? 'it' : 'them'} or choose a single verb.`
  );
}

export async function runPlayground(
  args: string[],
  options: PlaygroundRunOptions = {}
): Promise<Record<string, unknown> | undefined> {
  const { flags: cliParams, positionals, duplicates, emptyValues } = parseCliArgs(args);
  // Arg-shape errors report before flag-vocabulary errors: a stray token, an
  // empty value, or an overridden flag is a dropped intent either way.
  if (emptyValues.length > 0) {
    rl.close();
    throw new ScriptExitError(
      1,
      `${emptyValues.map((k) => `--${k}`).join(', ')} given an empty value — pass a non-empty value or omit the flag.`
    );
  }
  if (duplicates.length > 0) {
    rl.close();
    const rendered = duplicates
      .map(
        (d) =>
          `--${d.key} given more than once with different values ('${d.values[0]}', '${d.values[1]}')`
      )
      .join('; ');
    throw new ScriptExitError(1, `${rendered} — keep one.`);
  }
  if (positionals.length > 0) {
    rl.close();
    throw new ScriptExitError(
      1,
      `unexpected argument(s): ${positionals.join(', ')} — flags take --key <value> form (see --help).`
    );
  }
  // parseCliArgs accepts any `--key`; an unknown one rides through silently
  // (a typo'd safety flag once degraded a check intent into a live run).
  const unknownFlags = unknownPlaygroundFlags(cliParams);
  if (unknownFlags.length > 0) {
    rl.close();
    const rendered = unknownFlags
      .map((flag) => {
        const near = closestPlaygroundFlag(flag);
        return `--${flag}${near ? ` (did you mean --${near}?)` : ''}`;
      })
      .join(', ');
    throw new ScriptExitError(1, `unknown flag(s): ${rendered} — see --help for the flag list.`);
  }
  if (cliParams['delegated-trust'] !== undefined) {
    rl.close();
    throw new ScriptExitError(
      1,
      '--delegated-trust belongs to `pnpm pipeline`, not the playground — ' +
        'delegation is evaluated automatically when the emitted ADF runs ' +
        '(pass --delegated-trust on the `pnpm pipeline --input` step instead).'
    );
  }
  const emitAdfOnly = cliParams['emit-adf'] !== undefined;
  const discoveryOnly = cliParams.list !== undefined || cliParams.describe !== undefined;
  const machineOutput =
    discoveryOnly ||
    emitAdfOnly ||
    options.json === true ||
    options.dryRun === true ||
    options.check === true;
  const print = options.print ?? (() => undefined);
  if (cliParams.help !== undefined || args.includes('-h')) {
    rl.close();
    print(PLAYGROUND_USAGE);
    return { ok: true, mode: 'help' };
  }
  const emit = (...values: unknown[]): void => values.forEach((value) => print(value));
  const log = (...values: unknown[]) => {
    if (!machineOutput && !options.quiet) emit(...values);
  };
  const logError = (...values: unknown[]) => {
    if (!machineOutput && !options.quiet) emit(...values);
  };

  // --emit-adf needs no actuator, handler, or build — it rewrites a recorded
  // session file into a PipelineAdf draft on the scratch floor.
  if (emitAdfOnly) {
    rl.close();
    const session = cliParams['emit-adf'];
    if (session === 'true') {
      throw new ScriptExitError(1, '--emit-adf requires a session name.');
    }
    if (cliParams['allow-unattended'] !== undefined && cliParams['request-trust'] === undefined) {
      throw new ScriptExitError(
        1,
        '--allow-unattended requires --request-trust (it widens the opened approval request to unattended runs).'
      );
    }
    // This verb writes the ADF unconditionally — a flag it would ignore
    // (especially --check/--dry-run promising "no execution") must not ride
    // through silently.
    const emitInert = inertPlaygroundFlags('--emit-adf', cliParams, options);
    if (emitInert.length > 0) throwInertFlagCombo('--emit-adf', emitInert);
    try {
      const scratch = resolvePlaygroundScratchLocation(options.scratchDir);
      return await withPlaygroundScratchRole(scratch, async () => {
        const emitted = emitPlaygroundSessionAdf({
          session,
          name: cliParams.name,
          out: cliParams.out,
          scratchDir: options.scratchDir,
        });
        const adfRepoPath = playgroundRepoRelative(emitted.output_path);
        // Verified-evidence chain: a scratch draft is project-local content and
        // needs project-trust to run; catalog promotion needs the engine run id.
        // Reuse a still-valid approval when one is already on file, or open the
        // request now with --request-trust so the operator only has to approve.
        let trustRequestId: string | null = null;
        let trustRequested = false;
        let storageChannel: string | undefined;
        let trustWarning: string | undefined;
        if (cliParams['request-trust'] !== undefined) {
          const requestTrust = options.requestTrustApproval ?? defaultRequestTrustApproval;
          try {
            const record = await requestTrust(adfRepoPath, {
              allowUnattended: cliParams['allow-unattended'] !== undefined,
            });
            trustRequestId = record.id;
            storageChannel = record.storageChannel;
            trustRequested = true;
          } catch (err) {
            trustWarning = `project-trust request failed — request it manually: ${
              err instanceof Error ? err.message : String(err)
            }`;
          }
        } else {
          const findApproval = options.findTrustApproval ?? defaultFindTrustApproval;
          trustRequestId = await findApproval(adfRepoPath);
        }
        // No approval on file and no explicit request: a charter that already
        // delegates pipeline_trust_grant lets the draft run without the human
        // round-trip — the card then shows the --delegated-trust form.
        let delegatedScope: string | undefined;
        let delegatedCharterId: string | undefined;
        if (!trustRequestId && !trustRequested) {
          const evaluateDelegation =
            options.evaluateTrustDelegation ?? defaultEvaluateTrustDelegation;
          const delegated = await evaluateDelegation(adfRepoPath);
          if (delegated) {
            delegatedScope = delegated.delegatedScope;
            delegatedCharterId = delegated.charterId;
          }
        }
        const tenant = playgroundTenantFromPath(emitted.output_path) ?? scratch.tenant;
        const nextSteps = buildPlaygroundEmitNextSteps({
          adfRepoPath,
          redactedKeys: emitted.redacted_keys,
          trustRequestId,
          trustRequested,
          unattendedRequested: cliParams['allow-unattended'] !== undefined,
          ...(storageChannel ? { storageChannel } : {}),
          ...(delegatedScope ? { delegatedScope } : {}),
          ...(tenant ? { tenant } : { tenant: null }),
        });
        const result = {
          ok: true,
          mode: 'emit-adf',
          session,
          steps: emitted.steps,
          redacted_keys: emitted.redacted_keys,
          unverified_ops: emitted.unverified_ops,
          gated_ops: emitted.gated_ops,
          output_path: emitted.output_path,
          scratch_dir: scratch.repoPath,
          scratch_tier: scratch.tier,
          ...(scratch.tenant ? { scratch_tenant: scratch.tenant } : {}),
          ...(trustRequestId ? { trust_request_id: trustRequestId } : {}),
          ...(delegatedScope ? { delegated_scope: delegatedScope } : {}),
          ...(delegatedCharterId ? { delegated_charter_id: delegatedCharterId } : {}),
          ...(trustWarning ? { trust_warning: trustWarning } : {}),
          next_steps: nextSteps,
        };
        if (options.json) return result;
        emit(`Scratch: ${scratch.repoPath}`);
        emit(`Wrote ADF draft (${emitted.steps} step(s)): ${emitted.output_path}`);
        if (emitted.redacted_keys.length > 0) {
          emit(`Redacted sensitive params → {{placeholders}}: ${emitted.redacted_keys.join(', ')}`);
        }
        if (emitted.unverified_ops.length > 0) {
          emit(
            `⚠️  Ops not in the actuator op registry — verify they dispatch as ADF steps: ${emitted.unverified_ops.join(', ')}`
          );
        }
        if (emitted.gated_ops.length > 0) {
          emit(
            `⚠️  Recorded at the approval boundary (never executed) — params are as-authored: ${emitted.gated_ops.join(', ')}`
          );
        }
        if (trustRequested && trustRequestId) {
          emit(`Opened project-trust request ${trustRequestId}.`);
        }
        if (delegatedScope && delegatedCharterId) {
          emit(`Charter ${delegatedCharterId} delegates 'pipeline_trust_grant' for this draft.`);
        }
        if (trustWarning) {
          emit(`⚠️  ${trustWarning}`);
        }
        emit('Review the draft, then:');
        nextSteps.forEach((step, index) => emit(`  ${index + 1}. ${step}`));
        return result;
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ScriptExitError(1, message);
    }
  }

  // Fail fast on malformed session flags before any op runs.
  if (cliParams.reset !== undefined && cliParams.record === undefined) {
    rl.close();
    throw new ScriptExitError(1, '--reset requires --record <name>.');
  }
  if (cliParams['drop-last'] !== undefined && cliParams.record === undefined) {
    rl.close();
    throw new ScriptExitError(1, '--drop-last requires --record <name>.');
  }
  if (cliParams['request-trust'] !== undefined) {
    rl.close();
    throw new ScriptExitError(1, '--request-trust requires --emit-adf <name>.');
  }
  // Session writes must not run under a do-not-execute flag — --reset once
  // wiped a session under --check while the result claimed nothing recorded.
  const sessionWriteFlags = (['--reset', '--drop-last'] as const).filter(
    (flag) => cliParams[flag.slice(2)] !== undefined
  );
  const checkRequested = options.check === true || cliParams.check !== undefined;
  const dryRunRequested = options.dryRun === true || cliParams['dry-run'] !== undefined;
  if (sessionWriteFlags.length > 0 && (checkRequested || dryRunRequested)) {
    rl.close();
    throw new ScriptExitError(
      1,
      `${sessionWriteFlags.join(', ')} write to session '${cliParams.record}' — they cannot run under ${checkRequested ? '--check' : '--dry-run'}. Drop the safety flag or the write flag.`
    );
  }
  // --check and --dry-run are different preview contracts (no execution vs
  // capture-op execution) — passing both cannot satisfy either silently.
  if (checkRequested && dryRunRequested) {
    rl.close();
    throw new ScriptExitError(
      1,
      '--check and --dry-run select different preview modes — keep one.'
    );
  }

  // Inspection verbs return before the execution path reads session-write or
  // execution flags — a combined invocation would silently drop them (and for
  // --reset, would even perform the write under a read verb).
  for (const verb of ['--sessions', '--show', '--list', '--describe'] as const) {
    if (cliParams[verb.slice(2)] !== undefined) {
      const inert = inertPlaygroundFlags(verb, cliParams, options);
      if (inert.length > 0) {
        rl.close();
        throwInertFlagCombo(verb, inert);
      }
    }
  }
  if (cliParams.search !== undefined && cliParams.list === undefined) {
    rl.close();
    throw new ScriptExitError(
      1,
      `--search filters --list output — add --list (e.g. pnpm playground -- --list --search '${cliParams.search}').`
    );
  }
  // --name/--out/--allow-unattended belong to --emit-adf; everywhere else they
  // are silently inert (inspection verbs already reported their own share).
  const emitOnlyFlags = ['--name', '--out', '--allow-unattended'].filter(
    (flag) => cliParams[flag.slice(2)] !== undefined
  );
  if (emitOnlyFlags.length > 0) {
    rl.close();
    throw new ScriptExitError(
      1,
      `${emitOnlyFlags.join(', ')} ${emitOnlyFlags.length === 1 ? 'applies' : 'apply'} to --emit-adf only — remove ${emitOnlyFlags.length === 1 ? 'it' : 'them'} or add --emit-adf <session>.`
    );
  }

  // --sessions / --show inspect recorded sessions without touching actuators.
  if (cliParams.sessions !== undefined) {
    rl.close();
    const scratch = resolvePlaygroundScratchLocation(options.scratchDir);
    return await withPlaygroundScratchRole(scratch, async () => {
      const sessions = listPlaygroundSessions(options.scratchDir).map((file) => ({
        session: file.session,
        created_at: file.created_at,
        steps: file.steps.length,
        gated: file.steps.filter((step) => step.gated === true).length,
        ...(file.corrupt === true ? { corrupt: true } : {}),
      }));
      const result = {
        ok: true,
        mode: 'sessions',
        scratch_dir: scratch.repoPath,
        scratch_tier: scratch.tier,
        ...(scratch.tenant ? { scratch_tenant: scratch.tenant } : {}),
        sessions,
      };
      if (options.json) return result;
      emit(`Scratch: ${scratch.repoPath}`);
      if (sessions.length === 0) {
        emit('No recorded playground sessions.');
      } else {
        sessions.forEach((entry) =>
          entry.corrupt === true
            ? emit(`  ${entry.session} — UNREADABLE session file (corrupt)`)
            : emit(
                `  ${entry.session} — ${entry.steps} step(s)${entry.gated > 0 ? ` (${entry.gated} gated — never executed)` : ''}, created ${entry.created_at}`
              )
        );
      }
      return result;
    });
  }
  if (cliParams.show !== undefined) {
    rl.close();
    const session = cliParams.show;
    if (session === 'true') {
      throw new ScriptExitError(1, '--show requires a session name.');
    }
    const scratch = resolvePlaygroundScratchLocation(options.scratchDir);
    const file = await withPlaygroundScratchRole(scratch, () =>
      readPlaygroundSession(session, options.scratchDir)
    );
    if (file.steps.length === 0) {
      throw new ScriptExitError(
        1,
        `Playground session '${session}' has no recorded steps (check --sessions).`
      );
    }
    // Mask at display too — sessions recorded before record-time masking
    // still hold cleartext secrets on disk; --show must never echo them.
    const shownSteps = file.steps.map((step) => ({
      ...step,
      params: maskRecordedParamsForDisplay(step.params),
    }));
    const result = { ok: true, mode: 'show', session, steps: shownSteps };
    if (options.json) return result;
    emit(`Session '${session}' (${shownSteps.length} step(s)):`);
    shownSteps.forEach((step, index) => {
      emit(
        `  ${index + 1}. ${step.domain}:${step.op} [${step.kind}]${step.gated ? ' [gated — never executed]' : ''} ${JSON.stringify(step.params)}`
      );
    });
    return result;
  }

  if (cliParams.record !== undefined) {
    if (cliParams.record === 'true') {
      rl.close();
      throw new ScriptExitError(1, '--record requires a session name.');
    }
    try {
      const recordScratch = resolvePlaygroundScratchLocation(options.scratchDir);
      const dropOnly =
        cliParams['drop-last'] !== undefined && cliParams.actuator === undefined
          ? await withPlaygroundScratchRole(recordScratch, () => {
              resolvePlaygroundSessionPath(cliParams.record, options.scratchDir);
              if (cliParams.reset !== undefined) {
                resetPlaygroundSession(cliParams.record, options.scratchDir);
              }
              // Standalone drop: no actuator means "remove the last step and stop".
              // With --actuator/--op the run below records the replacement step.
              return dropLastPlaygroundStep(cliParams.record, options.scratchDir);
            })
          : null;
      if (dropOnly) {
        rl.close();
        const { removed, remaining } = dropOnly;
        const result = {
          ok: true,
          mode: 'drop-last',
          session: cliParams.record,
          removed: { ...removed, params: maskRecordedParamsForDisplay(removed.params) },
          remaining,
        };
        if (options.json) return result;
        emit(
          `Dropped last step (${removed.domain}:${removed.op}) from session '${cliParams.record}' — ${remaining} step(s) remain.`
        );
        return result;
      }
      await withPlaygroundScratchRole(recordScratch, () => {
        resolvePlaygroundSessionPath(cliParams.record, options.scratchDir);
        if (cliParams.reset !== undefined) {
          resetPlaygroundSession(cliParams.record, options.scratchDir);
        }
      });
    } catch (err) {
      rl.close();
      const message = err instanceof Error ? err.message : String(err);
      throw new ScriptExitError(1, message);
    }
  }

  log(chalk.bold.cyan('\n🛠️  [KYBERION] Actuator Playground CLI\n'));

  // 1. Scan available actuators
  const actuatorsDir = assertSafeRepositoryPath(pathResolver.rootResolve('libs/actuators'));
  const dirEntries = safeReaddir(actuatorsDir);
  const actuators: { id: string; manifestPath: string; manifest: ActuatorManifestFile }[] = [];

  for (const entry of dirEntries) {
    let manifestPath: string;
    try {
      manifestPath = assertSafeRepositoryPath(path.join(actuatorsDir, entry, 'manifest.json'), {
        allowMissingLeaf: false,
      });
    } catch {
      continue;
    }
    if (safeExistsSync(manifestPath) && safeLstat(manifestPath).isFile()) {
      try {
        const manifest = loadActuatorManifest(manifestPath);
        if (manifest && manifest.actuator_id) {
          actuators.push({
            id: entry,
            manifestPath,
            manifest,
          });
        }
      } catch (err: any) {
        // Skip invalid manifests
      }
    }
  }

  if (actuators.length === 0) {
    logError(chalk.red('❌ No valid actuators with manifest.json found in libs/actuators/'));
    rl.close();
    throw new ScriptExitError(1, 'No valid actuators with manifest.json found');
  }

  // 2. Parse CLI args for non-interactive mode
  let targetActuatorId = cliParams.actuator;
  let targetOp = cliParams.op;
  let rawParamsStr = cliParams.params;

  let selectedActuator = actuators.find(
    (a) => a.id === targetActuatorId || a.manifest.actuator_id === targetActuatorId
  );

  // Discovery never prompts, builds, writes scratch files or invokes a handler.
  if (discoveryOnly) {
    rl.close();
    if (targetActuatorId && !selectedActuator) {
      throw new ScriptExitError(1, `Unknown --actuator '${targetActuatorId}'. Use --list --json.`);
    }
    if (cliParams.describe !== undefined && (!selectedActuator || !targetOp)) {
      throw new ScriptExitError(
        1,
        '--describe requires --actuator and --op; use --list --json first.'
      );
    }
    const records = (selectedActuator ? [selectedActuator] : actuators)
      .map((actuator) => {
        const details = loadDiscoveryOpDetailsForActuator(
          actuator.manifest.actuator_id,
          actuator.id
        );
        const ops = resolvePlaygroundCapabilities(actuator.manifest, actuator.id)
          .filter((entry) => !targetOp || entry.op === targetOp)
          .filter(
            (entry) =>
              !cliParams.search ||
              `${actuator.manifest.actuator_id} ${entry.op} ${entry.description ?? ''} ${actuator.manifest.description}`
                .toLowerCase()
                .includes(cliParams.search.toLowerCase())
          )
          .map((entry) => {
            const detail = details.find((candidate) => candidate.op === entry.op);
            return {
              op: entry.op,
              ...(entry.description ? { description: entry.description } : {}),
              ...(cliParams.describe !== undefined ? detail : detail ? { kind: detail.kind } : {}),
            };
          });
        return {
          actuator_id: actuator.manifest.actuator_id,
          description: actuator.manifest.description,
          ops,
        };
      })
      .filter((entry) => entry.ops.length > 0);
    if (cliParams.describe !== undefined && records.length === 0) {
      throw new ScriptExitError(
        1,
        `Unknown --op '${targetOp}'. Use --actuator ${targetActuatorId} --list --json.`
      );
    }
    const result = {
      ok: true,
      mode: cliParams.describe !== undefined ? 'describe' : 'list',
      handler_invoked: false,
      actuators: records,
      // --search routes across surfaces: 'I want to X' sees actuator ops,
      // pnpm kyberion commands, and existing pipelines in one answer. Empty
      // arrays mean "searched, nothing here" — the keys are always present.
      ...(cliParams.search !== undefined
        ? {
            commands: searchKyberionCommands(cliParams.search),
            pipelines: searchPipelines(cliParams.search),
          }
        : {}),
    };
    if (!options.json) emit(JSON.stringify(result, null, 2));
    return result;
  }

  // A supplied --actuator that matches nothing must not fall back silently to
  // the wizard or the generic machine-mode message — surface the name.
  if (!selectedActuator && targetActuatorId) {
    const available = actuators.map((a) => a.manifest.actuator_id).join(', ');
    if (machineOutput) {
      rl.close();
      throw new ScriptExitError(
        1,
        `Unknown --actuator '${targetActuatorId}'. Available: ${available}.`
      );
    }
    log(chalk.yellow(`⚠️  Unknown --actuator '${targetActuatorId}'. Pick one from the list.`));
  }

  // 3. Actuator Selection Wizard
  if (!selectedActuator) {
    if (machineOutput) {
      rl.close();
      throw new ScriptExitError(
        1,
        'Machine mode requires --actuator and --op; omit them only for interactive mode.'
      );
    }
    // Interactive prompting needs a terminal — a piped invocation would dump
    // the menu and stall on stdin it cannot read. Name the non-interactive
    // flags instead.
    if ((options.stdinIsTTY ?? process.stdin.isTTY) !== true) {
      rl.close();
      throw new ScriptExitError(
        1,
        'Interactive mode needs a terminal — use --list to discover actuators or pass --actuator <id> --op <op>.'
      );
    }
    log(chalk.white('Available Actuators:'));
    actuators.forEach((act, idx) => {
      log(
        `  ${chalk.bold.cyan(idx + 1)}. ${chalk.bold(act.manifest.actuator_id)} (v${act.manifest.version})`
      );
      log(`     ${chalk.gray(act.manifest.description)}`);
    });

    const choiceStr = await question(chalk.bold.blue('\nSelect an Actuator by number or id: '));
    const idx = parseInt(choiceStr, 10) - 1;
    const pick =
      !isNaN(idx) && idx >= 0 && idx < actuators.length
        ? actuators[idx]
        : actuators.find((a) => a.id === choiceStr || a.manifest.actuator_id === choiceStr);
    if (!pick) {
      logError(chalk.red('\n❌ Invalid selection.'));
      rl.close();
      throw new ScriptExitError(1, 'Invalid actuator selection');
    }
    selectedActuator = pick;
  }

  const manifest = selectedActuator.manifest;
  log(chalk.green(`\n✓ Selected Actuator: ${chalk.bold(manifest.actuator_id)}`));

  // 4. Operation Selection Wizard
  // Manifest is coarse (pipeline-style actuators list only `pipeline`);
  // union with describeOps from the discovery index so single ops work.
  const ops = resolvePlaygroundCapabilities(manifest, selectedActuator.id);
  const opDetails = loadDiscoveryOpDetailsForActuator(manifest.actuator_id, selectedActuator.id);
  let selectedOpObj = ops.find((o) => o.op === targetOp);

  if (!selectedOpObj) {
    if (ops.length === 0) {
      logError(chalk.red(`\n❌ Actuator '${manifest.actuator_id}' defines no capabilities.`));
      rl.close();
      throw new ScriptExitError(1, `Actuator '${manifest.actuator_id}' defines no capabilities`);
    }
    if (machineOutput) {
      rl.close();
      if (!targetOp) {
        throw new ScriptExitError(1, 'Machine mode requires --op for the selected actuator.');
      }
      throw new ScriptExitError(
        1,
        `Unknown --op '${targetOp}' for '${manifest.actuator_id}'. ` +
          `Available: ${ops.map((o) => o.op).join(', ')}. ` +
          `Fine-grained ops come from knowledge/product/orchestration/actuator-op-discovery.json.`
      );
    }

    if ((options.stdinIsTTY ?? process.stdin.isTTY) !== true) {
      rl.close();
      throw new ScriptExitError(
        1,
        `Interactive mode needs a terminal — pass --op explicitly. Available ops: ${ops.map((o) => o.op).join(', ')}.`
      );
    }
    if (targetOp) {
      log(
        chalk.yellow(
          `⚠️  Unknown --op '${targetOp}' for '${manifest.actuator_id}'. Pick one from the list.`
        )
      );
    }
    log(chalk.white('\nAvailable Operations (ops):'));
    ops.forEach((opObj, idx) => {
      const kind = opDetails.find((entry) => entry.op === opObj.op)?.kind;
      const kindTag = kind ? chalk.gray(` [${kind}]`) : '';
      const desc = opObj.description ? ` - ${opObj.description}` : '';
      log(`  ${chalk.bold.cyan(idx + 1)}. ${chalk.bold(opObj.op)}${kindTag}${chalk.gray(desc)}`);
    });

    const choiceStr = await question(chalk.bold.blue('\nSelect an Operation by number or name: '));
    const idx = parseInt(choiceStr, 10) - 1;
    const pick =
      !isNaN(idx) && idx >= 0 && idx < ops.length ? ops[idx] : ops.find((o) => o.op === choiceStr);
    if (!pick) {
      logError(chalk.red('\n❌ Invalid selection.'));
      rl.close();
      throw new ScriptExitError(1, 'Invalid operation selection');
    }
    selectedOpObj = pick;
  }

  const op = selectedOpObj.op;
  const selectedOpDetail = opDetails.find((entry) => entry.op === op);
  log(chalk.green(`✓ Selected Operation: ${chalk.bold(op)}`));

  // 5. Parameter Gathering Wizard
  let paramsObject: Record<string, any> = {};

  // Surface the declared parameter surface before asking for values —
  // otherwise the wizard prompts blind key/value pairs.
  if (!machineOutput && !rawParamsStr) {
    const schema = selectedOpDetail?.input_schema;
    const properties =
      schema?.properties && typeof schema.properties === 'object'
        ? Object.keys(schema.properties as Record<string, unknown>)
        : [];
    const required = Array.isArray(schema?.required)
      ? (schema.required as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    const optional = properties.filter((name) => !required.includes(name));
    const example = selectedOpDetail?.examples?.[0];
    if (required.length > 0 || optional.length > 0 || example !== undefined) {
      log(chalk.white('\nParameters:'));
      if (required.length > 0) log(`  ${chalk.gray('required:')} ${required.join(', ')}`);
      if (optional.length > 0) log(`  ${chalk.gray('optional:')} ${optional.join(', ')}`);
      if (example !== undefined) log(`  ${chalk.gray('example:')} ${JSON.stringify(example)}`);
    }
  }

  if (rawParamsStr) {
    try {
      paramsObject = resolvePlaygroundParamsInput(rawParamsStr);
    } catch (err: any) {
      logError(chalk.red(`\n❌ Failed to load --params: ${err.message}`));
      rl.close();
      throw new ScriptExitError(1, `Failed to load --params: ${err.message}`);
    }
  } else if (!machineOutput) {
    log(chalk.white('\nHow would you like to provide the operation parameters?'));
    log(chalk.cyan('  1. Interactive Wizard (key-value prompting)'));
    log(chalk.cyan('  2. Paste Raw JSON block'));

    const methodChoice = await question(chalk.bold.blue('\nChoose method (1 or 2): '));

    if (methodChoice === '2') {
      log(
        chalk.yellow(
          '\nPaste the full JSON value for "params" (e.g. {"channel": "slack", "text": "hello"}), or @path to load a file:'
        )
      );
      const jsonStr = await question('> ');
      try {
        paramsObject = resolvePlaygroundParamsInput(jsonStr);
      } catch (err: any) {
        logError(chalk.red(`❌ Invalid params input: ${err.message}`));
        rl.close();
        throw new ScriptExitError(1, `Invalid params input: ${err.message}`);
      }
    } else {
      log(chalk.yellow('\nEnter parameter key-value pairs one by one. Leave key empty to finish.'));
      while (true) {
        const key = await question(chalk.bold.magenta('\nParameter Key: '));
        if (!key) break;
        const valStr = await question(chalk.bold.blue(`Value for '${key}': `));
        paramsObject[key] = tryCoerceValue(valStr);
      }
    }
  }

  // 6. Construct Payload
  // Include both 'op' and 'action' for seamless compatibility across different actuator conventions.
  // Discovery-only ops on actuators that accept `pipeline` are wrapped into
  // the same one-step pipeline ADF the runtime executes, so playground
  // try-out matches production. Actuators without a `pipeline` entry
  // (agent/secret/…) dispatch single actions directly and stay bare.
  const isManifestOp = (manifest.capabilities || []).some((entry) => entry.op === op);
  const detail = selectedOpDetail;
  const discoveryKind = detail?.kind ?? null;
  const isPipelineWrapped =
    !isManifestOp && discoveryKind !== null && actuatorAcceptsPipeline(manifest);
  const useFlatParams =
    !isPipelineWrapped && isManifestOp && contractSchemaUsesFlatParams(manifest.contract_schema);
  const payload = isPipelineWrapped
    ? buildPipelineWrappedPayload(op, paramsObject, discoveryKind as string)
    : buildPlaygroundPayload(op, paramsObject, useFlatParams);
  const resolvedKind =
    (discoveryKind as ActuatorPipelineStepType | null) ?? resolveCliActionKind(payload);
  const plan = evaluatePlaygroundDryRun({
    actuatorId: manifest.actuator_id,
    operation: op,
    payload,
    inputSchema: detail?.input_schema,
    params: paramsObject,
    kind: discoveryKind ?? undefined,
    contractSchemaPath: isManifestOp ? manifest.contract_schema : undefined,
    mode: options.check === true ? 'check' : 'dry-run',
  });
  // `--record` only records live runs — when check/dry-run is requested the
  // flag is parsed but produces no session entry. Say so instead of dropping
  // it silently, so an agent assembling a session knows why nothing appended.
  const recordSkipNote =
    cliParams.record !== undefined && (options.check === true || options.dryRun === true)
      ? `--record '${cliParams.record}' ignored: ${options.check === true ? '--check' : '--dry-run'} runs are not recorded.`
      : undefined;
  if (plan.ok === false) {
    rl.close();
    const describeHint = `Use --actuator ${manifest.actuator_id} --op ${op} --describe --json.`;
    if (options.check || options.dryRun) {
      return {
        ...plan,
        ...(plan.error ? { error: `${plan.error} ${describeHint}` } : {}),
        ...(recordSkipNote ? { record_skipped: recordSkipNote } : {}),
        handler_invoked: false,
      };
    }
    throw new ScriptExitError(
      1,
      `Invalid parameters for ${manifest.actuator_id}:${op}: ${plan.error}. ${describeHint}`
    );
  }
  if (isPipelineWrapped && !machineOutput) {
    log(
      chalk.gray(
        `  Wrapped '${op}' into a one-step ${manifest.actuator_id} pipeline (same shape as ADF).`
      )
    );
  }

  try {
    assertPlaygroundSecretMutationAllowed({
      actuatorId: manifest.actuator_id,
      operation: op,
      params: paramsObject,
      dryRun: options.dryRun,
      check: options.check,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logError(chalk.red(`\n❌ ${message}`));
    rl.close();
    throw new ScriptExitError(1, message);
  }

  if (options.check === true || options.dryRun === true) {
    // Fine-grained params use their authored schema; the manifest schema
    // validates only operations declared at the CLI boundary.
    // `--check` is schema/plan only. Apply/transform/control `--dry-run` also
    // stay validate-only. Capture `--dry-run` falls through and invokes the
    // compiled actuator with `--dry-run` so the capture handler actually runs.
    if (options.check === true || plan.ok === false || plan.handler === 'skipped') {
      rl.close();
      return {
        ...plan,
        ...(recordSkipNote ? { record_skipped: recordSkipNote } : {}),
        handler_invoked: false,
      };
    }
  }

  // 7–9. Write the live payload, find the executable, invoke the actuator, and
  // optionally record — all under the tenant scratch role when needed so the
  // child inherits MISSION_ROLE via buildSafeExecEnv.
  const scratch = resolvePlaygroundScratchLocation(options.scratchDir);
  return await withPlaygroundScratchRole(scratch, async () => {
    const tempDir = scratch.absolutePath;
    const tempPath = assertSafeRepositoryPath(
      path.join(tempDir, `input-${manifest.actuator_id}-${Date.now()}.json`),
      { allowMissingLeaf: true }
    );

    log(chalk.white(`\nWriting payload to temporary file: ${chalk.bold(tempPath)}...`));
    safeWriteFile(tempPath, JSON.stringify(payload, null, 2), { mkdir: true });

    // 8. Find executable path
    // Standard compile target paths
    const distDir = pathResolver.rootResolve('dist/libs/actuators');
    const execPath1 = assertSafeRepositoryPath(
      path.join(distDir, manifest.actuator_id, 'src/index.js'),
      { allowMissingLeaf: true }
    );
    const execPath2 = assertSafeRepositoryPath(
      path.join(distDir, manifest.actuator_id, 'index.js'),
      {
        allowMissingLeaf: true,
      }
    );

    let execPath = options.resolveExecutable?.(manifest.actuator_id) ?? '';
    if (!execPath && safeExistsSync(execPath1)) {
      execPath = execPath1;
    } else if (!execPath && safeExistsSync(execPath2)) {
      execPath = execPath2;
    } else if (!execPath) {
      log(
        chalk.yellow(
          `\n⚠️  Could not find compiled JavaScript under dist/libs/actuators/${manifest.actuator_id}.`
        )
      );
      log(chalk.white('Attempting to compile actuators monorepo-wide first...'));
      try {
        safeExec('pnpm', ['run', 'build:actuators'], { cwd: pathResolver.rootDir() });
        if (safeExistsSync(execPath1)) {
          execPath = execPath1;
        } else if (safeExistsSync(execPath2)) {
          execPath = execPath2;
        }
      } catch (err: any) {
        logError(chalk.red(`❌ Compilation failed: ${err.message}`));
      }
    }

    if (!execPath) {
      logError(
        chalk.red(`\n❌ Executable not found. Make sure the actuator is built successfully.`)
      );
      rl.close();
      throw new ScriptExitError(1, 'Actuator executable not found');
    }

    // 9. Execute Actuator (capture `--dry-run` still invokes the handler)
    const extraArgs = options.dryRun === true ? ['--dry-run'] : [];
    const executeActuator = options.executeActuator ?? defaultExecuteActuator;
    log(chalk.bold.yellow(`\n⚡ Executing [${manifest.actuator_id}] with command:`));
    log(
      chalk.gray(
        `node ${execPath} --input ${tempPath}${extraArgs.length ? ` ${extraArgs.join(' ')}` : ''}\n`
      )
    );

    try {
      const stdout = executeActuator({ execPath, inputPath: tempPath, extraArgs });
      log(chalk.bold.green('🎉 Execution completed successfully! Result output:'));
      log(chalk.white(stdout.trim()));
      let recorded: Record<string, unknown> | undefined;
      if (cliParams.record !== undefined && options.dryRun !== true) {
        // --drop-last with a run replaces the previous step only on success —
        // a failing replacement never loses the recorded original.
        if (cliParams['drop-last'] !== undefined) {
          try {
            dropLastPlaygroundStep(cliParams.record, options.scratchDir);
          } catch {
            // Empty session: nothing to replace — record normally.
          }
        }
        const sessionFile = recordPlaygroundStep(
          cliParams.record,
          {
            actuator_id: manifest.actuator_id,
            domain: resolveActuatorDomain(manifest.actuator_id),
            op,
            kind: resolvedKind,
            params: paramsObject,
          },
          options.scratchDir
        );
        recorded = { session: cliParams.record, steps: sessionFile.steps.length };
        log(
          chalk.gray(
            `  Recorded step ${sessionFile.steps.length} into session '${cliParams.record}'. ` +
              `Export with: pnpm playground -- --emit-adf ${cliParams.record}`
          )
        );
      }
      rl.close();
      return {
        ok: true,
        mode: options.dryRun === true ? 'dry-run' : 'execute',
        actuator_id: manifest.actuator_id,
        operation: op,
        kind: resolvedKind,
        dry_run: options.dryRun === true,
        handler: resolvedKind,
        handler_invoked: true,
        input_path: tempPath,
        executable_path: execPath,
        stdout: stdout.trim(),
        ...(recorded ? { recorded } : {}),
        ...(recordSkipNote ? { record_skipped: recordSkipNote } : {}),
      };
    } catch (err: any) {
      const stdoutText = err.stdout ? String(err.stdout).trim() : '';
      const stderrText = err.stderr ? String(err.stderr).trim() : '';
      const allText = `${err.message ?? ''}\n${stdoutText}\n${stderrText}`;
      const primary = extractPlaygroundPrimaryError(allText) || String(err.message);
      const isApprovalBoundary = APPROVAL_BOUNDARY_ERROR.test(allText);
      logError(chalk.bold.red('\n❌ Execution error encountered:'));
      logError(chalk.red(primary));
      if (isApprovalBoundary) {
        // The child's stderr and the exec error message both repeat this same
        // diagnostic several times — show it once; --json carries full output.
        logError(
          chalk.gray('  (full child stdout/stderr available in the result fields or with --json)')
        );
      } else {
        if (stdoutText) {
          logError(chalk.yellow('\nStdout:'));
          logError(chalk.white(dedupePlaygroundOutput(stdoutText)));
        }
        if (stderrText) {
          logError(chalk.yellow('\nStderr:'));
          logError(chalk.red(dedupePlaygroundOutput(stderrText)));
        }
      }
      // An approval-boundary stop is not a broken step — under --record it is
      // captured as gated so an egress ADF can still be assembled and sent
      // through project-trust. The marker keeps "never executed" honest.
      let gatedRecorded: Record<string, unknown> | undefined;
      if (
        cliParams.record !== undefined &&
        options.dryRun !== true &&
        APPROVAL_BOUNDARY_ERROR.test(allText)
      ) {
        const sessionFile = recordPlaygroundStep(
          cliParams.record,
          {
            actuator_id: manifest.actuator_id,
            domain: resolveActuatorDomain(manifest.actuator_id),
            op,
            kind: resolvedKind,
            params: paramsObject,
            gated: true,
          },
          options.scratchDir
        );
        gatedRecorded = { session: cliParams.record, steps: sessionFile.steps.length };
        log(
          chalk.gray(
            `  Recorded gated step ${sessionFile.steps.length} into session '${cliParams.record}' (stopped at the approval boundary — never executed). ` +
              `Assemble the ADF with: pnpm playground -- --emit-adf ${cliParams.record} --request-trust`
          )
        );
      }
      // A failed live run records nothing — say so. Gated steps record
      // because they carry intent; a proven-broken step would only pollute
      // an --emit-adf draft, so the honest shape is the skip note (R4's
      // contract extended past check/dry-run to live failures).
      const failedRunSkipNote =
        recordSkipNote === undefined &&
        gatedRecorded === undefined &&
        cliParams.record !== undefined &&
        options.dryRun !== true
          ? `--record '${cliParams.record}' ignored: failed runs are not recorded.`
          : undefined;
      rl.close();
      return {
        ok: false,
        mode: options.dryRun === true ? 'dry-run' : 'execute',
        actuator_id: manifest.actuator_id,
        operation: op,
        handler_invoked: true,
        error: primary,
        ...(gatedRecorded ? { recorded: gatedRecorded, gated: true } : {}),
        ...((recordSkipNote ?? failedRunSkipNote)
          ? { record_skipped: (recordSkipNote ?? failedRunSkipNote) as string }
          : {}),
        ...(stdoutText ? { stdout: stdoutText } : {}),
        ...(stderrText ? { stderr: stderrText } : {}),
      };
    }
  });
}

const script = defineScript({
  name: 'actuator:playground',
  flags: ['json', 'dry-run', 'check', 'quiet'],
  run: ({ argv, dryRun, check, json, quiet, print, printResult }) =>
    runPlayground(stripSharedScriptFlags(argv), { dryRun, check, json, quiet, print }).then(
      (result) => {
        // quiet suppresses narration, not the answer — a run whose result
        // prints nowhere leaves 'did it work?' answerable only by exit code,
        // whichever mode produced the result.
        if (result && (json || dryRun || check || quiet))
          (quiet ? (printResult ?? print) : print)(result);
        if (result?.ok === false)
          throw new ScriptExitError(
            1,
            String(result.error || 'Actuator operation failed'),
            json || dryRun || check
          );
        return result;
      }
    ),
});
if (
  isDirectScript(import.meta.url, 'actuator_playground.ts') ||
  isDirectScript(import.meta.url, 'actuator_playground.js')
) {
  void script();
}
