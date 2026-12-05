/**
 * Acceptance candidates in the audit chain (conversational capture, kernel D3).
 *
 * The prompt hook records a candidate when the person's prompt states an
 * acceptance condition or a verdict (acceptance-candidate.ts detects it). The
 * record is `relayed` and unconfirmed: it decides nothing. `kyberion goal|done
 * --confirm-candidate <id>` turns it into the official record through the
 * existing writers and marks it confirmed; `--reject-candidate <id>` dismisses
 * it. A candidate is resolved once.
 *
 * Provenance is best-effort: the projection counts only rows written under a
 * session-hook agent id, but the audit chain sits in the agent's container,
 * so a deliberate forgery stays possible (and visible). A forged candidate
 * still records nothing without the confirmation's own authority.
 *
 * Text and tier: only the candidate text is kept (never the prompt), capped by
 * the policy, and none at all when the target is not public — then the record
 * holds the kind and the target only.
 */
import { logger } from '../core.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { pathResolver } from '../path-resolver.js';
import { auditChain, type AuditEntry } from './audit-chain.js';
import {
  ACCEPTANCE_CANDIDATE_ACTION,
  ACCEPTANCE_CANDIDATE_RESOLVED_ACTION,
  EMPTY_ACCEPTANCE_CANDIDATE_POLICY,
  projectAcceptanceCandidates,
  type AcceptanceCandidate,
  type AcceptanceCandidatePolicy,
  type AcceptanceCandidateTarget,
  type DetectedAcceptanceCandidate,
} from './acceptance-candidate.js';

const policyCatalog = defineCatalog<AcceptanceCandidatePolicy>({
  id: 'acceptance-candidate-policy',
  path: () => pathResolver.knowledge('product/governance/acceptance-candidate-policy.json'),
  schema: pathResolver.knowledge('product/schemas/acceptance-candidate-policy.schema.json'),
  fallback: EMPTY_ACCEPTANCE_CANDIDATE_POLICY,
  fallbackOnInvalid: true,
  onFallback: (error) =>
    logger.warn(
      `[acceptance-candidate] policy unavailable — no acceptance candidates are captured | fix knowledge/product/governance/acceptance-candidate-policy.json | ${error instanceof Error ? error.message : String(error)}`
    ),
});

export type {
  AcceptanceCandidate,
  AcceptanceCandidateStatus,
  AcceptanceCandidateTarget,
} from './acceptance-candidate.js';

export function loadAcceptanceCandidatePolicy(): AcceptanceCandidatePolicy {
  return policyCatalog.load();
}

/** Upper bound on any candidate's life, whatever the policy says (24 h). */
const MAX_TTL_MS = 24 * 60 * 60_000;

/** Record one captured candidate. Throws only on an audit failure. */
export function recordAcceptanceCandidate(params: {
  detected: DetectedAcceptanceCandidate;
  hostSession: string;
  host: string;
  target: AcceptanceCandidateTarget;
  /** False when the target is not public: the condition text is not stored. */
  storeText: boolean;
  policy: Pick<AcceptanceCandidatePolicy, 'candidate_ttl_minutes' | 'max_candidate_text_chars'>;
  agentId: string;
  /** Extra metadata (e.g. the session-hook provenance stamp). */
  metadata?: Record<string, unknown>;
  now?: Date;
}): AuditEntry {
  const now = params.now ?? new Date();
  const ttl = Math.min(MAX_TTL_MS, Math.max(1, params.policy.candidate_ttl_minutes) * 60_000);
  const expiresAt = new Date(now.getTime() + ttl).toISOString();
  const detected = params.detected;
  const text =
    detected.kind === 'condition' && params.storeText
      ? detected.text.slice(0, params.policy.max_candidate_text_chars)
      : null;
  return auditChain.record({
    agentId: params.agentId,
    action: ACCEPTANCE_CANDIDATE_ACTION,
    operation: detected.kind === 'condition' ? 'goal' : 'done',
    result: 'completed',
    reason:
      'captured from the person’s prompt as an unconfirmed candidate; it records and decides nothing until confirmed',
    metadata: {
      ...(params.metadata ?? {}),
      candidate_kind: detected.kind,
      ...(text ? { text } : {}),
      ...(detected.kind === 'verdict' ? { verdict: detected.verdict } : {}),
      text_withheld: detected.kind === 'condition' && !params.storeText,
      host_session: params.hostSession,
      host: params.host,
      target_scope: params.target.scope,
      ...(params.target.scope === 'mission' ? { mission_id: params.target.mission_id } : {}),
      status: 'unconfirmed',
      decided_by: 'relayed',
      expires_at: expiresAt,
    },
  });
}

function recentEntries(now: Date): AuditEntry[] {
  // Candidates live at most MAX_TTL_MS; read the audit chain by day from there.
  const since = new Date(now.getTime() - MAX_TTL_MS).toISOString().slice(0, 10);
  return auditChain.loadSince(since);
}

/** Recent candidates with their status (newest last). */
export function listRecentAcceptanceCandidates(now: Date = new Date()): AcceptanceCandidate[] {
  return projectAcceptanceCandidates(recentEntries(now), now);
}

/** Pending candidates of this host session, oldest first (`kyberion now` asks the newest confirmable one). */
export function readPendingAcceptanceCandidates(
  hostSession: string,
  now: Date = new Date()
): AcceptanceCandidate[] {
  if (!hostSession) return [];
  return projectAcceptanceCandidates(recentEntries(now), now).filter(
    (c) => c.status === 'pending' && c.host_session === hostSession
  );
}

/** One candidate by id with its status, or null when there is none. */
export function findAcceptanceCandidate(
  id: string,
  now: Date = new Date(),
  entries?: readonly AuditEntry[]
): AcceptanceCandidate | null {
  const list = projectAcceptanceCandidates(entries ?? recentEntries(now), now);
  return list.find((c) => c.id === id) ?? null;
}

/** Mark a candidate confirmed or dismissed. */
export function resolveAcceptanceCandidate(
  candidate: Pick<AcceptanceCandidate, 'id' | 'kind' | 'host_session' | 'target'>,
  params: {
    resolution: 'confirmed' | 'rejected';
    actor: string;
    /** `user:<id>` when a human was named, otherwise the confirmation stays relayed. */
    decidedBy?: string;
  }
): AuditEntry {
  return auditChain.record({
    agentId: params.actor,
    action: ACCEPTANCE_CANDIDATE_RESOLVED_ACTION,
    operation: candidate.kind === 'condition' ? 'goal' : 'done',
    result: 'completed',
    metadata: {
      candidate_id: candidate.id,
      resolution: params.resolution,
      candidate_kind: candidate.kind,
      host_session: candidate.host_session,
      target_scope: candidate.target.scope,
      ...(candidate.target.scope === 'mission' ? { mission_id: candidate.target.mission_id } : {}),
      decided_by: params.decidedBy ?? 'relayed',
    },
  });
}
