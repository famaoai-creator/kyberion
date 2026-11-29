/**
 * Long-session nudge for host CLI hooks (Claude Code / Devin).
 *
 * Context cost grows with session length × turns. The weekly usage report
 * found single sessions with thousands of recorded events; this keeps a tiny
 * per-session counter (prompts + audited tool events) so the
 * UserPromptSubmit hook can suggest a handoff + `/clear` once a session runs
 * long — without scanning the audit chain on every prompt.
 *
 * State: one small JSON file per host session under
 * `active/shared/runtime/session-length/` (14-day retention entry). Counters
 * are approximate by design: parallel tool hooks of one session can race on
 * the read-modify-write and drop an increment, which only delays the nudge.
 * Every entry point is fail-open — a broken counter must never fail a hook.
 */

import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '../foundation/json.js';
import { nowIso } from '../foundation/time.js';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeMkdir, safeReadFile, safeWriteFile } from '../secure-io.js';

/** Prompts in one session after which the hook suggests a handoff. */
export const SESSION_LENGTH_PROMPT_THRESHOLD = 150;
/** Audited tool events (Bash/Write/Edit…) in one session after which the hook suggests a handoff. */
export const SESSION_LENGTH_TOOL_THRESHOLD = 1500;
/** Once over a threshold, repeat the hint at most every this many prompts. */
export const SESSION_LENGTH_RENUDGE_EVERY_PROMPTS = 25;

const STATE_VERSION = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

export interface SessionLengthState {
  version: 1;
  session_id: string;
  prompts: number;
  tool_events: number;
  /** Prompt count at which the last hint was emitted; null = never nudged. */
  last_nudged_prompt: number | null;
  updated_at: string;
}

function normalizeKey(provider: string, sessionId: unknown): string | null {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  const host = String(provider || '').trim();
  if (!id || !SESSION_ID_PATTERN.test(id) || !/^[a-z0-9-]{1,32}$/u.test(host)) return null;
  return `${host}-${id}`;
}

export function sessionLengthStatePath(provider: string, sessionId: unknown): string | null {
  const key = normalizeKey(provider, sessionId);
  return key ? pathResolver.shared(`runtime/session-length/${key}.json`) : null;
}

function count(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function loadState(filePath: string, sessionId: string): SessionLengthState {
  const fresh: SessionLengthState = {
    version: STATE_VERSION,
    session_id: sessionId,
    prompts: 0,
    tool_events: 0,
    last_nudged_prompt: null,
    updated_at: nowIso(),
  };
  try {
    const raw = readJsonIfPresent<Record<string, unknown>>(filePath);
    if (!raw || raw.version !== STATE_VERSION || raw.session_id !== sessionId) return fresh;
    return {
      ...fresh,
      prompts: count(raw.prompts),
      tool_events: count(raw.tool_events),
      last_nudged_prompt:
        raw.last_nudged_prompt === null || raw.last_nudged_prompt === undefined
          ? null
          : count(raw.last_nudged_prompt),
    };
  } catch {
    return fresh;
  }
}

function saveState(filePath: string, state: SessionLengthState): void {
  const dir = path.dirname(filePath);
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
  writeJson(filePath, { ...state, updated_at: nowIso() });
}

/**
 * Pure decision: should this prompt carry the handoff hint? True when a
 * threshold is crossed and the last hint is at least
 * SESSION_LENGTH_RENUDGE_EVERY_PROMPTS prompts old (or none was given).
 */
export function shouldNudgeSessionLength(state: SessionLengthState): boolean {
  const over =
    state.prompts >= SESSION_LENGTH_PROMPT_THRESHOLD ||
    state.tool_events >= SESSION_LENGTH_TOOL_THRESHOLD;
  if (!over) return false;
  return (
    state.last_nudged_prompt === null ||
    state.prompts - state.last_nudged_prompt >= SESSION_LENGTH_RENUDGE_EVERY_PROMPTS
  );
}

export function formatSessionLengthHint(
  state: SessionLengthState,
  handoffPath?: string | null
): string {
  const handoff = handoffPath
    ? `handoff brief auto-written to ${handoffPath} — pick it up next session;`
    : 'write a short handoff note (goal, state, next step, open files) and';
  return (
    `This session is long (${state.prompts} prompts, ${state.tool_events} tool events): ` +
    `${handoff} /clear to cap context cost.`
  );
}

const HANDOFF_MEMORY_ENTRY_LIMIT = 8;
const HANDOFF_NOW_SECTIONS = ['Current Focus', 'Next Action', 'Context'] as const;
const MISSION_FOCUS_PATH_SEGMENTS = 'runtime/current_mission_focus.json';

/** Section bodies of a `## Heading` markdown face, keyed by heading text. */
function handoffFaceSections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | null = null;
  for (const line of markdown.split(/\r?\n/u)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if (heading) {
      current = heading;
      if (!sections.has(current)) sections.set(current, '');
      continue;
    }
    if (current) sections.set(current, `${sections.get(current)}${line}\n`);
  }
  for (const [key, value] of sections) sections.set(key, value.trim());
  return sections;
}

function readFaceText(filePath: string): string | null {
  if (!safeExistsSync(filePath)) return null;
  const text = safeReadFile(filePath, { encoding: 'utf8' });
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed || null;
}

export function sessionHandoffBriefPath(provider: string, sessionId: unknown): string | null {
  const key = normalizeKey(provider, sessionId);
  return key ? pathResolver.shared(`runtime/session-length/${key}-handoff.md`) : null;
}

/**
 * CTX_MANAGEMENT REQ-4: the nudge used to only *suggest* a handoff note —
 * a long session that ignored the suggestion left no artifact and the next
 * session restarted blind. Now writes a deterministic continuation brief
 * (session counters, focused mission, the mission's NOW face + MEMORY
 * bullets, resume pointer) next to the counter so the 14-day retention on
 * `runtime/session-length/` covers it too. Returns the written path, or
 * null when nothing useful could be captured. Never throws.
 */
export function writeSessionHandoffBrief(
  provider: string,
  sessionId: unknown,
  state: SessionLengthState
): string | null {
  try {
    const filePath = sessionHandoffBriefPath(provider, sessionId);
    if (!filePath) return null;
    const key = normalizeKey(provider, sessionId);
    const lines: string[] = [
      `# Session Handoff — ${key}`,
      '',
      `> Auto-written when the session-length nudge fired. Updated: ${nowIso()}`,
      '',
      '## Session',
      '',
      `- Provider: ${provider}`,
      `- Session: ${sessionId}`,
      `- Counters: ${state.prompts} prompts / ${state.tool_events} tool events`,
      '',
    ];

    const focus = readJsonIfPresent<{ mission_id?: string }>(
      pathResolver.shared(MISSION_FOCUS_PATH_SEGMENTS)
    );
    const missionId = typeof focus?.mission_id === 'string' ? focus.mission_id.toUpperCase() : null;
    if (missionId) {
      lines.push(
        '## Focused mission',
        '',
        `- ${missionId} (resume: \`pnpm mission resume ${missionId}\`)`,
        ''
      );
      const missionDir = pathResolver.volatile('mission', missionId);

      const nowText = readFaceText(path.join(missionDir, 'NOW.md'));
      if (nowText) {
        const sections = handoffFaceSections(nowText);
        const found: string[] = [];
        for (const name of HANDOFF_NOW_SECTIONS) {
          const body = sections.get(name);
          if (body) found.push(`- ${name}: ${body.replace(/\s+/g, ' ')}`);
        }
        if (found.length > 0) {
          lines.push('## Mission NOW face', '', ...found, '');
        }
      }

      const memoryText = readFaceText(path.join(missionDir, 'MEMORY.md'));
      if (memoryText) {
        const bullets = memoryText
          .split(/\r?\n/u)
          .map((line) => /^[-*]\s+(.+?)\s*$/.exec(line)?.[1])
          .filter((entry): entry is string => Boolean(entry))
          .slice(0, HANDOFF_MEMORY_ENTRY_LIMIT);
        if (bullets.length > 0) {
          lines.push('## Mission MEMORY', '');
          for (const bullet of bullets) lines.push(`- ${bullet}`);
          lines.push('');
        }
      }
    }

    lines.push(
      '## Resume',
      '',
      missionId
        ? `- \`pnpm mission resume ${missionId}\` — NOW.md/MEMORY.md in the mission dir carry the continuity state.`
        : '- Re-run the task in a fresh session; the counters above show this session was long-running.',
      ''
    );

    const dir = path.dirname(filePath);
    if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
    safeWriteFile(filePath, lines.join('\n'));
    writeJson(`${filePath}.json`, {
      written_at: nowIso(),
      provider,
      session_id: sessionId,
      mission_id: missionId,
      prompts: state.prompts,
      tool_events: state.tool_events,
    });
    return filePath;
  } catch {
    return null;
  }
}

/**
 * Count one user prompt and return the handoff hint line when due, else null.
 * Never throws.
 */
export function recordSessionPromptForNudge(provider: string, sessionId: unknown): string | null {
  try {
    const filePath = sessionLengthStatePath(provider, sessionId);
    if (!filePath) return null;
    const state = loadState(filePath, String(sessionId).trim());
    state.prompts += 1;
    const nudge = shouldNudgeSessionLength(state);
    if (nudge) state.last_nudged_prompt = state.prompts;
    saveState(filePath, state);
    if (!nudge) return null;
    const briefPath = writeSessionHandoffBrief(provider, sessionId, state);
    const displayPath = briefPath
      ? path.relative(pathResolver.rootDir(), briefPath).split(path.sep).join('/')
      : null;
    return formatSessionLengthHint(state, displayPath);
  } catch {
    return null;
  }
}

/** Count one audited tool event for the session. Never throws. */
export function recordSessionToolEventForNudge(provider: string, sessionId: unknown): void {
  try {
    const filePath = sessionLengthStatePath(provider, sessionId);
    if (!filePath) return;
    const state = loadState(filePath, String(sessionId).trim());
    state.tool_events += 1;
    saveState(filePath, state);
  } catch {
    // best-effort; never fail the hook on a counter
  }
}

/** Read the current counters (tests, diagnostics). Null when the session id is unusable. */
export function loadSessionLengthState(
  provider: string,
  sessionId: unknown
): SessionLengthState | null {
  const filePath = sessionLengthStatePath(provider, sessionId);
  return filePath ? loadState(filePath, String(sessionId).trim()) : null;
}
