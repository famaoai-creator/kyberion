#!/usr/bin/env node
/** Stable hook bootstrap: build cleanup may remove dist/ between hook events.
 * Keep this dependency-free so policy failures can still return a native deny.
 *
 * When the built runtime is missing the hook stays fail-closed: every shell
 * event is denied except a minimal set of exact-shape bootstrap commands, so
 * the agent can rebuild dist/ itself instead of deadlocking. File-mutation
 * tools stay allowed: a dirty tree that fails to compile can only be repaired
 * by editing, never by building — denying edits is the deadlock itself
 * (see docs/developer/CLOUD_AGENT_ENVIRONMENT.md).
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const PROVIDERS = {
  codex: ['codex/codex_cli_hook.js', 'runCodexCliHook'],
  claude: ['claude/claude_code_hook.js', 'claudeCodeHook'],
  gemini: ['gemini_cli_hook.js', 'runGeminiCliHook'],
  cursor: ['cursor/cursor_hook.js', 'cursorHook'],
};

const UNAVAILABLE = 'Kyberion hook runtime unavailable; wait for pnpm build to finish, then retry.';
const BOOTSTRAP_HINT =
  ' To bootstrap, run `pnpm install --prefer-offline`, then `pnpm build`, as separate Bash ' +
  'commands (cloud sessions: `bash .claude/hooks/session-start.sh`). Until dist/ exists, file ' +
  'edits, these exact bootstrap commands, and bounded git ' +
  'status/log/fetch/switch/diff/restore/stash are allowed.';

/** Largest hook payload we parse in the fallback path; anything bigger is denied. */
const MAX_PAYLOAD_BYTES = 64 * 1024;

/**
 * Claude Code `PostToolUse` for the Read tool (memory `opened`, see
 * host-session-lessons.ts). It runs on every Read, so it returns before
 * importing dist/ unless the read file is Markdown under a `knowledge/`
 * directory: the cost of a non-knowledge Read is node start-up only.
 */
const READ_EVENT = 'PostToolUseRead';
/** The Read payload carries the file text; a bigger one is skipped (fail open). */
const MAX_READ_PAYLOAD_BYTES = 8 * 1024 * 1024;

/**
 * The parsed Read payload when its `tool_input.file_path` is a `.md` file
 * whose path contains `knowledge/` (either separator, any case); else null.
 */
export function knowledgeReadPayload(raw) {
  if (typeof raw !== 'string') return null;
  // Claude Code sends tool_input before tool_response (the file's content), so
  // a non-knowledge Read is answered from the path alone, without parsing.
  const probed = probeToolInputFilePath(raw);
  if (
    probed !== undefined ? !isKnowledgeMarkdown(probed) : !raw.toLowerCase().includes('knowledge')
  )
    return null;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  return isKnowledgeMarkdown(payload?.tool_input?.file_path) ? payload : null;
}

function isKnowledgeMarkdown(filePath) {
  if (typeof filePath !== 'string') return false;
  const normalized = filePath.replaceAll('\\', '/').toLowerCase();
  return normalized.endsWith('.md') && normalized.includes('knowledge/');
}

/** How far into the payload the probe looks for `tool_input` and its path. */
const PROBE_CHARS = 4096;
const PROBE_KEY = '"tool_input"';
const PROBE_PATH_KEY = '"file_path"';

/**
 * `tool_input.file_path` read from the payload text without parsing all of
 * it, when the payload is laid out as Claude Code sends it (`tool_input` near
 * the start, `file_path` its first key); undefined otherwise. Linear scan, no
 * regex. It only ever rules a payload out: a kept payload is parsed in full.
 */
function probeToolInputFilePath(raw) {
  const key = raw.indexOf(PROBE_KEY);
  if (key < 0 || key > PROBE_CHARS) return undefined;
  let i = key + PROBE_KEY.length;
  while (i < raw.length && ' \t\r\n:{'.includes(raw[i])) i += 1;
  if (!raw.startsWith(PROBE_PATH_KEY, i)) return undefined;
  i += PROBE_PATH_KEY.length;
  while (i < raw.length && ' \t\r\n:'.includes(raw[i])) i += 1;
  if (raw[i] !== '"') return undefined;
  const start = i;
  for (i += 1; i < raw.length && i - start < PROBE_CHARS; i += 1) {
    if (raw[i] === '\\') {
      i += 1;
      continue;
    }
    if (raw[i] !== '"') continue;
    try {
      const value = JSON.parse(raw.slice(start, i + 1));
      return typeof value === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// Plain words only: no quotes, globs, `$`, `;`, `&`, `|`, backticks, redirects,
// parentheses, backslashes, carets or newlines can survive this, so nothing can
// be chained. `~` is not a shell metachar and stays for HEAD~N revision forms.
const SAFE_COMMAND = /^[A-Za-z0-9_@./=+~-]+(?: [A-Za-z0-9_@./=+~-]+)*$/;
// A git ref / remote name: never an option (leading `-`), never a refspec (`:`)
// or a path-like `.`/`..`. `~` suffixes bound history walks (HEAD~2).
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/~-]*$/;
const isRef = (token) => GIT_REF.test(token) && !token.includes('..');
// The bare worktree path for `diff`/`restore` recovery; `..` stays denied.
const isPathToken = (token) => token === '.' || isRef(token);

/** Every token may appear at most once and must come from `allowed`. */
function onlyFlags(tokens, allowed) {
  return new Set(tokens).size === tokens.length && tokens.every((t) => allowed.includes(t));
}

/**
 * File-mutation tools across providers. These stay allowed while dist/ is
 * missing: the hook registrations already scope the events to exactly this
 * set, and editing is the only way to repair a tree that fails to compile.
 */
const FILE_MUTATION_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'write',
  'edit',
  'apply_patch',
  'notebook_edit',
  'write_file',
  'replace',
]);

function toolNameFromPayload(raw) {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_PAYLOAD_BYTES) return null;
  try {
    const payload = JSON.parse(raw);
    const tool = payload?.tool_name;
    return typeof tool === 'string' ? tool : null;
  } catch {
    return null;
  }
}

function isAllowedGit(args) {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'status':
      return onlyFlags(rest, ['-s', '--short', '-b', '--branch', '-sb', '--porcelain']);
    case 'log': {
      const flags = rest.filter((t) => t.startsWith('-'));
      const refs = rest.filter((t) => !t.startsWith('-'));
      return (
        refs.length <= 1 &&
        refs.every(isRef) &&
        new Set(flags).size === flags.length &&
        flags.every((t) => t === '--oneline' || /^-[1-9][0-9]{0,3}$/.test(t))
      );
    }
    case 'fetch': {
      const opts = rest[0] === '--prune' || rest[0] === '--quiet' ? rest.slice(1) : rest;
      return opts.length <= 2 && opts.every(isRef);
    }
    case 'switch':
      // `git switch <branch>` or `git switch -c <new> [<start>]`; switch never takes paths.
      if (rest[0] === '-c')
        return rest.length >= 2 && rest.length <= 3 && rest.slice(1).every(isRef);
      return rest.length === 1 && isRef(rest[0]);
    case 'checkout':
      // Only the branch-creating form: bare `git checkout <x>` can restore a file
      // over uncommitted work when <x> names a path, so it stays denied.
      return rest[0] === '-b' && rest.length >= 2 && rest.length <= 3 && rest.slice(1).every(isRef);
    case 'diff': {
      // Read-only: bounded refs, paths, and comparison flags only.
      const flags = [
        '--cached',
        '--staged',
        '--stat',
        '--name-only',
        '--name-status',
        '--shortstat',
        '--',
      ];
      return rest.length <= 16 && rest.every((t) => flags.includes(t) || isPathToken(t));
    }
    case 'restore': {
      // Recovery verb: restores index/worktree files so a broken dirty tree can
      // be rolled back before rebuilding. Bounded to refs, paths, and flags.
      const flags = ['--staged', '-S', '--worktree', '-W', '--'];
      return (
        rest.length >= 1 &&
        rest.length <= 32 &&
        rest.every(
          (t) =>
            flags.includes(t) ||
            isPathToken(t) ||
            (t.startsWith('--source=') && isRef(t.slice('--source='.length)))
        )
      );
    }
    case 'stash': {
      // save -> rebuild clean -> pop is the recovery loop. drop/clear stay denied.
      const verbs = ['push', 'pop', 'apply', 'list', 'show'];
      const flags = ['-q', '--quiet', '-u', '--include-untracked'];
      const tokens = [...rest];
      if (tokens[0] && verbs.includes(tokens[0])) tokens.shift();
      let expectsMessage = false;
      for (const token of tokens) {
        if (expectsMessage) {
          expectsMessage = false;
          continue;
        }
        if (token === '-m') {
          expectsMessage = true;
          continue;
        }
        if (!flags.includes(token)) return false;
      }
      return !expectsMessage;
    }
    default:
      return false;
  }
}

/**
 * True only for the exact-shape bootstrap commands that rebuild the runtime.
 * Exported for tests; keep this list minimal — it is a governance bypass.
 */
export function isBootstrapCommand(command) {
  if (typeof command !== 'string') return false;
  const normalized = command.trim().replace(/[ \t]+/g, ' ');
  if (!normalized || !SAFE_COMMAND.test(normalized)) return false;
  const [bin, ...args] = normalized.split(' ');
  if (bin === 'pnpm') {
    if (args[0] === 'install') {
      return onlyFlags(args.slice(1), ['--frozen-lockfile', '--prefer-offline']);
    }
    const shape = args.join(' ');
    return shape === 'build' || shape === '--filter @agent/core build';
  }
  if (bin === 'bash') return args.length === 1 && args[0] === '.claude/hooks/session-start.sh';
  if (bin === 'git') return isAllowedGit(args);
  return false;
}

/** Claude shell payload: `{ tool_name: 'Bash', tool_input: { command } }`. */
export function bootstrapCommandFromPayload(raw) {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_PAYLOAD_BYTES) return null;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const tool = payload.tool_name;
  if (tool !== undefined && tool !== 'Bash' && tool !== 'exec') return null;
  const command = payload.tool_input?.command;
  return isBootstrapCommand(command) ? command.trim() : null;
}

async function readProcessStdin(maxBytes = MAX_PAYLOAD_BYTES) {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxBytes) return '';
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runProviderHook(provider, event, options = {}) {
  const config = PROVIDERS[provider];
  if (!config || !event)
    throw new Error('Usage: provider_hook_entry.mjs <codex|claude|gemini|cursor> <event>');
  const load = options.load ?? ((url) => import(url));
  const stdout = options.stdout ?? ((text) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text) => process.stderr.write(text));
  const readInput = options.readInput ?? readProcessStdin;
  if (provider === 'claude' && event === READ_EVENT) {
    let raw = '';
    try {
      raw = await readInput(MAX_READ_PAYLOAD_BYTES);
    } catch {
      raw = '';
    }
    const payload = knowledgeReadPayload(raw);
    if (!payload) return;
    try {
      const module = await load(new URL(`../dist/scripts/${config[0]}`, import.meta.url).href);
      if (typeof module.recordClaudeKnowledgeRead === 'function')
        await module.recordClaudeKnowledgeRead(payload);
    } catch {
      // `opened` is a count, never a gate: a Read is never blocked or delayed by it.
    }
    return;
  }
  let run;
  try {
    const module = await load(new URL(`../dist/scripts/${config[0]}`, import.meta.url).href);
    run = module[config[1]];
    if (typeof run !== 'function') throw new Error('hook runner unavailable');
  } catch {
    const prefix = `[provider-hook:${provider}/${event}]`;
    const payloadEvent =
      (provider === 'claude' && ['PreToolUse', 'PreToolUseShellDeny'].includes(event)) ||
      (provider === 'gemini' && event === 'BeforeTool');
    let raw = '';
    if (payloadEvent) {
      try {
        raw = await readInput();
      } catch {
        raw = '';
      }
    }
    if (provider === 'claude' && event === 'PreToolUseShellDeny') {
      const command = bootstrapCommandFromPayload(raw);
      if (command) {
        // No decision: the normal permission flow applies to the bootstrap command.
        stderr(`${prefix} ${UNAVAILABLE} Allowing bootstrap command: ${command}\n`);
        return;
      }
    }
    if (
      ((provider === 'claude' && event === 'PreToolUse') ||
        (provider === 'gemini' && event === 'BeforeTool')) &&
      FILE_MUTATION_TOOLS.has(toolNameFromPayload(raw) ?? '')
    ) {
      // No decision: editing is how a tree that fails to compile gets repaired.
      stderr(`${prefix} ${UNAVAILABLE} Allowing file edit while dist/ is missing\n`);
      return;
    }
    stderr(`${prefix} ${UNAVAILABLE}\n`);
    if (provider === 'cursor' && event === 'beforeShellExecution') {
      // The registration's matcher admits only approval decisions: never run one unchecked.
      stdout(
        JSON.stringify({
          permission: 'deny',
          user_message: UNAVAILABLE,
          agent_message: UNAVAILABLE + BOOTSTRAP_HINT,
        })
      );
    } else if (provider === 'claude' && ['PreToolUse', 'PreToolUseShellDeny'].includes(event)) {
      stdout(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: UNAVAILABLE + BOOTSTRAP_HINT,
          },
        })
      );
    } else if (provider === 'gemini' && event === 'BeforeTool') {
      stdout(JSON.stringify({ decision: 'deny', reason: UNAVAILABLE + BOOTSTRAP_HINT }));
    }
    return;
  }
  // The established runner owns runtime failures and exit status. Do not append
  // bootstrap output after it has already written a native protocol response.
  await run([event]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runProviderHook(...process.argv.slice(2));
}
