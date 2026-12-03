/**
 * Approval decisions from inside an agent session go through the host's own
 * permission dialog (owner decision 2026-12-03; approval-host-prompt.ts).
 *
 * When the agent runs `kyberion approvals --approve|--deny <id>`, the Claude
 * Code PreToolUse hook records a host-prompt ticket and answers `ask` with the
 * approval card as the reason, so the host shows its native permission prompt
 * and the command runs only when the person taps Allow. The CLI then accepts
 * the decision only against that ticket.
 *
 * The host's dialog shows the command more prominently than the reason, so
 * the card is also put where the person reads first: the command's
 * description (a one-line title) and a comment block above the command. Both
 * come from the approval store, not from the agent.
 */
import { withExecutionContext } from '../authority.js';
import { listApprovalRequests } from '../governance/approval-store-reader.js';
import {
  HOST_SESSION_ENV,
  recordApprovalHostPrompt,
  type ApprovalHostPromptTicket,
} from '../governance/approval-host-prompt.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';
import { t } from '../localization/t.js';

// Any route to the approvals command (`pnpm kyberion approvals`, the CLI entry
// script, `dist/...`) — the word `approvals` followed by the decision flag.
const DECISION = /\bapprovals\b[^\n;|&]*?--(approve|deny)(?:=|\s+)["']?([A-Za-z0-9_-]{6,128})/u;

export interface ApprovalDecisionCommand {
  decision: 'approve' | 'deny';
  requestId: string;
}

/** The approval decision a shell command would make, or null. */
export function approvalDecisionInCommand(command: string): ApprovalDecisionCommand | null {
  const match = command.match(DECISION);
  if (!match) return null;
  return { decision: match[1] as 'approve' | 'deny', requestId: match[2]! };
}

function oneLine(text: unknown, max: number): string {
  const value = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function findRequest(requestId: string): ApprovalRequestRecord | undefined {
  return withExecutionContext('infrastructure_sentinel', () =>
    listApprovalRequests().find((row) => row.id === requestId)
  );
}

export interface ApprovalHostPrompt {
  /** The hook's reason: the card in both languages. */
  reason: string;
  /** One-line title for the command's description. */
  title: string;
  /** The card as shell comment lines, to show above the command. */
  comment: string;
}

/** Shell comment lines that cannot end the comment early. */
export function approvalCardComment(card: string): string {
  return card
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/gu, ' ')
    .split('\n')
    .map((line) => `# ${line}`.trimEnd())
    .join('\n');
}

/**
 * Record the dialog (when the request exists) and return what the person
 * reads in it.
 */
export function prepareApprovalHostPrompt(
  decision: ApprovalDecisionCommand,
  host: { session: string; name: string }
): ApprovalHostPrompt {
  let record: ApprovalRequestRecord | undefined;
  let ticket: ApprovalHostPromptTicket | undefined;
  try {
    record = findRequest(decision.requestId);
    if (record && host.session)
      ticket = recordApprovalHostPrompt({
        record,
        decision: decision.decision,
        hostSession: host.session,
        host: host.name,
      });
  } catch {
    // The dialog still names the request id; without a ticket the CLI refuses
    // a human-only decision, as before.
  }
  const params = {
    decision: decision.decision,
    id: decision.requestId,
    // When the hook cannot read the request (e.g. a store partition outside
    // the default scope), say so instead of a row of bare dashes — a person
    // deciding on an empty-looking card needs to know why it is empty, and
    // that the decision will fall back to the terminal/Concierge path.
    title:
      oneLine(record?.title, 160) ||
      '(details not visible to the hook — the decision falls back to terminal attestation or Concierge)',
    summary: oneLine(record?.summary, 400) || '(request details outside the hook-visible store)',
    requester: oneLine(record?.requestedBy, 80) || '(unknown to the hook)',
    digest: ticket ? ticket.presentedDigest.slice(0, 16) : '(no ticket — no host-prompt decision)',
  };
  const ja = t('decision:approval_host_prompt', params, 'ja');
  const en = t('decision:approval_host_prompt', params, 'en');
  return {
    reason: [ja, en].join('\n\n'),
    title: oneLine(t('decision:approval_host_prompt_title', params), 120),
    comment: approvalCardComment(ja),
  };
}

/**
 * The tool input the dialog shows: the card above the unchanged command, and
 * the title as its description. Other input fields are kept.
 *
 * Devin's `exec` input has no `description` field — merging one in fails tool
 * validation before the command runs. Devin also exports no session id to the
 * commands it runs, so the hook injects the namespaced session key into the
 * input's `env`; the decision CLI reads it back through `hostSessionFromEnv`.
 */
export function approvalHostPromptInput(
  toolInput: Record<string, unknown>,
  command: string,
  prompt: ApprovalHostPrompt,
  host?: { name: string; session: string }
): Record<string, unknown> {
  const rewritten: Record<string, unknown> = {
    ...toolInput,
    command: `${prompt.comment}\n${command}`,
  };
  if (host?.name === 'devin') {
    const env =
      toolInput.env && typeof toolInput.env === 'object' && !Array.isArray(toolInput.env)
        ? (toolInput.env as Record<string, string>)
        : {};
    if (host.session) rewritten.env = { ...env, [HOST_SESSION_ENV]: host.session };
    return rewritten;
  }
  return { ...rewritten, description: prompt.title };
}
