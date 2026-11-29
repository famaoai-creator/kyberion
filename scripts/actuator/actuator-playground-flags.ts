import { ScriptExitError } from '../lib/harness.js';
import { editDistance } from '../lib/cli/cli-help.js';
import { suggestClosestStrings } from '@agent/core/pipeline/op-suggestions';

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

export function closestPlaygroundFlag(flag: string): string | undefined {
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

export function throwInertFlagCombo(verb: string, inert: readonly string[]): never {
  throw new ScriptExitError(
    1,
    `${inert.join(', ')} ${inert.length === 1 ? 'has' : 'have'} no effect with ${verb} — remove ${inert.length === 1 ? 'it' : 'them'} or choose a single verb.`
  );
}
