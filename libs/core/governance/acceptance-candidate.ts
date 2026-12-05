/**
 * Conversational capture of acceptance (harness accountability kernel D3).
 *
 * When the person states an acceptance condition ("テストが通ったら完了",
 * "done when the export opens in Excel") or a verdict ("LGTM", "やり直して")
 * in their normal prompt, the prompt hook keeps it as a *candidate*. A
 * candidate is not a record: `kyberion now` asks one confirmation question,
 * and only an explicit `kyberion goal|done --confirm-candidate <id>` makes it
 * official through the existing writers. Silence is never acceptance, and a
 * candidate never grants or decides anything.
 *
 * This module is pure: the detector, deterministic over the literal phrase
 * lists in `knowledge/product/governance/acceptance-candidate-policy.json`
 * (loaded by acceptance-candidate-store.ts), and the projection of candidate
 * rows in the audit chain that `now`, `goal|done` and `explain` read. No
 * model call and no regular expression from policy — phrases are matched as
 * literal text at sentence boundaries. It is deliberately conservative:
 * prompts with a question, code, a slash command or tag, prompts over the
 * length cap, and phrases inside quotes or in the middle of a sentence do not
 * match. A verdict matches only when the whole (short) prompt is the verdict
 * phrase, apart from thanks/politeness fillers.
 */

import {
  SESSION_HOOK_AGENT_IDS,
  SESSION_HOOK_AUDIT_ACTION,
} from '../provider/session-hook-provenance.js';

export type AcceptanceCandidateVerdictWord = 'ok' | 'tweak' | 'redo' | 'no';

export type DetectedAcceptanceCandidate =
  | { kind: 'condition'; text: string }
  | { kind: 'verdict'; verdict: AcceptanceCandidateVerdictWord };

export interface AcceptanceCandidateConditionRule {
  lang: 'ja' | 'en';
  starts_with?: string;
  ends_with?: string;
}

export interface AcceptanceCandidatePolicy {
  version: string;
  max_condition_prompt_chars: number;
  max_verdict_prompt_chars: number;
  max_candidate_text_chars: number;
  candidate_ttl_minutes: number;
  condition_rules: AcceptanceCandidateConditionRule[];
  sentence_trailing_fillers: string[];
  question_endings: string[];
  verdict_phrases: Record<AcceptanceCandidateVerdictWord, string[]>;
  verdict_fillers: string[];
}

/** Without a readable policy nothing is detected: capture is optional, never assumed. */
export const EMPTY_ACCEPTANCE_CANDIDATE_POLICY: AcceptanceCandidatePolicy = {
  version: 'fallback',
  max_condition_prompt_chars: 0,
  max_verdict_prompt_chars: 0,
  max_candidate_text_chars: 0,
  candidate_ttl_minutes: 30,
  condition_rules: [],
  sentence_trailing_fillers: [],
  question_endings: [],
  verdict_phrases: { ok: [], tweak: [], redo: [], no: [] },
  verdict_fillers: [],
};

/**
 * NFKC width-folded with whitespace collapsed: a run containing a line break
 * becomes one `\n` (a sentence boundary), any other run one space. Linear,
 * no regular expression.
 */
function collapse(text: string): string {
  let out = '';
  let pending: '' | ' ' | '\n' = '';
  for (const ch of text.normalize('NFKC')) {
    if (ch === '\n' || ch === '\r') pending = '\n';
    else if (ch.trim() === '') pending = pending || ' ';
    else {
      if (pending && out) out += pending;
      pending = '';
      out += ch;
    }
  }
  return out;
}

/** Collapsed and lower-cased. */
function fold(text: string): string {
  return collapse(text).toLowerCase();
}

const QUOTE_PAIRS: Record<string, string> = {
  '「': '」',
  '『': '』',
  '“': '”',
  '‘': '’',
  '"': '"',
};
/** Replaces quoted characters in the masked copy; never part of a phrase. */
const MASK = '\u0001';
const SENTENCE_END = new Set(['。', '!', '\n']);

/** The folded prompt with quoted characters masked; an unclosed quote masks to the end. */
function maskQuotes(folded: string): string {
  let closeQuote: string | null = null;
  let masked = '';
  for (const ch of folded) {
    if (closeQuote !== null) {
      masked += ch.length === 1 ? MASK : MASK.repeat(ch.length);
      if (ch === closeQuote) closeQuote = null;
    } else if (Object.hasOwn(QUOTE_PAIRS, ch)) {
      closeQuote = QUOTE_PAIRS[ch]!;
      masked += MASK;
    } else masked += ch;
  }
  return masked;
}

/**
 * Sentences of the folded prompt: `[start, end)` ranges with their masked
 * copy. Boundaries are found on the masked text, so punctuation inside a
 * quote never splits a sentence. A period ends a sentence only before a space
 * or the end (not "v1.2").
 */
function sentences(folded: string): Array<{ start: number; end: number; masked: string }> {
  const masked = maskQuotes(folded);
  const out: Array<{ start: number; end: number; masked: string }> = [];
  const push = (from: number, to: number) => {
    let a = from;
    let b = to;
    while (a < b && masked[a] === ' ') a += 1;
    while (b > a && masked[b - 1] === ' ') b -= 1;
    if (b > a) out.push({ start: a, end: b, masked: masked.slice(a, b) });
  };
  let from = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]!;
    const boundary =
      SENTENCE_END.has(ch) || (ch === '.' && (i + 1 === masked.length || masked[i + 1] === ' '));
    if (!boundary) continue;
    push(from, i);
    from = i + 1;
  }
  push(from, masked.length);
  return out;
}

function stripTrailing(text: string, fillers: readonly string[]): string[] {
  // Every form reached by peeling fillers off the end, the original first.
  const forms = [text];
  let current = text;
  for (let guard = 0; guard < 8; guard += 1) {
    const filler = fillers.find((f) => f && current.length > f.length && current.endsWith(f));
    if (!filler) break;
    current = current.slice(0, -filler.length).trim();
    forms.push(current);
  }
  return forms;
}

function rejectsWholePrompt(raw: string, folded: string): boolean {
  if (!folded) return true;
  // Code, slash commands and tags/injected context are never a person's verdict.
  if (raw.includes('`') || folded.startsWith('/') || folded.startsWith('<')) return true;
  // Any question mark: the person is asking, not stating.
  return folded.includes('?');
}

/** Words of a folded text, split on spaces and punctuation, joined by one space. */
function verdictWords(folded: string, fillers: ReadonlySet<string>): string {
  return folded
    .split(/[\s,、。.!~〜…]+/u)
    .map((s) => s.trim())
    .filter((s) => s && !fillers.has(s))
    .join(' ');
}

function detectVerdict(
  folded: string,
  policy: AcceptanceCandidatePolicy
): AcceptanceCandidateVerdictWord | null {
  if (folded.length > policy.max_verdict_prompt_chars) return null;
  const fillers = new Set(policy.verdict_fillers.map(fold));
  const words = verdictWords(folded, fillers);
  if (!words) return null;
  const forms = stripTrailing(words, [...fillers]);
  for (const word of ['tweak', 'redo', 'no', 'ok'] as const) {
    // Phrases are normalized the same way, so "looks good, ship it" matches.
    const phrases = new Set(
      policy.verdict_phrases[word].map((p) => verdictWords(fold(p), new Set()))
    );
    if (forms.some((form) => phrases.has(form))) return word;
  }
  return null;
}

function trimTerminators(text: string): string {
  let end = text.length;
  while (end > 0 && '。.!'.includes(text[end - 1]!)) end -= 1;
  return text.slice(0, end).trim();
}

function detectCondition(
  raw: string,
  folded: string,
  policy: AcceptanceCandidatePolicy
): string | null {
  if (folded.length > policy.max_condition_prompt_chars) return null;
  const rules = policy.condition_rules.map((rule) => ({
    starts: rule.starts_with ? fold(rule.starts_with) : '',
    ends: rule.ends_with ? fold(rule.ends_with) : '',
  }));
  const questionEndings = policy.question_endings.map(fold);
  const fillers = policy.sentence_trailing_fillers.map(fold);
  // Sentences are found on the folded text; the candidate keeps the person's
  // own characters, so the original is re-sliced with the same boundaries.
  const original = collapse(raw);
  for (const sentence of sentences(folded)) {
    const masked = sentence.masked;
    if (questionEndings.some((q) => masked.endsWith(q))) continue;
    const forms = stripTrailing(masked, fillers);
    // The marker frames the condition: at least two characters of it remain.
    const hit = rules.some((rule) =>
      forms.some(
        (form) =>
          (!rule.starts || form.startsWith(rule.starts)) &&
          (!rule.ends || form.endsWith(rule.ends)) &&
          form.length >= rule.starts.length + rule.ends.length + 2
      )
    );
    if (!hit) continue;
    const source = original.length === folded.length ? original : folded;
    const text = trimTerminators(source.slice(sentence.start, sentence.end));
    if (!text || text.length > policy.max_candidate_text_chars) return null;
    return text;
  }
  return null;
}

/**
 * The acceptance condition or verdict the prompt states, or null. Pure: the
 * same prompt and policy always give the same answer.
 */
export function detectAcceptanceCandidate(
  prompt: unknown,
  policy: AcceptanceCandidatePolicy
): DetectedAcceptanceCandidate | null {
  if (typeof prompt !== 'string') return null;
  const folded = fold(prompt);
  if (rejectsWholePrompt(prompt, folded)) return null;
  const verdict = detectVerdict(folded, policy);
  if (verdict) return { kind: 'verdict', verdict };
  const text = detectCondition(prompt, folded, policy);
  return text ? { kind: 'condition', text } : null;
}

/** Audit action of a captured candidate (written by the prompt hook). */
export const ACCEPTANCE_CANDIDATE_ACTION = SESSION_HOOK_AUDIT_ACTION.acceptanceCandidate;
/** Audit action that confirms or dismisses a candidate; a candidate is resolved once. */
export const ACCEPTANCE_CANDIDATE_RESOLVED_ACTION = 'acceptance_candidate_resolved';

export type AcceptanceCandidateTarget =
  { scope: 'mission'; mission_id: string } | { scope: 'session' };

export type AcceptanceCandidateStatus =
  /** The newest candidate of its kind in its host session, unresolved and unexpired. */
  | 'pending'
  | 'confirmed'
  | 'rejected'
  | 'expired'
  /** A newer candidate of the same kind and host session replaced it before it was resolved. */
  | 'superseded';

export interface AcceptanceCandidate {
  id: string;
  captured_at: string;
  expires_at: string;
  kind: 'condition' | 'verdict';
  /** The condition in the person's words; null when withheld (non-public target) or a verdict. */
  text: string | null;
  verdict: AcceptanceCandidateVerdictWord | null;
  /** The target is not public, so the condition text was not stored. */
  text_withheld: boolean;
  host_session: string;
  host: string;
  target: AcceptanceCandidateTarget;
  status: AcceptanceCandidateStatus;
}

/** The subset of an audit entry the projection reads. */
export interface AcceptanceCandidateAuditEntry {
  id?: string;
  /** Who wrote the row; a candidate counts only when the prompt hook wrote it. */
  agentId?: string;
  timestamp: string;
  action: string;
  tenantSlug?: string;
  metadata?: Record<string, unknown>;
}

const VERDICT_WORDS = new Set<string>(['ok', 'tweak', 'redo', 'no']);

function candidateRow(
  entry: AcceptanceCandidateAuditEntry
): Omit<AcceptanceCandidate, 'status'> | null {
  const m = entry.metadata;
  if (entry.action !== ACCEPTANCE_CANDIDATE_ACTION || !m || !entry.id) return null;
  // Best-effort provenance: only rows written under a session-hook agent id
  // count. The audit chain sits in the agent's container, so a deliberate
  // forgery stays possible but visible; confirmation still needs the person.
  if (typeof entry.agentId !== 'string' || !SESSION_HOOK_AGENT_IDS.includes(entry.agentId))
    return null;
  const kind = m.candidate_kind;
  if (kind !== 'condition' && kind !== 'verdict') return null;
  if (typeof m.host_session !== 'string' || !m.host_session) return null;
  if (typeof m.expires_at !== 'string') return null;
  const verdict =
    kind === 'verdict' && typeof m.verdict === 'string' && VERDICT_WORDS.has(m.verdict)
      ? (m.verdict as AcceptanceCandidateVerdictWord)
      : null;
  if (kind === 'verdict' && !verdict) return null;
  const missionId = typeof m.mission_id === 'string' && m.mission_id ? m.mission_id : null;
  return {
    id: entry.id,
    captured_at: entry.timestamp,
    expires_at: m.expires_at,
    kind,
    text: kind === 'condition' && typeof m.text === 'string' && m.text ? m.text : null,
    verdict,
    text_withheld: m.text_withheld === true,
    host_session: m.host_session,
    host: typeof m.host === 'string' ? m.host : 'unknown',
    target: missionId ? { scope: 'mission', mission_id: missionId } : { scope: 'session' },
  };
}

/**
 * Every candidate in the entries with its status at `now`, oldest first.
 * Tenant-bound rows are skipped: candidates belong to the operator's own
 * untenanted session view.
 */
export function projectAcceptanceCandidates(
  entries: readonly AcceptanceCandidateAuditEntry[],
  now: Date
): AcceptanceCandidate[] {
  const resolved = new Map<string, 'confirmed' | 'rejected'>();
  const rows: Array<Omit<AcceptanceCandidate, 'status'>> = [];
  for (const entry of entries) {
    if (entry.tenantSlug) continue;
    if (entry.action === ACCEPTANCE_CANDIDATE_RESOLVED_ACTION) {
      const id = entry.metadata?.candidate_id;
      const resolution = entry.metadata?.resolution;
      if (typeof id === 'string' && (resolution === 'confirmed' || resolution === 'rejected'))
        if (!resolved.has(id)) resolved.set(id, resolution);
      continue;
    }
    const row = candidateRow(entry);
    if (row) rows.push(row);
  }
  rows.sort((a, b) => a.captured_at.localeCompare(b.captured_at));
  // Supersede per (host session, kind): the person's answer to a condition
  // question never replaces the condition it answers.
  const key = (row: { host_session: string; kind: string }) =>
    `${row.kind}\u0000${row.host_session}`;
  const newest = new Map<string, string>();
  for (const row of rows) newest.set(key(row), row.id);
  const at = now.getTime();
  return rows.map((row) => {
    const done = resolved.get(row.id);
    const expires = Date.parse(row.expires_at);
    const status: AcceptanceCandidateStatus = done
      ? done
      : newest.get(key(row)) !== row.id
        ? 'superseded'
        : !Number.isFinite(expires) || at > expires || at < Date.parse(row.captured_at)
          ? 'expired'
          : 'pending';
    return { ...row, status };
  });
}

/** The newest pending candidate (either kind) of this host session, or null. */
export function pendingAcceptanceCandidate(
  entries: readonly AcceptanceCandidateAuditEntry[],
  hostSession: string,
  now: Date
): AcceptanceCandidate | null {
  if (!hostSession) return null;
  const pending = projectAcceptanceCandidates(entries, now).filter(
    (c) => c.status === 'pending' && c.host_session === hostSession
  );
  return pending[pending.length - 1] ?? null;
}
