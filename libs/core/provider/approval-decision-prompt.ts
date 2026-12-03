/**
 * Approval decisions from inside an agent session go through the host's own
 * permission dialog (owner decision 2026-12-03; approval-host-prompt.ts).
 *
 * When the agent runs `kyberion approvals --approve|--deny <id>`, the Claude
 * Code PreToolUse hook records a host-prompt ticket and answers `ask` with the
 * approval card as the reason, so the host shows its native permission prompt
 * and the command runs only when the person taps Allow. The CLI then accepts
 * the decision only against that ticket.
 */
import { withExecutionContext } from '../authority.js';
import { listApprovalRequests } from '../governance/approval-store-reader.js';
import {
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

/**
 * Record the dialog (when the request exists) and return the text the person
 * reads in it, in both languages.
 */
export function prepareApprovalHostPrompt(
  decision: ApprovalDecisionCommand,
  host: { session: string; name: string }
): string {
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
    title: oneLine(record?.title, 160) || '-',
    summary: oneLine(record?.summary, 400) || '-',
    requester: oneLine(record?.requestedBy, 80) || '-',
    digest: ticket ? ticket.presentedDigest.slice(0, 16) : '-',
  };
  return [
    t('decision:approval_host_prompt', params, 'ja'),
    t('decision:approval_host_prompt', params, 'en'),
  ].join('\n\n');
}
