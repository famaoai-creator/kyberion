/**
 * Kyberion ↔ Cursor hook entry point.
 *
 * Invoked by `.cursor/hooks.json` through `scripts/provider_hook_entry.mjs`.
 * Reads the hook event JSON from stdin and the event name from argv[2], and
 * writes the hook response JSON to stdout.
 *
 *   node dist/scripts/cursor/cursor_hook.js beforeShellExecution < event.json
 *
 * Only approval decisions reach this hook (see libs/core/provider/cursor-hook.ts).
 * It fails closed: any error denies the command, because a person's decision
 * must never run without their dialog.
 */
import {
  denyCursorShell,
  evaluateCursorBeforeShell,
  type CursorBeforeShellOutput,
} from '@agent/core/provider/cursor-hook';
import { isRecord } from '@agent/core/foundation/text';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import { defineScript, isDirectScript } from '../lib/harness.js';

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').trim();
}

export function parseCursorHookPayload(raw: string): Record<string, unknown> {
  if (!raw) return {};
  const parsed = parseSafeJsonInput(raw, 'Cursor hook payload');
  return isRecord(parsed) ? parsed : {};
}

export function handleCursorHookEvent(
  event: string,
  payload: Record<string, unknown>
): CursorBeforeShellOutput | undefined {
  if (event !== 'beforeShellExecution') return undefined;
  return evaluateCursorBeforeShell(payload);
}

export const cursorHook = defineScript({
  name: 'cursor-hook',
  flags: [],
  run: async ({ argv }) => {
    const event = argv[0] ?? '';
    try {
      const response = handleCursorHookEvent(event, parseCursorHookPayload(await readStdin()));
      if (response) process.stdout.write(JSON.stringify(response));
    } catch (err) {
      process.stdout.write(
        JSON.stringify(
          denyCursorShell(`Kyberion hook errored; refusing the command: ${String(err)}`)
        )
      );
    }
  },
});

if (
  isDirectScript(import.meta.url, 'cursor_hook.ts') ||
  isDirectScript(import.meta.url, 'cursor_hook.js')
)
  void cursorHook();
