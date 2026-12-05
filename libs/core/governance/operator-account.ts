import { t } from '../localization/t.js';
import type { SupportedLocale } from '../foundation/locale-normalize.js';
import {
  deriveVerdictState,
  renderVerdictLine,
  type OperatorVerdictState,
} from './operator-now.js';
import {
  projectAcceptanceCandidates,
  type AcceptanceCandidateStatus,
  type AcceptanceCandidateVerdictWord,
} from './acceptance-candidate.js';

/**
 * `kyberion why` / `kyberion explain` — the explanation half of the harness
 * accountability kernel (D1, D5: an extension of Result, not a new store).
 *
 * `why` records one decision rationale into the existing audit chain at the
 * moment the decision is made. `explain` is a pure projection that joins what
 * was asked, the rationale recorded, what was done and the state of the
 * missions touched in a window into one account a human can read. Nothing
 * here persists anything; the caller reads the stores and writes the record.
 */

export const RATIONALE_AUDIT_ACTION = 'agent.rationale';

/** The subset of an audit entry this projection reads. */
export interface ExplainAuditEntry {
  /** Audit entry id; candidates are named by it (`--confirm-candidate <id>`). */
  id?: string;
  timestamp: string;
  agentId: string;
  action: string;
  operation: string;
  metadata?: Record<string, unknown>;
}

export interface ExplainMissionSource {
  mission_id: string;
  status: string;
  goal: string | null;
  acceptance: string[];
  human_acceptance: boolean;
  history: Array<{ ts: string; event: string; note?: string }>;
  open_task_ids: string[];
  verification_method?: string;
  verdict?: { verdict: string; source: 'human' | 'relayed'; at: string } | null;
}

export interface ExplainSources {
  since: Date;
  until: Date;
  entries: ExplainAuditEntry[];
  missions: ExplainMissionSource[];
  /** Restrict the account to one mission (`explain <MISSION_ID>`). */
  mission_id?: string;
  /** The agent host's session; when set, only this session's session-scoped records show. */
  host_session?: string;
}

export type ExplainRemaining =
  | { kind: 'open_tasks'; mission_id: string; count: number }
  | { kind: 'acceptance_unconfirmed'; mission_id: string }
  | { kind: 'awaiting_verdict'; mission_id: string; silent: boolean }
  /** A session condition (light lane, no mission) with no verdict after it. */
  | { kind: 'session_awaiting_verdict' }
  /** A condition or verdict captured from a prompt waits for the person's confirmation. */
  | { kind: 'candidate_unconfirmed'; candidate_id: string }
  | { kind: 'no_rationale' };

/** One session-scoped acceptance record (light lane, no mission). */
export interface ExplainSessionAcceptance {
  ts: string;
  kind: 'condition' | 'verdict';
  /** The condition, or the verdict word. */
  text: string;
  source: 'human' | 'relayed';
  note: string | null;
}

/**
 * A condition or verdict captured from the person's prompt that was never
 * confirmed (acceptance-candidate.ts). Shown apart from the records: it is
 * what was heard, not what was agreed. Confirmed candidates are not listed —
 * the record they became is.
 */
export interface ExplainAcceptanceCandidate {
  ts: string;
  candidate_id: string;
  kind: 'condition' | 'verdict';
  /** Null for a verdict, or when the text was withheld (non-public target). */
  text: string | null;
  verdict: AcceptanceCandidateVerdictWord | null;
  status: Exclude<AcceptanceCandidateStatus, 'confirmed'>;
  mission_id: string | null;
}

export interface OperatorExplanation {
  window: { since: string; until: string };
  requests: Array<{ ts: string; text: string }>;
  rationale: Array<{ ts: string; actor: string; mission_id: string | null; reason: string }>;
  activity: { tool_calls: number; by_tool: Record<string, number>; files_changed: string[] };
  /** Session-scoped `goal` / `done` records in the window (light lane, no mission). */
  session_acceptance: ExplainSessionAcceptance[];
  /** Captured from prompts, not confirmed. */
  acceptance_candidates: ExplainAcceptanceCandidate[];
  missions: Array<{
    mission_id: string;
    status: string;
    goal: string | null;
    acceptance: string[];
    human_acceptance: boolean;
    events: Array<{ ts: string; event: string; note: string | null }>;
    open_tasks: number;
    verdict: OperatorVerdictState;
    verdict_source: 'human' | 'relayed' | null;
  }>;
  remaining: ExplainRemaining[];
}

export interface RationaleRecordInput {
  reason: string;
  actor: string;
  missionId?: string;
}

const REQUEST_ACTION = 'claude_code_user_prompt';
const TOOL_ACTION = 'claude_code_tool';
const MISSION_VERB_ACTION = 'mission.lifecycle_verb';
/** mission-acceptance.ts session records; kept as literals so this stays pure. */
const SESSION_CONDITION_ACTION = 'session.acceptance_condition';
const SESSION_VERDICT_ACTION = 'session.acceptance_verdict';
const MAX_TEXT = 120;

function clip(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

/** The audit record `kyberion why` appends. Validates the reason. */
export function buildRationaleAuditRecord(input: RationaleRecordInput): {
  agentId: string;
  action: string;
  operation: string;
  result: 'completed';
  metadata: Record<string, unknown>;
} {
  const reason = input.reason.replace(/\s+/gu, ' ').trim();
  if (!reason) throw new Error('A rationale needs a reason.');
  if (reason.length > 500)
    throw new Error('Keep a rationale to one line (500 characters at most).');
  return {
    agentId: input.actor,
    action: RATIONALE_AUDIT_ACTION,
    operation: input.missionId ? `why:${input.missionId}` : 'why',
    result: 'completed',
    metadata: { reason, ...(input.missionId ? { mission_id: input.missionId } : {}) },
  };
}

function inWindow(ts: string, since: Date, until: Date): boolean {
  const time = Date.parse(ts);
  return Number.isFinite(time) && time >= since.getTime() && time <= until.getTime();
}

function relativeFile(filePath: string, cwd: unknown): string {
  if (typeof cwd === 'string' && cwd && filePath.startsWith(`${cwd}/`)) {
    return filePath.slice(cwd.length + 1);
  }
  return filePath;
}

function missionOf(entry: ExplainAuditEntry): string | null {
  const meta = entry.metadata ?? {};
  const fromMeta = typeof meta.mission_id === 'string' ? meta.mission_id : meta.mission;
  if (typeof fromMeta === 'string' && fromMeta) return fromMeta;
  return null;
}

export function buildOperatorExplanation(sources: ExplainSources): OperatorExplanation {
  const { since, until } = sources;
  const entries = sources.entries
    .filter((e) => inWindow(e.timestamp, since, until))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const rationale = entries
    .filter((e) => e.action === RATIONALE_AUDIT_ACTION)
    .map((e) => ({
      ts: e.timestamp,
      actor: e.agentId,
      mission_id: missionOf(e),
      reason: String(e.metadata?.reason ?? ''),
    }))
    .filter((r) => r.reason && (!sources.mission_id || r.mission_id === sources.mission_id));

  const requests = sources.mission_id
    ? []
    : entries
        .filter(
          (e) => e.action === REQUEST_ACTION && typeof e.metadata?.prompt_summary === 'string'
        )
        .map((e) => ({ ts: e.timestamp, text: clip(String(e.metadata?.prompt_summary)) }))
        .filter((r) => r.text && !r.text.startsWith('<'));

  const sessionAcceptance: ExplainSessionAcceptance[] = sources.mission_id
    ? []
    : entries
        .filter((e) => e.action === SESSION_CONDITION_ACTION || e.action === SESSION_VERDICT_ACTION)
        .filter((e) => !sources.host_session || e.metadata?.host_session === sources.host_session)
        .map((e) => {
          const meta = e.metadata ?? {};
          const isCondition = e.action === SESSION_CONDITION_ACTION;
          return {
            ts: e.timestamp,
            kind: isCondition ? ('condition' as const) : ('verdict' as const),
            text: String((isCondition ? meta.condition : meta.verdict) ?? ''),
            source: meta.source === 'human' ? ('human' as const) : ('relayed' as const),
            note: typeof meta.note === 'string' && meta.note ? meta.note : null,
          };
        })
        .filter((r) => r.text);

  const acceptanceCandidates: ExplainAcceptanceCandidate[] = projectAcceptanceCandidates(
    entries,
    until
  )
    .filter((c) => !sources.host_session || c.host_session === sources.host_session)
    .filter((c) =>
      sources.mission_id
        ? c.target.scope === 'mission' && c.target.mission_id === sources.mission_id
        : true
    )
    .flatMap((c) =>
      c.status === 'confirmed'
        ? []
        : [
            {
              ts: c.captured_at,
              candidate_id: c.id,
              kind: c.kind,
              text: c.text,
              verdict: c.verdict,
              status: c.status,
              mission_id: c.target.scope === 'mission' ? c.target.mission_id : null,
            },
          ]
    );

  const byTool: Record<string, number> = {};
  const files: string[] = [];
  let toolCalls = 0;
  if (!sources.mission_id) {
    for (const e of entries) {
      if (e.action !== TOOL_ACTION) continue;
      toolCalls += 1;
      const tool = String(e.metadata?.tool ?? e.operation ?? 'unknown');
      byTool[tool] = (byTool[tool] ?? 0) + 1;
      const filePath = e.metadata?.file_path;
      if (typeof filePath === 'string' && filePath) {
        const rel = relativeFile(filePath, e.metadata?.cwd);
        const at = files.indexOf(rel);
        if (at >= 0) files.splice(at, 1);
        files.push(rel);
      }
    }
  }

  const touched = new Set(
    entries
      .filter((e) => e.action === MISSION_VERB_ACTION || e.action === RATIONALE_AUDIT_ACTION)
      .map(missionOf)
      .filter((id): id is string => Boolean(id))
  );
  const missions = sources.missions
    .filter((m) =>
      sources.mission_id
        ? m.mission_id === sources.mission_id
        : m.status === 'active' ||
          touched.has(m.mission_id) ||
          m.history.some((h) => inWindow(h.ts, since, until))
    )
    .sort((a, b) => a.mission_id.localeCompare(b.mission_id))
    .map((m) => ({
      mission_id: m.mission_id,
      status: m.status,
      goal: m.goal,
      acceptance: m.acceptance,
      human_acceptance: m.human_acceptance,
      events: m.history
        .filter((h) => inWindow(h.ts, since, until))
        .map((h) => ({ ts: h.ts, event: h.event, note: h.note ?? null })),
      open_tasks: m.open_task_ids.length,
      verdict: deriveVerdictState(
        {
          verdict: m.verdict ?? null,
          status: m.status,
          verification_method: m.verification_method,
          last_event_at: m.history[m.history.length - 1]?.ts,
        },
        until
      ),
      verdict_source: m.verdict?.source ?? null,
    }));

  const remaining: ExplainRemaining[] = [];
  for (const m of missions) {
    if (m.open_tasks > 0)
      remaining.push({ kind: 'open_tasks', mission_id: m.mission_id, count: m.open_tasks });
    if (!m.human_acceptance)
      remaining.push({ kind: 'acceptance_unconfirmed', mission_id: m.mission_id });
    else if (m.verdict === 'awaiting' || m.verdict === 'silent')
      remaining.push({
        kind: 'awaiting_verdict',
        mission_id: m.mission_id,
        silent: m.verdict === 'silent',
      });
  }
  const lastSession = sessionAcceptance[sessionAcceptance.length - 1];
  if (lastSession?.kind === 'condition') remaining.push({ kind: 'session_awaiting_verdict' });
  for (const c of acceptanceCandidates)
    if (c.status === 'pending')
      remaining.push({ kind: 'candidate_unconfirmed', candidate_id: c.candidate_id });
  const worked = toolCalls > 0 || missions.some((m) => m.events.length > 0);
  if (worked && rationale.length === 0) remaining.push({ kind: 'no_rationale' });

  return {
    window: { since: since.toISOString(), until: until.toISOString() },
    requests,
    rationale,
    activity: { tool_calls: toolCalls, by_tool: byTool, files_changed: files },
    session_acceptance: sessionAcceptance,
    acceptance_candidates: acceptanceCandidates,
    missions,
    remaining,
  };
}

const MAX_FILES_SHOWN = 8;
const MAX_EVENTS_SHOWN = 6;

function hhmm(ts: string): string {
  return ts.slice(11, 16);
}

function remainingLine(item: ExplainRemaining, locale: SupportedLocale): string {
  switch (item.kind) {
    case 'open_tasks':
      return t(
        'cli:explain_remaining_open_tasks',
        { mission: item.mission_id, count: String(item.count) },
        locale
      );
    case 'acceptance_unconfirmed':
      return t('cli:explain_remaining_acceptance', { mission: item.mission_id }, locale);
    case 'awaiting_verdict':
      return t(
        item.silent ? 'cli:explain_remaining_silent' : 'cli:explain_remaining_verdict',
        { mission: item.mission_id },
        locale
      );
    case 'session_awaiting_verdict':
      return t('cli:explain_remaining_session_verdict', undefined, locale);
    case 'candidate_unconfirmed':
      return t('cli:explain_remaining_candidate', { id: item.candidate_id }, locale);
    case 'no_rationale':
      return t('cli:explain_remaining_no_rationale', undefined, locale);
  }
}

const SESSION_VERDICT_KEYS = {
  accepted: 'cli:verdict_accepted',
  accepted_with_edits: 'cli:verdict_accepted_with_edits',
  reworked: 'cli:verdict_reworked',
  rejected: 'cli:verdict_rejected',
} as const;

function sessionAcceptanceLine(item: ExplainSessionAcceptance, locale: SupportedLocale): string {
  if (item.kind === 'condition')
    return t('cli:explain_session_condition', { condition: clip(item.text) }, locale);
  const key = Object.hasOwn(SESSION_VERDICT_KEYS, item.text)
    ? SESSION_VERDICT_KEYS[item.text as keyof typeof SESSION_VERDICT_KEYS]
    : undefined;
  const verdict = key ? t(key, undefined, locale) : item.text;
  const line =
    item.source === 'relayed'
      ? t('cli:now_verdict_relayed', { verdict }, locale)
      : t('cli:now_verdict', { verdict }, locale);
  return `${line.trim()}${item.note ? ` — ${clip(item.note)}` : ''}`;
}

const CANDIDATE_VERDICT_KEYS = {
  ok: 'cli:verdict_accepted',
  tweak: 'cli:verdict_accepted_with_edits',
  redo: 'cli:verdict_reworked',
  no: 'cli:verdict_rejected',
} as const;

const CANDIDATE_STATUS_KEYS = {
  pending: 'cli:explain_candidate_status_pending',
  rejected: 'cli:explain_candidate_status_rejected',
  expired: 'cli:explain_candidate_status_expired',
  superseded: 'cli:explain_candidate_status_superseded',
} as const;

function candidateLine(item: ExplainAcceptanceCandidate, locale: SupportedLocale): string {
  const what =
    item.kind === 'verdict' && item.verdict
      ? t(
          'cli:explain_candidate_verdict',
          { verdict: t(CANDIDATE_VERDICT_KEYS[item.verdict], undefined, locale) },
          locale
        )
      : item.text
        ? t('cli:explain_candidate_condition', { condition: clip(item.text) }, locale)
        : t('cli:explain_candidate_condition_withheld', undefined, locale);
  const tag = item.mission_id ? `[${item.mission_id}] ` : '';
  return `${tag}${what} — ${t(CANDIDATE_STATUS_KEYS[item.status], { id: item.candidate_id }, locale)}`;
}

/** One plain-language account for the human who asked "what were you doing?". */
export function renderOperatorExplanationText(
  account: OperatorExplanation,
  options: { locale?: SupportedLocale } = {}
): string {
  const locale = options.locale ?? 'en';
  const window = account.window;
  const lines: string[] = [
    t(
      'cli:explain_title',
      {
        since: window.since.slice(0, 16).replace('T', ' '),
        until: window.until.slice(0, 16).replace('T', ' '),
      },
      locale
    ),
  ];

  if (account.requests.length > 0) {
    lines.push(t('cli:explain_requests_title', undefined, locale));
    for (const r of account.requests) lines.push(`  - ${hhmm(r.ts)} ${r.text}`);
  }

  lines.push(t('cli:explain_rationale_title', undefined, locale));
  if (account.rationale.length === 0) {
    lines.push(`  - ${t('cli:explain_none', undefined, locale)}`);
  }
  for (const r of account.rationale) {
    const tag = r.mission_id ? `[${r.mission_id}] ` : '';
    lines.push(`  - ${hhmm(r.ts)} ${tag}${r.reason}`);
  }

  if (account.activity.tool_calls > 0) {
    lines.push(t('cli:explain_activity_title', undefined, locale));
    const tools = Object.entries(account.activity.by_tool)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tool, count]) => `${tool} ${count}`)
      .join(', ');
    lines.push(
      `  - ${t('cli:explain_activity_tools', { count: String(account.activity.tool_calls), tools }, locale)}`
    );
    const files = account.activity.files_changed;
    if (files.length > 0) {
      const shown = files.slice(-MAX_FILES_SHOWN);
      const more = files.length - shown.length;
      lines.push(
        `  - ${t('cli:explain_activity_files', { files: shown.join(', ') }, locale)}` +
          (more > 0 ? ` ${t('cli:explain_more', { count: String(more) }, locale)}` : '')
      );
    }
  }

  if (account.session_acceptance.length > 0) {
    lines.push(t('cli:explain_session_title', undefined, locale));
    for (const item of account.session_acceptance)
      lines.push(`  - ${hhmm(item.ts)} ${sessionAcceptanceLine(item, locale)}`);
  }

  if (account.acceptance_candidates.length > 0) {
    lines.push(t('cli:explain_candidates_title', undefined, locale));
    for (const item of account.acceptance_candidates)
      lines.push(`  - ${hhmm(item.ts)} ${candidateLine(item, locale)}`);
  }

  for (const m of account.missions) {
    lines.push(t('cli:explain_mission_line', { mission: m.mission_id, status: m.status }, locale));
    if (m.goal) lines.push(`  ${t('cli:explain_mission_goal', { goal: m.goal }, locale)}`);
    if (m.acceptance.length > 0) {
      const key = m.human_acceptance
        ? 'cli:now_acceptance_human'
        : 'cli:now_acceptance_unconfirmed';
      lines.push(t(key, { criteria: m.acceptance.join(' / ') }, locale));
    }
    const verdictLine = renderVerdictLine(m.verdict, m.verdict_source, locale);
    if (verdictLine) lines.push(verdictLine);
    const events = m.events.slice(-MAX_EVENTS_SHOWN);
    for (const e of events) {
      lines.push(`    ${hhmm(e.ts)} ${e.event}${e.note ? ` — ${clip(e.note)}` : ''}`);
    }
  }

  lines.push(t('cli:explain_remaining_title', undefined, locale));
  if (account.remaining.length === 0) {
    lines.push(`  - ${t('cli:explain_none', undefined, locale)}`);
  }
  for (const item of account.remaining) lines.push(`  - ${remainingLine(item, locale)}`);
  return lines.join('\n');
}
