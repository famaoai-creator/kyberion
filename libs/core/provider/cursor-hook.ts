import { cursorHostSession } from '../governance/approval-host-prompt.js';
import {
  approvalDecisionInCommand,
  prepareApprovalHostPrompt,
} from './approval-decision-prompt.js';

/**
 * Cursor hook bridge: approval decisions through Cursor's own permission
 * prompt (the Cursor counterpart of the Claude Code PreToolUse adapter;
 * approval-host-prompt.ts holds the ticket contract).
 *
 * `.cursor/hooks.json` registers this for `beforeShellExecution` with a
 * `matcher` that selects only `kyberion approvals --approve|--deny <id>`
 * commands and `failClosed: true`. The hook records a host-prompt ticket for
 * the conversation and answers `ask`, so Cursor shows the request to the
 * person and the command runs only when they allow it. Every other command
 * never reaches this hook, so Cursor's own approval flow stays in charge.
 *
 * Cursor's `beforeShellExecution` cannot rewrite the command, so the card
 * travels in `user_message` only.
 */

export interface CursorBeforeShellInput {
  command?: unknown;
  conversation_id?: unknown;
}

export interface CursorBeforeShellOutput {
  permission: 'allow' | 'deny' | 'ask';
  user_message?: string;
  agent_message?: string;
}

const HOST_NAME = 'cursor';

/** Deny response for fail-closed paths in the script boundary. */
export function denyCursorShell(reason: string): CursorBeforeShellOutput {
  return { permission: 'deny', user_message: reason, agent_message: reason };
}

export function evaluateCursorBeforeShell(input: CursorBeforeShellInput): CursorBeforeShellOutput {
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  const approval = approvalDecisionInCommand(command);
  if (!approval) {
    // The registration's matcher admits only approval decisions; anything else
    // means the wiring drifted, and a person's decision must not slip through.
    return denyCursorShell(
      'Kyberion approval hook received a command that is not an approval decision; ' +
        'fix the matcher in .cursor/hooks.json.'
    );
  }
  const prompt = prepareApprovalHostPrompt(approval, {
    session: cursorHostSession(input.conversation_id),
    name: HOST_NAME,
  });
  return { permission: 'ask', user_message: prompt.reason };
}
