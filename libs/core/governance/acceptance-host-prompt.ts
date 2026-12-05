/**
 * Acceptance statements confirmed in the agent host's own permission dialog.
 *
 * `kyberion done|goal … --decided-by user:<id>` records a person's verdict or
 * acceptance condition as theirs. Inside an agent session the CLI cannot tell
 * whether that person said it: the agent could type anything. So, as with
 * approval decisions (approval-host-prompt.ts), the PreToolUse hook records a
 * ticket in the audit chain — the digest of the exact statement, the host
 * session — and answers `ask`, so the command runs only when the person taps
 * Allow. The CLI then names the human only against a fresh, unused ticket for
 * the same statement and host session, and marks the ticket used.
 *
 * `done … --lessons-used` also binds what the card said about past lessons:
 * the ticket records whether the card showed a lesson set and that set's
 * digest (host-session-lessons.ts `lessonsSetDigest`), and the CLI records
 * lessons only when its own plan has the same digest.
 *
 * Trust: the same posture as approval-host-prompt.ts. The hook, the audit
 * chain and the mission state sit in the agent's container, so a deliberate
 * bypass stays possible but visible in the audit chain and the transcript.
 */
import { auditChain, type AuditEntry } from './audit-chain.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import { sha256Hex } from '../foundation/hash.js';

export const ACCEPTANCE_HOST_PROMPT_ACTION = 'acceptance_host_prompt';
export const ACCEPTANCE_HOST_PROMPT_USED_ACTION = 'acceptance_host_prompt_used';
/** How long a shown dialog stays usable for its statement. */
export const ACCEPTANCE_HOST_PROMPT_TTL_MS = 5 * 60_000;

export type AcceptanceCommand = 'done' | 'goal';

/** `done` words and the verdicts they record. */
export const ACCEPTANCE_VERDICT_WORDS = {
  ok: 'accepted',
  tweak: 'accepted_with_edits',
  redo: 'reworked',
  no: 'rejected',
} as const;

/** Flags that take no value; every other `--flag` takes the next word. */
const BOOLEAN_FLAGS = new Set(['--json', '--verbose', '--help', '-h']);

/** What the command states, independent of word order and output flags. */
export interface AcceptanceStatement {
  command: AcceptanceCommand;
  positional: string[];
  values: Record<string, string>;
}

export function acceptanceStatementFromArgv(
  command: AcceptanceCommand,
  argv: readonly string[]
): AcceptanceStatement {
  const positional: string[] = [];
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i]!;
    if (BOOLEAN_FLAGS.has(word)) continue;
    if (word.startsWith('--')) {
      values[word] = argv[i + 1] ?? '';
      i += 1;
    } else positional.push(word);
  }
  return { command, positional, values };
}

export function acceptanceStatementDigest(statement: AcceptanceStatement): string {
  return sha256Hex(canonicalJson(statement));
}

export interface AcceptanceHostPromptTicket {
  auditId: string;
  statementDigest: string;
  hostSession: string;
  host: string;
  askedAt: string;
  expiresAt: string;
  /**
   * Set when the statement carries `--lessons-used`: whether the card showed
   * a lesson set, and that set's digest (null when it did not).
   */
  lessons?: AcceptanceHostPromptLessons;
}

/** What the card showed about `--lessons-used`. */
export interface AcceptanceHostPromptLessons {
  shown: boolean;
  digest: string | null;
}

/** The hook records the dialog it is about to show. */
export function recordAcceptanceHostPrompt(params: {
  statement: AcceptanceStatement;
  hostSession: string;
  host: string;
  /** Required in practice when the statement carries `--lessons-used`. */
  lessons?: AcceptanceHostPromptLessons;
  now?: Date;
}): AcceptanceHostPromptTicket {
  const now = params.now ?? new Date();
  const statementDigest = acceptanceStatementDigest(params.statement);
  const expiresAt = new Date(now.getTime() + ACCEPTANCE_HOST_PROMPT_TTL_MS).toISOString();
  const entry = auditChain.record({
    agentId: `host:${params.host}`,
    action: ACCEPTANCE_HOST_PROMPT_ACTION,
    operation: params.statement.command,
    result: 'allowed',
    reason: `asked the person through the ${params.host} permission dialog to confirm kyberion ${params.statement.command} as their own`,
    metadata: {
      statementDigest,
      command: params.statement.command,
      decidedBy: params.statement.values['--decided-by'] ?? null,
      hostSession: params.hostSession,
      host: params.host,
      expiresAt,
      ...(params.lessons
        ? { lessonsShown: params.lessons.shown, lessonsDigest: params.lessons.digest }
        : {}),
    },
  });
  return {
    auditId: entry.id,
    statementDigest,
    hostSession: params.hostSession,
    host: params.host,
    askedAt: entry.timestamp,
    expiresAt,
    ...(params.lessons ? { lessons: { ...params.lessons } } : {}),
  };
}

function ticketOf(entry: AuditEntry): AcceptanceHostPromptTicket | null {
  const m = entry.metadata;
  if (
    entry.action !== ACCEPTANCE_HOST_PROMPT_ACTION ||
    !m ||
    typeof m.statementDigest !== 'string' ||
    typeof m.hostSession !== 'string' ||
    typeof m.host !== 'string' ||
    typeof m.expiresAt !== 'string'
  )
    return null;
  return {
    auditId: entry.id,
    statementDigest: m.statementDigest,
    hostSession: m.hostSession,
    host: m.host,
    askedAt: entry.timestamp,
    expiresAt: m.expiresAt,
    ...(typeof m.lessonsShown === 'boolean'
      ? {
          lessons: {
            shown: m.lessonsShown,
            digest: typeof m.lessonsDigest === 'string' ? m.lessonsDigest : null,
          },
        }
      : {}),
  };
}

/**
 * The newest fresh, unused ticket for this exact statement in this host
 * session, or null.
 */
export function findAcceptanceHostPrompt(params: {
  statement: AcceptanceStatement;
  hostSession: string;
  now?: Date;
  entries?: readonly AuditEntry[];
}): AcceptanceHostPromptTicket | null {
  if (!params.hostSession) return null;
  const now = (params.now ?? new Date()).getTime();
  const entries = params.entries ?? auditChain.loadAll();
  const digest = acceptanceStatementDigest(params.statement);
  const used = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.action === ACCEPTANCE_HOST_PROMPT_USED_ACTION) {
      const id = entry.metadata?.ticketAuditId;
      if (typeof id === 'string') used.add(id);
      continue;
    }
    const ticket = ticketOf(entry);
    if (!ticket) continue;
    const asked = Date.parse(ticket.askedAt);
    if (!Number.isFinite(asked) || now - asked > ACCEPTANCE_HOST_PROMPT_TTL_MS) return null;
    if (
      asked <= now &&
      now <= Date.parse(ticket.expiresAt) &&
      !used.has(ticket.auditId) &&
      ticket.statementDigest === digest &&
      ticket.hostSession === params.hostSession
    )
      return ticket;
  }
  return null;
}

/** A ticket names its human once. */
export function markAcceptanceHostPromptUsed(
  ticket: AcceptanceHostPromptTicket,
  /** `missionId` is absent for a session-scoped record (light lane, no mission). */
  params: { missionId?: string; decidedBy: string }
): void {
  auditChain.record({
    agentId: params.decidedBy,
    action: ACCEPTANCE_HOST_PROMPT_USED_ACTION,
    operation: 'host_permission_prompt',
    result: 'completed',
    reason: `confirmed by the person in the ${ticket.host} permission dialog (A2, host_permission_prompt)`,
    metadata: {
      ticketAuditId: ticket.auditId,
      statementDigest: ticket.statementDigest,
      ...(params.missionId ? { missionId: params.missionId } : { scope: 'session' }),
      decidedBy: params.decidedBy,
      hostSession: ticket.hostSession,
    },
  });
}
