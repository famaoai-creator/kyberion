/** Codex native hooks: pull coordination at safe boundaries, never resume Stop.
 * No model calls, automatic replies, acknowledgements, or shell execution.
 * UserPromptSubmit also appends prompt-time memory recall (host-session-recall.ts):
 * fail-open, deadline-bound, and skipped without a session id. PostToolUse marks
 * a recalled lesson opened when a shell command read it (`cat`, `sed`, `head`,
 * `tail`, `less`, `nl`, `kyberion read`; host-session-lessons.ts). */
import {
  coSessionHookDrain,
  coSessionHookEnd,
  coSessionHookJoin,
  formatPendingHandoffs,
} from '@agent/core/provider/co-session-hook';
import { isRecord } from '@agent/core/foundation/text';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import { currentProcessArgv, defineScript, isDirectScript } from '../lib/harness.js';

/** Prompt-time memory recall, isolated from co-session failures and never throwing. */
async function codexPromptRecall(
  sessionKey: string,
  payload: Record<string, unknown>,
  startedAt: number | undefined
): Promise<string | null> {
  try {
    // Loaded only for prompts, so other events never pay for the recall modules.
    const { recallForHostPrompt } = await import('@agent/core/knowledge/host-session-recall');
    const recall = await recallForHostPrompt({
      host: 'codex',
      hostSession: sessionKey,
      prompt: payload.prompt,
      ...(startedAt !== undefined ? { startedAt } : {}),
    });
    return recall.text;
  } catch {
    return null; // recall is optional; never wedge the prompt
  }
}

/** Marks recalled lessons a shell read opened; isolated and never throwing. */
async function codexShellReads(
  sessionKey: string,
  payload: Record<string, unknown>
): Promise<void> {
  try {
    const input = isRecord(payload.tool_input) ? payload.tool_input : {};
    const command = input.command;
    const text =
      typeof command === 'string' ? command : Array.isArray(command) ? command.join(' ') : '';
    // Most commands name no knowledge path: skip loading the recall modules.
    if (!text.toLowerCase().includes('knowledge')) return;
    const { recordHostSessionOpened, shellReadOperands } =
      await import('@agent/core/knowledge/host-session-lessons');
    const operands = shellReadOperands(command);
    if (operands.length > 0)
      recordHostSessionOpened({
        host: 'codex',
        hostSession: sessionKey,
        filePaths: operands,
        cwd: payload.cwd,
      });
  } catch {
    // `opened` is a count, never a gate.
  }
}

export async function handleCodexHookEvent(
  event: string,
  payload: Record<string, unknown>,
  options: { startedAt?: number } = {}
): Promise<string | undefined> {
  const sessionKey = typeof payload.session_id === 'string' ? payload.session_id : undefined;
  if (!sessionKey?.trim()) return undefined;
  // Stop and unknown events are deliberately inert, including continued turns.
  if (!['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd'].includes(event))
    return undefined;
  // Its own failure domain: a co-session error never drops it.
  if (event === 'PostToolUse') await codexShellReads(sessionKey, payload);
  const lines: string[] = [];
  try {
    if (event === 'SessionEnd') {
      coSessionHookEnd({ provider: 'codex', session_key: sessionKey });
      return undefined;
    }
    if (event === 'SessionStart') {
      const joined = coSessionHookJoin({ provider: 'codex', session_key: sessionKey });
      if (joined.joined)
        lines.push(
          `Kyberion co-session ${joined.session_id}: participant ${joined.participant_id}. ` +
            'Before editing shared paths, inspect co-session status and acquire a path lease with ' +
            `\`co-session lease --action acquire --as codex --participant-id ${joined.participant_id} --path <repo/path>\`. ` +
            'Codex leases are advisory; shell and patch writes are not fenced by this adapter. ' +
            'Coordinate conflicts, review requests, blockers, and handoffs explicitly; avoid automatic notification replies.'
        );
    }
    const block = formatPendingHandoffs(
      coSessionHookDrain({
        provider: 'codex',
        session_key: sessionKey,
        only_new: true,
      })
    );
    if (block) lines.push(block);
  } catch {
    // Coordination failure must not wedge the CLI. Leases expire by TTL.
    if (event !== 'UserPromptSubmit') return undefined;
  }
  // Recall has its own failure domain: a co-session error never drops it.
  if (event === 'UserPromptSubmit') {
    const recall = await codexPromptRecall(sessionKey, payload, options.startedAt);
    if (recall) lines.push(recall);
  }
  return lines.length
    ? JSON.stringify({
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: lines.join('\n\n'),
        },
      })
    : undefined;
}

export async function main(args: string[] = currentProcessArgv()): Promise<void> {
  const startedAt = Date.now();
  if (process.stdin.isTTY) return;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  let payload: unknown;
  try {
    payload = parseSafeJsonInput(Buffer.concat(chunks).toString('utf8'), 'Codex hook payload');
  } catch {
    return;
  }
  if (!isRecord(payload)) return;
  const output = await handleCodexHookEvent(args[2] ?? '', payload, { startedAt });
  if (output) process.stdout.write(output);
}

export const runCodexCliHook = defineScript({
  name: 'codex-cli-hook',
  run: async ({ argv }) => {
    await main(['node', 'codex_cli_hook', ...argv]);
  },
});

if (
  isDirectScript(import.meta.url, 'codex_cli_hook.ts') ||
  isDirectScript(import.meta.url, 'codex_cli_hook.js')
) {
  void runCodexCliHook();
}
