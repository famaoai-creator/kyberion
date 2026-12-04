/**
 * Charter proposals — an approver drafts the limits, the owner decides.
 *
 * Accountability cannot be delegated by a form: only an owner can accept a
 * charter (`acceptCharterFromForm`). A proposal therefore carries NO authority;
 * it is a validated draft of a `CharterForm` that the owner can load into the
 * ordinary preview → agree flow. At most one proposal is pending per tenant
 * (a newer one replaces it); it is cleared when the owner accepts a charter or
 * dismisses it. Every submit / dismiss / accept is appended to a per-tenant ledger.
 *
 * Records live under `knowledge/confidential/<tenant>/charter-proposals/`.
 *
 * Tamper evidence: the agent role that drafts proposals can write this store,
 * so the store cannot be trusted by location alone. Each ledger line is
 * hash-chained (`parent_hash` / `hash`, chain-integrity helpers), a submit
 * line carries the `proposal_digest` of the pending draft, and every event is
 * also recorded on the audit chain with the line's hash. A pending draft is
 * offered for acceptance only when {@link verifyCharterProposalStore} finds the
 * chain intact, the draft matching the last submitted digest, and the ledger
 * tail matching the audit chain's last record for this store. Unchained lines
 * written before chaining existed are a legal legacy prefix, but a pending
 * draft with no chained ledger record (legacy or hand-written) is never
 * offered: it carries no proof of who drafted it, and re-drafting is cheap.
 * Writers and readers share one inter-process lock per store, so a reader
 * never sees a draft half written.
 */

import * as path from 'node:path';
import * as pathResolver from '../path-resolver.js';
import { logger } from '../core.js';
import { appendJsonLine } from '../foundation/json.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import { sha256Hex } from '../foundation/hash.js';
import { isValidTenantSlug } from '../foundation/scope.js';
import { parseSafeJsonInput } from '../foundation/safe-json.js';
import { readTextFile } from '../foundation/text.js';
import { streamTextLines } from '../storage/jsonl-read.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeRmSync,
  safeWriteFile,
} from '../secure-io.js';
import { auditChain, type AuditEntry } from './audit-chain.js';
import { GENESIS_HASH, computeLedgerEntryHash, verifyLedgerEntryHash } from './chain-integrity.js';
import { parseCharterForm, type CharterForm } from './charter-service.js';

export interface CharterProposalPathOptions {
  rootDir?: string;
}

export interface CharterProposal {
  /** Empty for a personal-scope proposal (`form.scope_kind === 'person'`). */
  tenant_slug: string;
  form: CharterForm;
  /** `user:<member_id>` of the approver, or the agent id, that drafted it. */
  proposed_by: string;
  proposed_by_name: string;
  /**
   * Harness accountability kernel P4: an agent may draft the charter it needs
   * (`kyberion charter propose`). Like an approver's draft it carries no
   * authority; only the accountable human's acceptance does. Absent = member.
   */
  proposed_by_kind?: 'member' | 'agent';
  proposed_at: string;
  note: string;
}

const MAX_NOTE = 400;
/** Audit chain action of every proposal-store event. */
export const CHARTER_PROPOSAL_AUDIT_ACTION = 'charter_proposal';

/**
 * Proposal key: a tenant slug, or '' for the personal scope. Personal drafts
 * live in the personal tier, organization drafts in the tenant's confidential
 * tier — a draft never leaves the scope it would govern. Personal drafts sit
 * under `governance/`, which the agent's mission-controller role may write,
 * apart from `knowledge/personal/charters/`, which it may not: an agent can
 * propose a charter but never accept one.
 */
function dir(tenantSlug: string, options: CharterProposalPathOptions): string {
  const root = options.rootDir ?? pathResolver.rootDir();
  if (tenantSlug === '')
    return path.join(root, 'knowledge', 'personal', 'governance', 'charter-proposals');
  if (!isValidTenantSlug(tenantSlug)) throw new Error('[charter-proposal] invalid tenant');
  return path.join(root, 'knowledge', 'confidential', tenantSlug, 'charter-proposals');
}

function safe(file: string, options: CharterProposalPathOptions): string {
  return assertSafeRepositoryPath(file, { allowMissingLeaf: true, rootDir: options.rootDir });
}

const proposalFile = (t: string, o: CharterProposalPathOptions) =>
  safe(path.join(dir(t, o), 'pending.json'), o);
const ledgerFile = (t: string, o: CharterProposalPathOptions) =>
  safe(path.join(dir(t, o), 'proposals.ledger.jsonl'), o);

/** Repository-relative store id the audit records name (stable across checkouts). */
function storeId(t: string, o: CharterProposalPathOptions): string {
  return path.relative(pathResolver.rootDir(), dir(t, o)).split(path.sep).join('/');
}

/** sha256 of the canonical JSON of a stored proposal — what the ledger binds. */
export function charterProposalDigest(proposal: unknown): string {
  return sha256Hex(canonicalJson(proposal));
}

export type CharterProposalIssueKind =
  | 'ledger_malformed'
  | 'chain_broken'
  | 'unchained_after_chain'
  | 'pending_malformed'
  | 'pending_digest_mismatch'
  | 'pending_after_clear'
  | 'pending_unanchored'
  | 'audit_mismatch'
  | 'audit_anchor_archived';

/** Issues that mean "cannot be proven" rather than "was changed". */
const UNVERIFIABLE_KINDS: ReadonlySet<CharterProposalIssueKind> = new Set([
  'pending_unanchored',
  'audit_anchor_archived',
]);

export interface CharterProposalStoreIssue {
  kind: CharterProposalIssueKind;
  detail: string;
}

export interface CharterProposalStoreVerification {
  ok: boolean;
  issues: CharterProposalStoreIssue[];
  /** No chained ledger line yet: the store predates chaining (nothing to bind to). */
  legacy: boolean;
}

interface ChainedLine {
  ts: string;
  event: string;
  hash: string;
  proposal_digest?: string;
}

interface LedgerWalk {
  issues: CharterProposalStoreIssue[];
  /** Hash the next line chains from. */
  head: string;
  last: ChainedLine | null;
}

/**
 * Walk the ledger. Unchained lines are a legal legacy prefix; once a chained
 * line exists every later line must chain. A `reseal` line (written by a
 * submit over a store that failed verification) restarts the chain from
 * genesis; the findings before it were recorded on the audit chain then.
 */
function walkLedger(file: string): LedgerWalk {
  let issues: CharterProposalStoreIssue[] = [];
  let head = GENESIS_HASH;
  let last: ChainedLine | null = null;
  if (!safeExistsSync(file)) return { issues, head, last };
  for (const { text: raw, lineNumber: lineNo } of streamTextLines(file)) {
    if (raw.trim() === '') continue;
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      entry = parsed as Record<string, unknown>;
    } catch {
      issues.push({ kind: 'ledger_malformed', detail: `line ${lineNo} is not a JSON object` });
      continue;
    }
    if (typeof entry.hash !== 'string') {
      if (last) {
        issues.push({
          kind: 'unchained_after_chain',
          detail: `line ${lineNo} carries no hash after the chain started`,
        });
      }
      continue;
    }
    if (entry.reseal === true) {
      issues = [];
      head = GENESIS_HASH;
    }
    const check = verifyLedgerEntryHash(entry, head);
    if (!check.ok) {
      issues.push({ kind: 'chain_broken', detail: `line ${lineNo}: ${check.reason}` });
    }
    head = entry.hash;
    last = {
      ts: String(entry.ts ?? ''),
      event: String(entry.event ?? ''),
      hash: entry.hash,
      ...(typeof entry.proposal_digest === 'string'
        ? { proposal_digest: entry.proposal_digest }
        : {}),
    };
  }
  return { issues, head, last };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** First UTC day whose audit file can still hold the record of an event at `ts`. */
function auditWindowStart(ts: string): string {
  const tailMs = Date.parse(ts);
  const from = Math.min(Number.isFinite(tailMs) ? tailMs : 0, Date.now()) - DAY_MS;
  return new Date(Math.max(from, 0)).toISOString().slice(0, 10);
}

/** Audit records of this store, from the day before the ledger tail. */
function storeAuditRecords(store: string, tailTs: string): AuditEntry[] {
  return auditChain
    .loadSince(auditWindowStart(tailTs))
    .filter(
      (entry) => entry.action === CHARTER_PROPOSAL_AUDIT_ACTION && entry.metadata?.store === store
    );
}

function storeLockId(t: string, o: CharterProposalPathOptions): string {
  return `charter-proposal:${storeId(t, o)}`;
}

/** One inter-process critical section per store, shared by writers and readers. */
function withStoreLock<T>(t: string, o: CharterProposalPathOptions, fn: () => T): T {
  return withLockSync(storeLockId(t, o), fn);
}

/**
 * Check one scope's proposal store: ledger chain, the pending draft against
 * the last submitted digest, and the ledger tail against the audit chain.
 */
export function verifyCharterProposalStore(
  tenantSlug: string,
  options: CharterProposalPathOptions = {}
): CharterProposalStoreVerification {
  return withStoreLock(tenantSlug, options, () => verifyStoreUnlocked(tenantSlug, options));
}

function verifyStoreUnlocked(
  tenantSlug: string,
  options: CharterProposalPathOptions
): CharterProposalStoreVerification {
  const walk = walkLedger(ledgerFile(tenantSlug, options));
  const issues = [...walk.issues];
  const last = walk.last;

  const pendingPath = proposalFile(tenantSlug, options);
  let pendingDigest: string | null = null;
  if (safeExistsSync(pendingPath)) {
    try {
      pendingDigest = charterProposalDigest(
        parseSafeJsonInput(readTextFile(pendingPath), 'charter proposal')
      );
    } catch {
      issues.push({ kind: 'pending_malformed', detail: 'pending.json is not valid JSON' });
      pendingDigest = '';
    }
  }
  if (!last && pendingDigest !== null) {
    issues.push({
      kind: 'pending_unanchored',
      detail: 'the pending draft has no chained ledger record (legacy or hand-written)',
    });
  }
  if (last && pendingDigest !== null) {
    if (last.event !== 'submitted') {
      issues.push({
        kind: 'pending_after_clear',
        detail: `a pending draft exists after the ledger's '${last.event}' event`,
      });
    } else if (pendingDigest !== '' && pendingDigest !== last.proposal_digest) {
      issues.push({
        kind: 'pending_digest_mismatch',
        detail: 'pending.json does not match the digest of the last submitted draft',
      });
    }
  }

  // Cross-check: the audit chain's last record of this store names the ledger
  // tail. A rewritten tail (even a recomputed chain) or a truncated ledger
  // disagrees. A tail older than the oldest retained audit day cannot be
  // checked any more: that fails closed too, under its own honest reason.
  if (last) {
    try {
      const records = storeAuditRecords(storeId(tenantSlug, options), last.ts);
      const auditTail = records[records.length - 1]?.metadata?.ledger_hash;
      if (!records.some((entry) => entry.metadata?.ledger_hash === last.hash)) {
        const earliest = auditChain.earliestAuditDate();
        const tailDay = last.ts.slice(0, 10);
        if (earliest !== null && /^\d{4}-\d{2}-\d{2}$/.test(tailDay) && tailDay < earliest) {
          issues.push({
            kind: 'audit_anchor_archived',
            detail: `the ledger tail (${last.event}, ${tailDay}) predates the oldest retained audit day (${earliest})`,
          });
        } else {
          issues.push({
            kind: 'audit_mismatch',
            detail: `the ledger tail (${last.event}) is not recorded on the audit chain`,
          });
        }
      } else if (auditTail !== last.hash) {
        issues.push({
          kind: 'audit_mismatch',
          detail: 'the audit chain records a later event than the ledger tail (ledger truncated)',
        });
      }
    } catch (error) {
      issues.push({
        kind: 'audit_mismatch',
        detail: `audit chain unreadable: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return { ok: issues.length === 0, issues, legacy: last === null };
}

/**
 * The diagnostic a refused draft carries (`what — why | next`):
 * `[CHARTER_PROPOSAL_TAMPERED]` when the store was changed off the governed
 * path, `[CHARTER_PROPOSAL_UNVERIFIABLE]` when it only cannot be proven
 * (legacy / unanchored draft, audit anchor past retention).
 */
export function charterProposalTamperedMessage(
  tenantSlug: string,
  issues: CharterProposalStoreIssue[]
): string {
  const scope = tenantSlug === '' ? 'personal' : `tenant '${tenantSlug}'`;
  const unverifiable = issues.every((issue) => UNVERIFIABLE_KINDS.has(issue.kind));
  const [code, what] = unverifiable
    ? [
        'CHARTER_PROPOSAL_UNVERIFIABLE',
        'cannot be verified against the store ledger and audit chain',
      ]
    : ['CHARTER_PROPOSAL_TAMPERED', 'failed the store integrity check'];
  return `[${code}] the pending ${scope} charter draft ${what} — ${issues
    .map((issue) => `${issue.kind}: ${issue.detail}`)
    .join('; ')} | next: re-draft with pnpm kyberion charter propose`;
}

function record(
  tenant: string,
  entry: { event: 'submitted' | 'dismissed' | 'accepted'; by: string; proposal_digest?: string },
  options: CharterProposalPathOptions,
  now: Date,
  reseal: CharterProposalStoreIssue[] | null
): { file: string; line: Record<string, unknown> } {
  const file = ledgerFile(tenant, options);
  const head = reseal ? GENESIS_HASH : walkLedger(file).head;
  const unhashed: Record<string, unknown> = {
    ts: now.toISOString(),
    ...entry,
    ...(reseal ? { reseal: true } : {}),
    parent_hash: head,
  };
  const line = { ...unhashed, hash: computeLedgerEntryHash(unhashed) };
  // The audit record lands first and must persist (recordDurable throws
  // otherwise): a store event the audit chain did not take is not made.
  auditChain.recordDurable({
    agentId: entry.by,
    action: CHARTER_PROPOSAL_AUDIT_ACTION,
    operation: entry.event,
    result: 'completed',
    reason: `charter proposal ${entry.event} (${tenant === '' ? 'personal' : `tenant ${tenant}`})`,
    metadata: {
      store: storeId(tenant, options),
      tenant: tenant || null,
      event: entry.event,
      ledger_hash: line.hash,
      ...(entry.proposal_digest ? { proposal_digest: entry.proposal_digest } : {}),
      ...(reseal ? { resealed_issues: reseal } : {}),
    },
  });
  return { file, line };
}

function appendLine(written: { file: string; line: Record<string, unknown> }): void {
  safeMkdir(path.dirname(written.file), { recursive: true });
  appendJsonLine(written.file, written.line);
}

function parsePending(tenantSlug: string, raw: CharterProposal): CharterProposal | null {
  const parsed = parseCharterForm(raw?.form);
  if (!parsed.ok || raw.tenant_slug !== tenantSlug) return null;
  return { ...raw, form: parsed.form };
}

export interface InspectedPendingProposal {
  proposal: CharterProposal | null;
  /** Null when no pending draft exists (nothing to verify). */
  verification: CharterProposalStoreVerification | null;
}

/** The pending draft (verified or not) together with the store verification. */
export function inspectPendingProposal(
  tenantSlug: string,
  options: CharterProposalPathOptions = {}
): InspectedPendingProposal {
  return withStoreLock(tenantSlug, options, () => inspectUnlocked(tenantSlug, options));
}

function inspectUnlocked(
  tenantSlug: string,
  options: CharterProposalPathOptions
): InspectedPendingProposal {
  const file = proposalFile(tenantSlug, options);
  if (!safeExistsSync(file)) return { proposal: null, verification: null };
  const verification = verifyStoreUnlocked(tenantSlug, options);
  let proposal: CharterProposal | null = null;
  try {
    proposal = parsePending(
      tenantSlug,
      parseSafeJsonInput(readTextFile(file), 'charter proposal') as CharterProposal
    );
  } catch {
    proposal = null;
  }
  return { proposal, verification };
}

export type PendingProposalForAcceptance =
  | { ok: true; proposal: CharterProposal | null }
  | { ok: false; error: string; issues: CharterProposalStoreIssue[] };

/** The pending draft for a human to accept; a tampered store refuses. */
export function readPendingProposalForAcceptance(
  tenantSlug: string,
  options: CharterProposalPathOptions = {}
): PendingProposalForAcceptance {
  const { proposal, verification } = inspectPendingProposal(tenantSlug, options);
  if (verification && !verification.ok) {
    return {
      ok: false,
      error: charterProposalTamperedMessage(tenantSlug, verification.issues),
      issues: verification.issues,
    };
  }
  return { ok: true, proposal };
}

/**
 * The pending draft, only when the store verifies. A tampered draft is never
 * offered: it reads as absent here and is logged.
 */
export function readPendingProposal(
  tenantSlug: string,
  options: CharterProposalPathOptions = {}
): CharterProposal | null {
  const result = readPendingProposalForAcceptance(tenantSlug, options);
  if (result.ok === false) {
    logger.warn(result.error);
    return null;
  }
  return result.proposal;
}

export type SubmitProposalResult =
  { ok: true; proposal: CharterProposal } | { ok: false; error: string };

/**
 * The caller has already established that `proposer` is an approver (not
 * owner) of the tenant, or — with `proposedByKind: 'agent'` — the acting agent.
 * Over a store that fails verification the submit reseals the ledger: its line
 * restarts the chain and its audit record carries the findings.
 */
export function submitCharterProposal(
  input: {
    form: unknown;
    proposedBy: string;
    proposedByName: string;
    proposedByKind?: 'member' | 'agent';
    note?: unknown;
    now?: Date;
  },
  options: CharterProposalPathOptions = {}
): SubmitProposalResult {
  const parsed = parseCharterForm(input.form);
  if (parsed.ok === false) return { ok: false, error: parsed.error };
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, MAX_NOTE) : '';
  const now = input.now ?? new Date();
  const proposal: CharterProposal = {
    tenant_slug: parsed.form.scope_kind === 'person' ? '' : parsed.form.tenant_slug,
    form: parsed.form,
    proposed_by: input.proposedBy,
    proposed_by_name: input.proposedByName,
    ...(input.proposedByKind === 'agent' ? { proposed_by_kind: 'agent' as const } : {}),
    proposed_at: now.toISOString(),
    note,
  };
  const serialized = JSON.stringify(proposal, null, 2) + '\n';
  const digest = charterProposalDigest(JSON.parse(serialized));
  withStoreLock(proposal.tenant_slug, options, () => {
    const before = verifyStoreUnlocked(proposal.tenant_slug, options);
    const written = record(
      proposal.tenant_slug,
      { event: 'submitted', by: input.proposedBy, proposal_digest: digest },
      options,
      now,
      before.ok ? null : before.issues
    );
    const file = proposalFile(proposal.tenant_slug, options);
    safeMkdir(path.dirname(file), { recursive: true });
    safeWriteFile(file, serialized, { encoding: 'utf8' });
    appendLine(written);
  });
  return { ok: true, proposal };
}

/** Owner dismisses, or an accepted charter supersedes it. Returns whether one existed. */
export function clearCharterProposal(
  tenantSlug: string,
  reason: 'dismissed' | 'accepted',
  by: string,
  options: CharterProposalPathOptions = {},
  now: Date = new Date()
): boolean {
  return withStoreLock(tenantSlug, options, () => {
    const file = proposalFile(tenantSlug, options);
    if (!safeExistsSync(file)) return false;
    const written = record(tenantSlug, { event: reason, by }, options, now, null);
    safeRmSync(file, { force: true });
    appendLine(written);
    return true;
  });
}
