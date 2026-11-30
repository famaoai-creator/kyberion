/**
 * Raw-fetch boundary: every outbound HTTP call must either ride inside
 * `runExternalOperation` / `secureFetch` (receipt, egress scope, policy) or
 * live in a file declared by the fetch-boundary allowlist.
 *
 * A file may call `fetch(` or bind the global (`= fetch`, `= globalThis.fetch`)
 * only when it IS the transport — a provider backend, a satellite's
 * platform-API client, a localhost bridge, an operator-configured endpoint —
 * or the boundary harness itself, and that use is declared in
 * `knowledge/product/governance/fetch-boundary-allowlist.json` with the
 * reason class. Undeclared raw fetches fail the gate; allowlist entries
 * naming a file that no longer touches the global are stale and also fail,
 * so the list stays a live census rather than a grandfathered set.
 */
import * as path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import { readTextFile } from '@agent/core/foundation';
import { safeExistsSync, safeLstat, safeReaddir } from '@agent/core/secure-io';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';
import { readSafeJsonFile } from '../lib/json-input.js';

/**
 * The census covers every tracked source tree — new roots inherit the gate
 * automatically. Excluded are runtime/data locations (gitignored state under
 * `active/`, `work/`, `customer/`, `projects/`, evidence and test scratch),
 * dead code (`retired/` — reviving means moving it back into a live root
 * where the gate applies), and the protected data locations the path guard
 * would refuse anyway (`vault/`, the confidential/personal knowledge tiers).
 */
const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'tmp',
  'temp_ppt',
  'cache',
  'outputs',
  'archive',
  '__pycache__',
  'coverage',
  'src-tmp',
]);
const EXCLUDED_PATHS = new Set([
  'active',
  'work',
  'customer',
  'projects',
  'evidence',
  'retired',
  'knowledge/personal',
  'knowledge/confidential',
  'vault',
  'tests/_tmp',
  'tests/_tmp_integration',
]);
const ALLOWLIST_PATH = 'knowledge/product/governance/fetch-boundary-allowlist.json';

/**
 * A raw `fetch` call token, excluding member/inherited calls (`foo.fetch(`,
 * `secureFetch(`, `unfetch(`…). No `g` flag — `.test()` must stay
 * lastIndex-stateless across files.
 */
const RAW_FETCH_CALL = /(?<![\w$.])fetch\s*\(|globalThis\.fetch\s*\(|global\.fetch\s*\(/u;

/**
 * A binding of the global `fetch` into an alias (`= fetch`, `= globalThis.fetch`)
 * — files that inject the global this way still make unmediated calls through
 * the alias and belong in the census. `==`/`===`/`=>`/`.fetch` do not match.
 */
const BOUND_FETCH = /(?<![\w$.=!<>])=\s*(?:globalThis\.|global\.)?fetch(?![\w$])/u;

const REASON_CLASSES = new Set([
  /** Provider API backend — the transport the egress layer governs. */
  'provider-transport',
  /** Satellite bridge → its platform API. */
  'channel-transport',
  /** Loopback service or local runtime bridge. */
  'local-runtime',
  /** Operator/tenant-configured endpoint (audit forwarder, OTLP, peer URL). */
  'configured-endpoint',
  /** The declared operation's purpose is the request itself (network ops). */
  'operation-target',
  /** User-initiated external flow (OAuth device/browser flow). */
  'external-flow',
  /** Check/smoke script probing a local surface. */
  'check-probe',
  /** Installs/inspects the fetch boundary itself rather than calling through it. */
  'boundary-harness',
  /**
   * Browser-executed module on a presence display — fetches target the
   * surface's own API origin, outside the process egress boundary.
   */
  'client-surface',
]);

interface AllowlistEntry {
  file: string;
  reason: string;
  note?: string;
}

/**
 * Removes comments and string-literal text so only call tokens remain —
 * `fetch (` inside a help string must not trip the gate, while a real call
 * inside a template interpolation (`${fetch(url)}`) still must. Interpolation
 * contents are emitted but their own nested strings/templates/comments are
 * stripped recursively, so a `}` inside a literal cannot corrupt the scan.
 */
function stripCommentsAndStrings(source: string): string {
  const n = source.length;
  let out = '';
  let i = 0;

  const skipLineComment = () => {
    while (i < n && source[i] !== '\n') i++;
  };
  const skipBlockComment = () => {
    i += 2;
    while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
    i += 2;
  };
  const skipString = (quote: string) => {
    i++;
    while (i < n && source[i] !== quote) i += source[i] === '\\' ? 2 : 1;
    i++;
  };
  /**
   * A `/` opens a regex literal unless the last emitted token is an operand
   * (identifier/number/`)`/`]`) or a keyword that takes an operand — the
   * standard regex-vs-division heuristic. `/'/gu` must not open a "string".
   */
  const REGEX_POSITION_KEYWORDS = new Set([
    'return',
    'typeof',
    'case',
    'in',
    'of',
    'new',
    'delete',
    'void',
    'throw',
    'instanceof',
    'yield',
    'await',
    'else',
    'do',
  ]);
  const regexAllowedHere = (): boolean => {
    const prev = out.replace(/\s+$/u, '');
    const last = prev.at(-1);
    if (last === undefined) return true;
    if (/[\w$)\]]/u.test(last)) {
      const word = prev.match(/[\w$]+$/u)?.[0];
      return word !== undefined && REGEX_POSITION_KEYWORDS.has(word);
    }
    return true;
  };
  const skipRegexLiteral = () => {
    i++;
    let inClass = false;
    while (i < n) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        i++;
        break;
      } else if (c === '\n') break;
      i++;
    }
    while (i < n && /[a-z]/iu.test(source[i])) i++;
  };
  /** Emits interpolation contents until the matching `}` (depth starts at 1). */
  const emitInterpolation = (): void => {
    let depth = 1;
    while (i < n && depth > 0) {
      const c = source[i];
      const next = source[i + 1];
      if (c === '/' && next === '/') {
        skipLineComment();
        continue;
      }
      if (c === '/' && next === '*') {
        skipBlockComment();
        continue;
      }
      if (c === '/' && regexAllowedHere()) {
        skipRegexLiteral();
        continue;
      }
      if (c === "'" || c === '"') {
        skipString(c);
        continue;
      }
      if (c === '`') {
        skipTemplate();
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      out += c;
      i++;
    }
  };
  const skipTemplate = (): void => {
    i++;
    while (i < n && source[i] !== '`') {
      if (source[i] === '\\') {
        i += 2;
        continue;
      }
      if (source[i] === '$' && source[i + 1] === '{') {
        out += '${';
        i += 2;
        emitInterpolation();
        continue;
      }
      i++;
    }
    i++;
  };

  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      skipLineComment();
      continue;
    }
    if (c === '/' && next === '*') {
      skipBlockComment();
      continue;
    }
    if (c === '/' && regexAllowedHere()) {
      skipRegexLiteral();
      continue;
    }
    if (c === "'" || c === '"') {
      skipString(c);
      continue;
    }
    if (c === '`') {
      skipTemplate();
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function collectTypeScriptFiles(root: string, base: string): string[] {
  const out: string[] = [];
  if (!safeExistsSync(base)) return out;
  for (const name of safeReaddir(base)) {
    const full = path.join(base, name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    // Exclusions run before lstat: denied tiers (knowledge/confidential)
    // and runtime trees must never be touched, let alone scanned.
    if (name.startsWith('.') || EXCLUDED_DIR_NAMES.has(name) || EXCLUDED_PATHS.has(rel)) {
      continue;
    }
    const stat = safeLstat(full);
    if (stat.isDirectory()) {
      out.push(...collectTypeScriptFiles(root, full));
    } else if (
      stat.isFile() &&
      /\.tsx?$/u.test(name) &&
      !name.endsWith('.d.ts') &&
      !name.endsWith('.test.ts') &&
      !name.endsWith('.test.tsx')
    ) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return out;
}

/** Whether `source` (comments/strings stripped) uses the global fetch transport. */
export function hasRawFetchCall(source: string): boolean {
  const code = stripCommentsAndStrings(source);
  return RAW_FETCH_CALL.test(code) || BOUND_FETCH.test(code);
}

/** Repo-relative files with raw fetch calls. Test seam accepts a file reader. */
export function filesWithRawFetch(
  rootDir: string = pathResolver.rootDir(),
  readFile: (p: string) => string = (p) => readTextFile(p)
): string[] {
  const hits: string[] = [];
  for (const rel of collectTypeScriptFiles(rootDir, rootDir)) {
    const abs = path.join(rootDir, rel);
    if (!safeLstat(abs).isFile()) continue;
    if (hasRawFetchCall(readFile(abs))) hits.push(rel);
  }
  return hits.sort();
}

export function loadFetchBoundaryAllowlist(rootDir = pathResolver.rootDir()): AllowlistEntry[] {
  const abs = path.join(rootDir, ALLOWLIST_PATH);
  if (!safeExistsSync(abs) || !safeLstat(abs).isFile()) {
    throw new Error(`${ALLOWLIST_PATH} must be a regular file`);
  }
  const doc = readSafeJsonFile<{ entries?: AllowlistEntry[] }>(abs, ALLOWLIST_PATH);
  return doc.entries ?? [];
}

export function checkFetchBoundary(rootDir = pathResolver.rootDir()): string[] {
  const failures: string[] = [];
  const hits = new Set(filesWithRawFetch(rootDir));
  const declared = new Set<string>();
  for (const entry of loadFetchBoundaryAllowlist(rootDir)) {
    if (declared.has(entry.file)) failures.push(`${entry.file}: duplicate allowlist entry`);
    declared.add(entry.file);
    if (!REASON_CLASSES.has(entry.reason)) {
      failures.push(`${entry.file}: unknown reason '${entry.reason}'`);
    }
    if (!hits.has(entry.file)) {
      failures.push(`${entry.file}: allowlist entry is stale — no raw fetch call remains`);
    }
  }
  for (const file of hits) {
    if (!declared.has(file)) {
      failures.push(
        `${file}: undeclared raw fetch call — route through secureFetch/runExternalOperation or declare the transport in ${ALLOWLIST_PATH}`
      );
    }
  }
  return failures;
}

export const runCheckFetchBoundary = defineScript({
  name: 'check:fetch-boundary',
  flags: [],
  run(context) {
    const failures = checkFetchBoundary();
    if (failures.length) {
      throw new ScriptExitError(
        1,
        ['fetch boundary check failed', ...failures.map((f) => `- ${f}`)].join('\n')
      );
    }
    const count = loadFetchBoundaryAllowlist().length;
    context.print(`[check:fetch-boundary] OK (${count} declared transports)`);
    return { failures, declared: count };
  },
});

if (
  isDirectScript(import.meta.url, 'check_fetch_boundary.ts') ||
  isDirectScript(import.meta.url, 'check_fetch_boundary.js')
)
  void runCheckFetchBoundary();
