/**
 * Approval decided in the agent host's own permission dialog (owner decision
 * 2026-12-03).
 *
 * Inside an agent session the CLI cannot show that a person decided: the
 * agent could type anything. Claude Code, however, shows its own permission
 * dialog when a PreToolUse hook answers `ask`, and the model does not answer
 * that dialog. So when the agent runs `kyberion approvals --approve|--deny
 * <id>`, the hook:
 *
 * 1. records a host-prompt ticket in the audit chain — the request, the
 *    decision, the presented digest of the card it shows, the host session —
 *    and
 * 2. answers `ask` with the card, so the command runs only when the person
 *    taps Allow.
 *
 * The CLI then accepts the decision as `host_permission_prompt` (A2, like a
 * signed-in surface) only when a fresh ticket matches the request as it is
 * now, the same decision and the same host session. A request is decided
 * once, so a ticket cannot be reused. Passkey-only (A3) requests still need a
 * passkey.
 *
 * Trust: the hook, the audit chain and the store sit in the same container as
 * the agent, so a deliberate bypass (editing the hook, or deciding through a
 * path the hook does not see) stays possible; it would be visible in the audit
 * chain and the transcript. This is the same posture as terminal attestation
 * (approval-cli-decision.ts), with the host's dialog in place of a typed code.
 */
import { auditChain, type AuditEntry } from './audit-chain.js';
import { computeApprovalPresentedDigest } from './approval-presentation.js';
import type { ApprovalRecord, ApprovalRequestRecord } from './approval-store.js';

// The same dialog confirms acceptance statements (`kyberion done|goal --decided-by`).
export * from './acceptance-host-prompt.js';

export const APPROVAL_HOST_PROMPT_ACTION = 'approval_host_prompt';
/** How long a shown dialog stays usable for its decision. */
export const APPROVAL_HOST_PROMPT_TTL_MS = 5 * 60_000;

export type ApprovalHostPromptDecision = 'approve' | 'deny';

export interface ApprovalHostPromptTicket {
  auditId: string;
  requestId: string;
  decision: ApprovalHostPromptDecision;
  presentedDigest: string;
  hostSession: string;
  host: string;
  askedAt: string;
  expiresAt: string;
}

/** The hook records the dialog it is about to show. */
export function recordApprovalHostPrompt(params: {
  record: ApprovalRequestRecord;
  decision: ApprovalHostPromptDecision;
  hostSession: string;
  host: string;
  now?: Date;
}): ApprovalHostPromptTicket {
  const now = params.now ?? new Date();
  const presentedDigest = computeApprovalPresentedDigest(params.record);
  const expiresAt = new Date(now.getTime() + APPROVAL_HOST_PROMPT_TTL_MS).toISOString();
  const entry = auditChain.record({
    agentId: `host:${params.host}`,
    action: APPROVAL_HOST_PROMPT_ACTION,
    operation: params.decision,
    result: 'allowed',
    reason: `asked the person through the ${params.host} permission dialog to ${params.decision} ${params.record.id}`,
    correlationId: params.record.correlationId,
    metadata: {
      requestId: params.record.id,
      decision: params.decision,
      presentedDigest,
      hostSession: params.hostSession,
      host: params.host,
      expiresAt,
    },
  });
  return {
    auditId: entry.id,
    requestId: params.record.id,
    decision: params.decision,
    presentedDigest,
    hostSession: params.hostSession,
    host: params.host,
    askedAt: entry.timestamp,
    expiresAt,
  };
}

function ticketOf(entry: AuditEntry): ApprovalHostPromptTicket | null {
  const m = entry.metadata;
  if (
    entry.action !== APPROVAL_HOST_PROMPT_ACTION ||
    !m ||
    typeof m.requestId !== 'string' ||
    (m.decision !== 'approve' && m.decision !== 'deny') ||
    typeof m.presentedDigest !== 'string' ||
    typeof m.hostSession !== 'string' ||
    typeof m.host !== 'string' ||
    typeof m.expiresAt !== 'string'
  )
    return null;
  return {
    auditId: entry.id,
    requestId: m.requestId,
    decision: m.decision,
    presentedDigest: m.presentedDigest,
    hostSession: m.hostSession,
    host: m.host,
    askedAt: entry.timestamp,
    expiresAt: m.expiresAt,
  };
}

/**
 * The newest fresh ticket for this exact decision, or null. It must name the
 * same host session as the CLI, and the request must still present the
 * digest the dialog showed.
 */
export function findApprovalHostPrompt(params: {
  record: ApprovalRequestRecord;
  decision: ApprovalHostPromptDecision;
  hostSession: string;
  now?: Date;
  entries?: readonly AuditEntry[];
}): ApprovalHostPromptTicket | null {
  if (!params.hostSession) return null;
  const now = (params.now ?? new Date()).getTime();
  const entries = params.entries ?? auditChain.loadAll();
  const digest = computeApprovalPresentedDigest(params.record);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const ticket = ticketOf(entries[i]!);
    if (!ticket || ticket.requestId !== params.record.id) continue;
    const asked = Date.parse(ticket.askedAt);
    if (!Number.isFinite(asked) || now - asked > APPROVAL_HOST_PROMPT_TTL_MS) return null;
    if (now > Date.parse(ticket.expiresAt) || asked > now) return null;
    return ticket.decision === params.decision &&
      ticket.hostSession === params.hostSession &&
      ticket.presentedDigest === digest
      ? ticket
      : null;
  }
  return null;
}

/** Cursor session ids are namespaced so they cannot collide with Claude Code's. */
export const CURSOR_HOST_SESSION_PREFIX = 'cursor:';

/** The session key a Cursor hook records for a conversation. */
export function cursorHostSession(conversationId: unknown): string {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  return id ? `${CURSOR_HOST_SESSION_PREFIX}${id}` : '';
}

/** Devin session ids (slugs) are namespaced the same way. */
export const DEVIN_HOST_SESSION_PREFIX = 'devin:';

/** The session key a Devin hook records for a session. */
export function devinHostSession(sessionId: unknown): string {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  return id ? `${DEVIN_HOST_SESSION_PREFIX}${id}` : '';
}

/**
 * Adapter fact: the process runs under the Devin CLI. Devin loads
 * `.claude/settings.json` hooks for compatibility, so the Claude hook
 * entrypoint tells the hosts apart by the env Devin injects into hook
 * processes (`DEVIN_PROJECT_DIR`, and the `AI_AGENT` / `CHISEL_SESSION_DB`
 * markers of its process environment).
 */
export function isDevinHostEnv(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(
    env.DEVIN_PROJECT_DIR || env.CHISEL_SESSION_DB || /^devin/i.test(env.AI_AGENT ?? '')
  );
}

/**
 * Injected by the host hook into the rewritten tool input's environment when
 * the host does not export its own session id to commands (Devin). The value
 * is the namespaced session key the ticket was recorded with. Forging it does
 * not help an agent: the store-side proof still requires a fresh matching
 * ticket in the audit chain, which only the hook records.
 */
export const HOST_SESSION_ENV = 'KYBERION_HOST_SESSION';

/**
 * Adapter fact: the agent host session the current process runs in. Claude
 * Code exports it to every command it runs, and gives the same id to its hooks.
 * Cursor exports its conversation id the same way (`CURSOR_CONVERSATION_ID`).
 * Devin exports neither, so its hook injects `KYBERION_HOST_SESSION` into the
 * rewritten input's `env` instead.
 */
export function hostSessionFromEnv(env: Record<string, string | undefined> = process.env): string {
  const injected = env[HOST_SESSION_ENV]?.trim();
  if (injected) return injected;
  const claude = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (claude) return claude;
  return cursorHostSession(env.CURSOR_CONVERSATION_ID);
}

/**
 * Store-side proof check: `host_permission_prompt` is never taken on the
 * caller's word. The decision must match a fresh ticket for this request, this
 * decision and this process's host session, and carry the digest the dialog
 * showed. Returns true when the decision was proved this way, false when it
 * declares another method; throws when the proof does not hold.
 */
export function settleHostPromptDecisionProof(
  record: ApprovalRequestRecord,
  params: {
    decision: 'approved' | 'rejected';
    authMethod?: ApprovalRecord['authMethod'];
    presentedDigest?: string;
    env?: Record<string, string | undefined>;
  }
): boolean {
  if (params.authMethod !== 'host_permission_prompt') return false;
  const hostSession = hostSessionFromEnv(params.env);
  const ticket = findApprovalHostPrompt({
    record,
    decision: params.decision === 'approved' ? 'approve' : 'deny',
    hostSession,
  });
  if (!ticket || ticket.presentedDigest !== params.presentedDigest) {
    throw new Error(
      `[POLICY_VIOLATION] approval decision refused — no matching host permission dialog for request ${record.id} ` +
        '| next: run the approvals command again so the host shows its permission dialog, and Allow it there ' +
        `| evidence: decision ${params.decision}, host session ${hostSession || 'none'}, ` +
        `${ticket ? 'presented digest differs from the dialog' : 'no fresh ticket in the audit chain'}`
    );
  }
  return true;
}
