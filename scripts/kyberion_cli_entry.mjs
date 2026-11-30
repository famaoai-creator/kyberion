#!/usr/bin/env node
/**
 * CLI entry that prefers the compiled kyberion binary, but can still list
 * actuator capabilities from source when dist/ is missing.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBuildRequiredMessage } from './build_required_message.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CLI = resolve(ROOT, 'dist/scripts/kyberion.js');
const args = process.argv.slice(2);
const command = args[0];

/**
 * `@agent/core` imports resolve to libs/core/dist whenever it exists, so a
 * source edit without a rebuild silently runs pre-change code — the failure
 * surfaces as unrelated validation errors, never as "stale build". A cheap
 * mtime probe can't prove freshness (content differs without mtime drift is
 * the gate's job) but it catches the common "edited then forgot pnpm build"
 * case in ~10ms. Warn only — a touched-but-identical file is harmless.
 * The marker is dist/package.json: write_core_dist_scope.mjs rewrites it on
 * every build, whereas index.js keeps an old mtime under incremental tsc
 * when nothing changed (a touched source would warn forever otherwise).
 */
function warnIfCoreDistStale() {
  const coreSrc = resolve(ROOT, 'libs/core');
  const distMarker = resolve(coreSrc, 'dist/package.json');
  if (!existsSync(distMarker)) return;
  let newest = 0;
  const stack = [coreSrc];
  try {
    while (stack.length) {
      const dir = stack.pop();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'dist' || entry.name === 'node_modules') continue;
        const p = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(p);
        } else if (entry.name.endsWith('.ts')) {
          const m = statSync(p).mtimeMs;
          if (m > newest) newest = m;
        }
      }
    }
    if (newest > statSync(distMarker).mtimeMs) {
      console.error(
        `[kyberion] warn: libs/core sources are newer than libs/core/dist — @agent/core imports resolve to the stale build. Run \`pnpm --dir libs/core build\` (or \`pnpm build\`) before trusting behavior.`
      );
    }
  } catch {
    /* a warning must never break the CLI */
  }
}

function run(nodeArgs) {
  const child = spawn(process.execPath, nodeArgs, { stdio: 'inherit', cwd: ROOT });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
}

const discoveryCommands = new Set(['list', 'help', '--help', '-h']);

if (existsSync(DIST_CLI)) {
  warnIfCoreDistStale();
  run([DIST_CLI, ...args]);
} else if (!command || discoveryCommands.has(command)) {
  const forwarded =
    command === 'list' ? args.slice(1) : args.filter((arg) => !discoveryCommands.has(arg));
  run(['scripts/capability/capability_discovery_entry.mjs', ...forwarded]);
} else {
  console.error(formatBuildRequiredMessage('dist/scripts/kyberion.js'));
  process.exit(1);
}
