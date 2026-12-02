/**
 * Password-class prompt detection for PTY sessions (PTY-01).
 *
 * A PTY waiting at `[sudo] password for x:` is a human gate, not a failure:
 * the session stays alive and the poll reports `awaiting_human_actuation`
 * with a `secret_prompt` pause (shared XC-01 contract). The prompt text is
 * the only thing recorded — never what is typed after it.
 */
import {
  createHumanActuationPause,
  HUMAN_ACTUATION_STATUS,
  type HumanActuationPause,
} from '@agent/core/contracts/human-actuation';
import {
  clearHumanActuationGate,
  recordHumanActuationGate,
} from '@agent/core/surface/operator-gate-record';

/** `purpose` a side-channel entry must carry to be accepted by a PTY sealed write (PTY-02). */
export const TERMINAL_SECRET_CHANNEL_PURPOSE = 'terminal:write';

/** How long a secret-prompt pause may wait for the operator before it is reported expired. */
export const TERMINAL_SECRET_PROMPT_TTL_MS = 10 * 60_000;

const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex -- stripping terminal escape sequences is the point
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/gu;

const SECRET_WORD =
  /\b(?:pass(?:word|phrase|code)|passwd|pin|secret|api[ _-]?key|access[ _-]?token|auth(?:entication)?[ _-]?token)\b/iu;

/** A shell prompt line that asks for a value and stops (colon / question mark). */
const PROMPT_TERMINATOR = /[:?]\s*$/u;
const MAX_PROMPT_LINE = 160;

export interface SecretPromptDetection {
  /** The prompt line as shown (ANSI stripped, trimmed). Safe to project. */
  prompt: string;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/**
 * Return the prompt when the *last* visible line of `output` is a
 * password-class prompt. Only the tail counts: a log line that merely
 * mentions "password" mid-output, or a prompt already answered by later
 * output, is not a pause.
 */
export function detectSecretPrompt(output: string): SecretPromptDetection | null {
  if (!output) return null;
  const clean = stripAnsi(output).replace(/\r(?!\n)/gu, '\n');
  // A real prompt waits with no trailing newline; if the output ends in a
  // newline the last line is empty and the program has already moved past it.
  const lines = clean.split(/\r?\n/u);
  const last = (lines[lines.length - 1] ?? '').trim();
  if (!last || last.length > MAX_PROMPT_LINE) return null;
  if (!PROMPT_TERMINATOR.test(last)) return null;
  if (!SECRET_WORD.test(last)) return null;
  return { prompt: last };
}

export interface TerminalSecretPromptPause {
  status: typeof HUMAN_ACTUATION_STATUS;
  pause_kind: 'secret_prompt';
  pause: HumanActuationPause;
  prompt: string;
}

export function buildTerminalSecretPromptPause(
  sessionId: string,
  prompt: string,
  now: Date = new Date()
): TerminalSecretPromptPause {
  const pause = createHumanActuationPause({
    kind: 'secret_prompt',
    reason: `Terminal session ${sessionId} is waiting at a password-class prompt: ${prompt}`,
    resume_check: 'session output continues past the secret prompt',
    resume_command:
      `pnpm terminal secret-stage | then write with secret_channel_id; ` +
      `pnpm terminal resume ${sessionId} --observation "prompt cleared"`,
    requested_at: now,
    ttl_ms: TERMINAL_SECRET_PROMPT_TTL_MS,
  });
  try {
    recordHumanActuationGate({
      id: `terminal-secret-prompt-${sessionId}`,
      pause,
      source: 'terminal-actuator',
    });
  } catch {
    // Advisory only.
  }
  return {
    status: HUMAN_ACTUATION_STATUS,
    pause_kind: 'secret_prompt',
    pause,
    prompt,
  };
}

export interface TerminalSecretPromptResume {
  resumed: boolean;
  was_paused: boolean;
  reason:
    | 'no_active_pause'
    | 'session_not_running'
    | 'prompt_still_present'
    | 'no_evidence'
    | 'prompt_gone';
  source?: 'observation' | 'buffer';
  /** Present when the pause remains active. */
  pause?: TerminalSecretPromptPause;
}

/**
 * Per-process memory of which sessions are paused at a secret prompt.
 *
 * A drain-mode poll consumes the buffer, so the prompt would be invisible on
 * the next poll; remembering the pause keeps the session reporting
 * `awaiting_human_actuation` until the prompt is answered.
 */
export class TerminalSecretPromptTracker {
  private readonly paused = new Map<string, TerminalSecretPromptPause>();

  get(sessionId: string): TerminalSecretPromptPause | undefined {
    return this.paused.get(sessionId);
  }

  /**
   * Fold one poll result in. Returns the active pause, or null when the
   * session is not (or is no longer) at a secret prompt.
   */
  observe(
    sessionId: string,
    output: string,
    options: { sessionRunning: boolean; now?: Date } = { sessionRunning: true }
  ): TerminalSecretPromptPause | null {
    const now = options.now ?? new Date();
    if (!options.sessionRunning) {
      this.clearGate(sessionId);
      this.paused.delete(sessionId);
      return null;
    }
    const detected = detectSecretPrompt(output);
    if (detected) {
      const existing = this.paused.get(sessionId);
      if (existing && existing.prompt === detected.prompt) return existing;
      const pause = buildTerminalSecretPromptPause(sessionId, detected.prompt, now);
      this.paused.set(sessionId, pause);
      return pause;
    }
    const existing = this.paused.get(sessionId);
    if (!existing) return null;
    // Any new output that is not itself a prompt means the prompt was answered.
    if (stripAnsi(output).trim().length > 0) {
      this.clearGate(sessionId);
      this.paused.delete(sessionId);
      return null;
    }
    return existing;
  }

  /**
   * PTY-03: explicit resume. Clears the pause only on evidence the prompt is
   * gone — an operator/agent `observation` of the session tail, or the live
   * buffer tail. Drain-mode polls empty the buffer, so an empty tail proves
   * nothing and the pause stays until an observation is supplied.
   */
  resume(
    sessionId: string,
    options: { observation?: string; bufferTail?: string; sessionRunning: boolean }
  ): TerminalSecretPromptResume {
    const existing = this.paused.get(sessionId);
    if (!existing) return { resumed: false, was_paused: false, reason: 'no_active_pause' };
    if (!options.sessionRunning) {
      this.clearGate(sessionId);
      this.paused.delete(sessionId);
      return { resumed: true, was_paused: true, reason: 'session_not_running' };
    }
    const source = options.observation !== undefined ? 'observation' : 'buffer';
    const evidence = options.observation !== undefined ? options.observation : options.bufferTail;
    if (evidence !== undefined && detectSecretPrompt(evidence)) {
      return {
        resumed: false,
        was_paused: true,
        reason: 'prompt_still_present',
        source,
        pause: existing,
      };
    }
    if (source === 'buffer' && stripAnsi(evidence ?? '').trim().length === 0) {
      return { resumed: false, was_paused: true, reason: 'no_evidence', source, pause: existing };
    }
    this.clearGate(sessionId);
    this.paused.delete(sessionId);
    return { resumed: true, was_paused: true, reason: 'prompt_gone', source };
  }

  /** Called after a sealed write answered the prompt. */
  resolve(sessionId: string): TerminalSecretPromptPause | undefined {
    const existing = this.paused.get(sessionId);
    this.clearGate(sessionId);
    this.paused.delete(sessionId);
    return existing;
  }

  private clearGate(sessionId: string): void {
    try {
      clearHumanActuationGate(`terminal-secret-prompt-${sessionId}`);
    } catch {
      // Advisory ledger only.
    }
  }

  clear(): void {
    this.paused.clear();
  }
}
