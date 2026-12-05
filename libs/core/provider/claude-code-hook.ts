import { auditChain } from '../governance/audit-chain.js';
import { devinHostSession } from '../governance/approval-host-prompt.js';
import {
  approvalDecisionInCommand,
  approvalHostPromptInput,
  prepareApprovalHostPrompt,
} from './approval-decision-prompt.js';
import {
  acceptanceStatementInCommand,
  prepareAcceptanceHostPrompt,
} from './acceptance-decision-prompt.js';
import {
  copyJsonData,
  isPolicyDecisionEnvelope,
  tryPolicyDecisionMetadata,
  type PolicyDecisionEnvelope,
} from '../governance/policy-decision.js';
import { metrics } from '../analysis/metrics.js';
import {
  evaluateShellCommandPolicy,
  type ShellCommandPolicyDecision,
} from '../shell/shell-command-policy.js';
import { detectTier, validateWritePermission } from '../tier-guard.js';
import { parseSafeJsonInput } from '../foundation/safe-json.js';
import {
  SESSION_HOOK_AGENT_ID,
  SESSION_HOOK_AUDIT_ACTION,
  SESSION_HOOK_METRICS_COMPONENT,
  SESSION_HOOK_PROVENANCE_KEY,
  type SessionHookEvent,
  sessionHookProvenance,
} from './session-hook-provenance.js';
import {
  coSessionHookDrain,
  coSessionHookEnd,
  coSessionHookJoin,
  coSessionHookLeaseGate,
  formatPendingHandoffs,
} from './co-session-hook.js';
import {
  recordSessionPromptForNudge,
  recordSessionToolEventForNudge,
} from './session-length-nudge.js';
import { captureAcceptanceCandidate } from './acceptance-candidate-capture.js';
import type { HostSessionRecallAuditSummary } from '../knowledge/host-session-recall.js';

/**
 * Claude Code hook bridge (Direction A: Claude Code as front-end → Kyberion).
 *
 * Turns Claude Code's native tool lifecycle into governed Kyberion actions:
 *  - PreToolUse  : tier-guard on file-mutating tools (deny writes that leak a
 *                  higher knowledge tier — the §1 invariant, now enforced not
 *                  just documented).
 *  - PostToolUse : record Write/Edit/Bash executions into the Kyberion audit
 *                  chain, so Claude-Code-initiated work is visible to Chronos /
 *                  the feedback loop exactly like Kyberion-initiated work.
 *  - SessionStart: inject the operating-guide reminder + governance status.
 *
 * Pure functions here; the stdin/stdout wiring lives in
 * `scripts/claude/claude_code_hook.ts` so this stays unit-testable.
 */

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface PreToolUseInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  session_id?: string;
}

export interface PostToolUseInput extends PreToolUseInput {
  tool_response?: unknown;
}

export interface PreToolUseHookOutput {
  // Devin CLI honors these top-level fields; Claude Code reads
  // hookSpecificOutput.permissionDecision. Both mean "deny" — see pre().
  decision?: 'block';
  reason?: string;
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: PermissionDecision;
    permissionDecisionReason: string;
    /** With 'ask', the host shows (and then runs) this input instead. */
    updatedInput?: Record<string, unknown>;
  };
}

export interface SessionStartHookOutput {
  hookSpecificOutput: {
    hookEventName: 'SessionStart';
    additionalContext: string;
  };
}

export interface UserPromptSubmitHookOutput {
  hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit';
    additionalContext: string;
  };
}

export interface StopHookOutput {
  hookSpecificOutput: {
    hookEventName: 'Stop';
    additionalContext: string;
  };
}

/**
 * Devin CLI auto-loads `.claude/settings.json` hooks (compat), so this
 * entrypoint can run under either host. Distinguish the host for co-session
 * presence and audit attribution via the env Devin injects into hook
 * processes (`DEVIN_PROJECT_DIR`, and the `AI_AGENT` / `CHISEL_SESSION_DB`
 * markers present in its process environment).
 */
export function resolveHookHostProvider(): 'claude' | 'devin' {
  const env = process.env;
  return env.DEVIN_PROJECT_DIR || env.CHISEL_SESSION_DB || /^devin/i.test(env.AI_AGENT ?? '')
    ? 'devin'
    : 'claude';
}

function hookHostAgentId(): string {
  return SESSION_HOOK_AGENT_ID[resolveHookHostProvider()];
}

/**
 * Devin CLI tool names → the Claude Code names this bridge was written
 * against (`exec` is Devin's shell). Applied unconditionally: the lowercase
 * names never appear under Claude Code, so aliasing is a no-op there.
 * `apply_patch` has no reliable path field — it maps to Edit, but tier/lease
 * checks only run when a path actually extracts.
 */
const HOST_TOOL_ALIASES: Record<string, string> = {
  write: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  notebook_edit: 'NotebookEdit',
  exec: 'Bash',
};

function canonicalHookToolName(tool: string | undefined): string {
  const name = tool ?? '';
  return HOST_TOOL_ALIASES[name] ?? name;
}

/** File-mutating tools whose target path we can reliably extract + tier-check. */
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** Tools whose completed execution we record into the audit chain. */
const AUDITED_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash']);
/**
 * Devin-only tools worth auditing under their own name (no canonical alias):
 * `write_to_process` can inject input into a running process — a side channel
 * for shell-adjacent effects — so its use is recorded (metadata only; the
 * payload text may carry secrets and is never captured).
 */
const HOST_EXTRA_AUDITED = new Set(['write_to_process']);

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function normalizePrompt(value: unknown): string {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyPromptIntent(prompt: string): string[] {
  const normalized = prompt.toLowerCase();
  const hints: string[] = [];
  if (/presentation|slide|deck|proposal/.test(normalized))
    hints.push(
      'Use the presentation preference profile and keep pattern selection separate from theme selection.'
    );
  if (/mission|scope|task|implement|build|fix/.test(normalized))
    hints.push('Start or update a Kyberion mission before changing code.');
  if (/review|pr|pull request|validate|test/.test(normalized))
    hints.push('Run the validation path first, then /ky-review after the work is stable.');
  if (/voice|audio|meeting|slack/.test(normalized))
    hints.push('Prefer the governed actuator or plugin surface instead of ad hoc shell work.');
  return hints.slice(0, 3);
}

// apply_patch carries no `file_path` — its targets live inside the patch text.
// Cover the OpenAI apply_patch grammar (`*** Add|Update|Delete File:` /
// `*** Move to:`) and unified-diff headers so a patch cannot bypass the tier
// or lease gate by hiding its destination in the payload body. `content` is
// deliberately not scanned: for `write`/`edit` it holds file body text where
// diff-looking lines would be false positives.
const PATCH_MARKER_RE = /\*\*\*\s*(?:(?:Add|Update|Delete)\s+File|Move to):\s*(\S+)/g;
const DIFF_HEADER_RE = /^(?:---|\+\+\+)\s+[ab]\/(\S+)/gm;

function targetPaths(toolInput: Record<string, unknown> = {}): string[] {
  const paths: string[] = [];
  const candidate = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (typeof candidate === 'string' && candidate) paths.push(candidate);
  const patch = toolInput.patch;
  if (typeof patch === 'string' && patch) {
    for (const re of [PATCH_MARKER_RE, DIFF_HEADER_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(patch))) paths.push(m[1]!);
    }
  }
  return [...new Set(paths)];
}

function pre(decision: PermissionDecision, reason: string): PreToolUseHookOutput {
  const out: PreToolUseHookOutput = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
  // Devin ignores permissionDecision — its hook contract reads top-level
  // `decision`/`reason` instead. Emit them only for deny; 'ask' falls through
  // to Devin's own permission prompt just like a silent response would.
  if (decision === 'deny' && resolveHookHostProvider() === 'devin') {
    out.decision = 'block';
    out.reason = reason;
  }
  return out;
}

/** Audit action for a PreToolUse deny (not stamped: see session-hook-provenance.ts). */
export const PRE_TOOL_USE_DENIED_ACTION = 'claude_code_tool_denied';

/**
 * Canonical envelope for a shell-command-policy denial. No subject: the
 * executable name is still part of the command, and this module's metadata
 * contract keeps command text — including its executable token — out of the
 * audit record. The matched rule id already identifies the decision.
 *
 * Non-throwing: a malformed decision must never propagate out of
 * evaluatePreToolUse* and skip the deny response — "a deny stays a deny".
 */
function shellPolicyEnvelope(
  decision: ShellCommandPolicyDecision
): PolicyDecisionEnvelope | undefined {
  // No reason and no subject: deliberate audit minimization. The reasons
  // are policy-authored static strings — not command text — but this
  // module's metadata contract records categories, not free text, and the
  // minimization costs little: when a rule matched, its id identifies the
  // decision. The real cost is on default outcomes (no allowlist match,
  // oversized/unscannable input), which carry no rule id — their envelope
  // records only the verdict and cannot distinguish those subcauses.
  // Closing that gap needs a machine-readable basis from
  // shell-command-policy itself, which is out of scope here.
  return tryPolicyDecisionMetadata({
    policy_id: 'shell-command-policy',
    raw_verdict: decision.verdict,
    ...(decision.matchedRuleId ? { matched_rule_id: decision.matchedRuleId } : {}),
  })?.policy_decision;
}

/** Short reason category recorded with a PreToolUse deny — never the reason text. */
export type PreToolUseDenialCategory =
  'shell_policy' | 'tier_guard' | 'co_session_lease' | 'hook_error' | 'other';

export interface PreToolUseDenialDetail {
  category: PreToolUseDenialCategory;
  /** Policy rule id when the deciding policy exposes one (e.g. shell-command-policy). */
  ruleId?: string;
  /** Tier of the gated path (tier-guard / lease denials). */
  tier?: string;
  /**
   * Gated path. Recorded only when it is public-tier and repo-relative (or
   * under the payload cwd); protected-tier paths record the tier alone.
   */
  filePath?: string;
  /**
   * Canonical decision envelope from the gating policy. Embedded verbatim as
   * `metadata.policy_decision`; the caller is responsible for its subject —
   * the same "never the command text / file content / protected-tier path"
   * contract as the rest of this record applies.
   */
  decision?: PolicyDecisionEnvelope;
}

function repoRelativePublicPath(filePath: string, cwd: unknown): string | undefined {
  if (detectTier(filePath) !== 'public') return undefined;
  let rel = filePath;
  if (rel.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rel)) {
    // Trim trailing separators without a trailing-quantifier regex
    // (CodeQL js/polynomial-redos flags `[\\/]+$` on hook payload input).
    let base = typeof cwd === 'string' ? cwd : '';
    while (base.endsWith('/') || base.endsWith('\\')) base = base.slice(0, -1);
    if (!base || !rel.startsWith(`${base}/`)) return undefined;
    rel = rel.slice(base.length + 1);
  }
  if (!rel || rel.split(/[\\/]/).includes('..')) return undefined;
  return rel;
}

/**
 * Append one `claude_code_tool_denied` audit row for a PreToolUse deny.
 * Best-effort: an audit failure never changes the deny or throws. Records the
 * tool, a reason category and rule id — never the command text, file content,
 * or a protected-tier path.
 */
function validatedHookDecision(decision: unknown): PolicyDecisionEnvelope | undefined {
  if (decision === undefined) return undefined;
  const copy = copyJsonData(decision);
  if (copy !== undefined && isPolicyDecisionEnvelope(copy)) {
    return copy as PolicyDecisionEnvelope;
  }
  return undefined;
}

export function recordPreToolUseDenial(
  input: PreToolUseInput,
  detail: PreToolUseDenialDetail
): boolean {
  try {
    const tool = canonicalHookToolName(input?.tool_name) || 'unknown';
    const relPath =
      detail.filePath !== undefined
        ? repoRelativePublicPath(detail.filePath, input?.cwd)
        : undefined;
    const decision = validatedHookDecision(detail.decision);
    auditChain.record({
      agentId: hookHostAgentId(),
      action: PRE_TOOL_USE_DENIED_ACTION,
      operation: tool,
      result: 'denied',
      metadata: {
        tool,
        reason_category: detail.category,
        ...(detail.ruleId ? { rule_id: detail.ruleId } : {}),
        ...(detail.tier ? { tier: detail.tier } : {}),
        // Validate-and-copy externally supplied decisions: structural typing
        // means detail.decision can be a hand-built payload the read side
        // rejects, and the canonical slot must carry validated envelopes
        // only. Invalid payloads degrade to an envelope-less record — the
        // denial itself is never suppressed.
        ...(decision !== undefined ? { policy_decision: decision } : {}),
        ...(relPath ? { file_path: relPath } : {}),
        ...(typeof input?.session_id === 'string' && input.session_id
          ? { session_id: input.session_id }
          : {}),
      },
    });
    return true;
  } catch {
    // best-effort; a deny stays a deny even when the audit append fails
    return false;
  }
}

/** Deny response for fail-closed paths in the script boundary. */
export function denyHookResponse(reason: string): PreToolUseHookOutput {
  return pre('deny', reason);
}

/**
 * Gate a tool call before it runs.
 *
 * Only writes into a **protected knowledge tier** (`personal` / `confidential`)
 * are tier-gated — that is the §1 leak invariant. Ordinary source files and the
 * `public` tier (everything `detectTier` classifies as `public`) are left freely
 * editable so normal development is never blocked. A protected-tier write is
 * deferred to `validateWritePermission`, so a properly-configured persona/authority
 * can still write; an unconfigured Claude Code session is denied (safe default,
 * matching the plugin's public-tier-only posture).
 */
/**
 * Deny-only shell gate for interactive Claude Code sessions.
 *
 * Unlike {@link evaluatePreToolUse} (which denies anything the policy does not
 * explicitly allow — right for headless agents, far too strict for a human-led
 * session), this returns a decision only when a denylist rule matches, e.g.
 * `document-hand-extraction` steering agents to `pnpm kyberion read`. Every
 * other command returns null so Claude Code's own permission flow (prompts,
 * allow rules) stays in charge — returning 'allow' would silently auto-approve.
 */
export function evaluatePreToolUseShellDeny(input: PreToolUseInput): PreToolUseHookOutput | null {
  if (canonicalHookToolName(input.tool_name) !== 'Bash') return null;
  const command = String(input.tool_input?.command ?? input.tool_input?.cmd ?? '').trim();
  if (!command) return null;
  const decision = evaluateShellCommandPolicy(command);
  if (decision.verdict !== 'deny') {
    // An approval decision is the person's: ask through the host's own
    // permission dialog, whatever the session's permission mode would do.
    // So is naming a person as the one who stated an acceptance verdict.
    const approval = approvalDecisionInCommand(command);
    const statement = approval ? null : acceptanceStatementInCommand(command);
    if (!approval && !statement) return null;
    const hostName = resolveHookHostProvider();
    const rawSession = typeof input.session_id === 'string' ? input.session_id : '';
    const host = {
      name: hostName,
      // Devin session ids are namespaced like Cursor's so a slug can never
      // collide with a Claude Code session id in the ticket store.
      session: hostName === 'devin' ? devinHostSession(rawSession) : rawSession,
    };
    const prompt = approval
      ? prepareApprovalHostPrompt(approval, host)
      : prepareAcceptanceHostPrompt(statement!, host);
    const out = pre('ask', prompt.reason);
    // Only where `command` is the field the host runs (Claude Code's Bash).
    if (typeof input.tool_input?.command === 'string')
      out.hookSpecificOutput.updatedInput = approvalHostPromptInput(
        input.tool_input,
        command,
        prompt,
        host
      );
    return out;
  }
  recordPreToolUseDenial(input, {
    category: 'shell_policy',
    ruleId: decision.matchedRuleId,
    decision: shellPolicyEnvelope(decision),
  });
  return pre('deny', decision.reason || 'Denied by Kyberion shell-command policy.');
}

export function evaluatePreToolUse(input: PreToolUseInput): PreToolUseHookOutput {
  const tool = canonicalHookToolName(input.tool_name);
  if (tool === 'Bash') {
    const command = String(input.tool_input?.command ?? input.tool_input?.cmd ?? '').trim();
    const decision = evaluateShellCommandPolicy(command);
    if (decision.verdict !== 'allow') {
      recordPreToolUseDenial(input, {
        category: 'shell_policy',
        ruleId: decision.matchedRuleId,
        decision: shellPolicyEnvelope(decision),
      });
      return pre(
        'deny',
        `${decision.reason} ${command ? `Command: ${command}` : 'Bash command was not provided.'}`
      );
    }
    return pre('allow', 'Kyberion shell-command policy: Bash command allowed.');
  }
  if (!FILE_WRITE_TOOLS.has(tool)) {
    return pre('allow', 'No Kyberion gate applies to this tool.');
  }
  for (const p of targetPaths(input.tool_input)) {
    const tier = detectTier(p);
    if (tier === 'public') continue; // source / public knowledge — not tier-gated
    const verdict = validateWritePermission(p);
    if (!verdict.allowed) {
      recordPreToolUseDenial(input, { category: 'tier_guard', tier });
      return pre(
        'deny',
        `Kyberion tier-guard blocked a write into the ${tier} tier: ${verdict.reason ?? 'not authorized'}. ` +
          'Use a Kyberion mission / the kyberion.* MCP tools, or configure KYBERION_BASE_ROLE + authority.'
      );
    }
  }
  for (const p of targetPaths(input.tool_input)) {
    const gate = coSessionHookLeaseGate({
      provider: resolveHookHostProvider(),
      session_key: input.session_id,
      file_path: p,
    });
    if (gate.decision === 'deny') {
      recordPreToolUseDenial(input, {
        category: 'co_session_lease',
        tier: detectTier(p),
        filePath: p,
      });
      return pre('deny', `Kyberion co-session lease gate: ${gate.reason}`);
    }
  }
  return pre('allow', 'Kyberion tier-guard: write permitted.');
}

/**
 * Metadata plus the session-hook provenance stamp (session-hook-provenance.ts),
 * which lets the Vitest leak guard attribute these live audit appends to the
 * agent session instead of the test run it launched.
 */
function withSessionHookStamp(
  event: SessionHookEvent,
  sessionId: unknown,
  metadata: Record<string, unknown>
): Record<string, unknown> {
  const stamp = sessionHookProvenance(resolveHookHostProvider(), event, sessionId);
  return stamp ? { ...metadata, [SESSION_HOOK_PROVENANCE_KEY]: stamp } : metadata;
}

function recordSessionSignal(
  action: string,
  event: SessionHookEvent,
  sessionId: unknown,
  metadata: Record<string, unknown>
): void {
  try {
    auditChain.record({
      agentId: hookHostAgentId(),
      action,
      operation: 'session_signal',
      result: 'completed',
      metadata: withSessionHookStamp(event, sessionId, metadata),
    });
  } catch {
    // best-effort; never fail the session on logging
  }
}

/**
 * Keep an acceptance condition or verdict stated in the prompt as an
 * unconfirmed candidate (acceptance-candidate-capture.ts). Never throws and
 * never stores the prompt itself.
 */
function captureUserPromptAcceptanceCandidate(input: Record<string, unknown>): string | null {
  try {
    const hostName = resolveHookHostProvider();
    const rawSession = typeof input.session_id === 'string' ? input.session_id : '';
    return captureAcceptanceCandidate(
      {
        prompt: input.prompt,
        // Same host-session key as the permission-dialog tickets (PreToolUse).
        hostSession: hostName === 'devin' ? devinHostSession(rawSession) : rawSession,
        host: hostName,
        agentId: hookHostAgentId(),
      },
      { metadata: withSessionHookStamp('UserPromptSubmit', input.session_id, {}) }
    );
  } catch {
    return null; // best-effort; never fail the prompt
  }
}

export interface UserPromptSubmitContextOptions {
  /**
   * Counts of the prompt-time memory recall the hook adapter ran before this
   * builder (host-session-recall.ts). Recorded in the prompt's audit row; the
   * recall text itself is appended by the adapter.
   */
  memoryRecall?: HostSessionRecallAuditSummary;
}

export function buildUserPromptSubmitContext(
  input: Record<string, unknown> = {},
  options: UserPromptSubmitContextOptions = {}
): string {
  const prompt = normalizePrompt(input.prompt);
  const summary = prompt ? truncate(prompt, 180) : 'No prompt text was provided.';
  const intentHints = prompt ? classifyPromptIntent(prompt) : [];
  // Cheap per-session counter (session-length-nudge.ts); fail-open, null when not due.
  const lengthHint = recordSessionPromptForNudge(resolveHookHostProvider(), input.session_id);
  const hints = lengthHint ? [...intentHints, lengthHint] : intentHints;
  recordSessionSignal(SESSION_HOOK_AUDIT_ACTION.userPrompt, 'UserPromptSubmit', input.session_id, {
    cwd: input.cwd,
    prompt_summary: summary,
    hints: intentHints,
    ...(lengthHint ? { session_length_nudge: true } : {}),
    ...(options.memoryRecall ? { memory_recall: { ...options.memoryRecall } } : {}),
  });

  const handoffBlock = formatPendingHandoffs(
    coSessionHookDrain({
      provider: resolveHookHostProvider(),
      session_key: input.session_id as string | undefined,
      only_new: true,
    })
  );
  const candidateId = captureUserPromptAcceptanceCandidate(input);

  return [
    'Kyberion captured the user prompt for coordination.',
    `Prompt summary: ${summary}`,
    ...(hints.length
      ? ['Next-step hints:', ...hints.map((hint) => `- ${hint}`)]
      : ['Next-step hints: keep the work inside the shared coordination brief.']),
    'If this becomes scoped work, start a Kyberion mission; if it is closing work, run /ky-review.',
    ...(candidateId
      ? [
          `The prompt may state an acceptance condition or verdict; it is kept as unconfirmed candidate ${candidateId} and records nothing yet. ` +
            'Run `pnpm kyberion now` and ask the person its one confirmation question before treating it as agreed.',
        ]
      : []),
    ...(handoffBlock ? ['', handoffBlock] : []),
  ].join('\n');
}

export function buildStopContext(input: Record<string, unknown> = {}): string {
  if (input.stop_hook_active === true) return '';
  const reason = normalizePrompt(input.reason);
  const summary = reason ? truncate(reason, 180) : 'No stop reason was provided.';
  recordSessionSignal(SESSION_HOOK_AUDIT_ACTION.stop, 'Stop', input.session_id, {
    cwd: input.cwd,
    reason_summary: summary,
  });

  // Stop is telemetry only. Review reminders belong on UserPromptSubmit;
  // injecting instructions here can repeatedly resume an otherwise done turn.
  return '';
}

/**
 * SessionEnd (fires once when the session actually ends — unlike Stop, which
 * fires after every agent turn). Releases this participant's co-session path
 * leases so they don't linger to TTL. Returns a note for the transcript when
 * anything was released.
 */
export function buildSessionEndContext(input: Record<string, unknown> = {}): string {
  const ended = coSessionHookEnd({
    provider: resolveHookHostProvider(),
    session_key: input.session_id as string | undefined,
  });
  return ended.released_leases > 0
    ? `Released ${ended.released_leases} co-session path lease(s) held by this participant.`
    : '';
}

/**
 * PostCompaction (Devin-only event today; dormant under Claude Code): after
 * context compaction the SessionStart governance brief is gone — re-inject a
 * minimal reminder and refresh co-session presence (re-join is idempotent).
 * `additionalContext` on this event is undocumented for Devin; emit it anyway
 * — worst case it is ignored while the presence side effect still lands.
 */
export function buildPostCompactionContext(input: Record<string, unknown> = {}): string {
  const provider = resolveHookHostProvider();
  const join = coSessionHookJoin({
    provider,
    session_key: input.session_id as string | undefined,
  });
  return [
    'Kyberion governance remains active after compaction (kyberion-claude-code plugin).',
    '- Knowledge tier writes stay gated; file/shell executions are audited.',
    '- Run /ky-review after changes; follow the Operating Guide (CLAUDE.md §3).',
    ...(join.joined
      ? [`Co-session ${join.session_id}: ${join.participant_id} (provider ${provider}).`]
      : []),
  ].join('\n');
}

export interface CliUsageSummary {
  model: string;
  /** Uncached input + cache-creation input tokens (unchanged legacy semantics). */
  inputTokens: number;
  outputTokens: number;
  /** Unique assistant messages (deduped by `message.id`). */
  turns: number;
  /** `cache_read_input_tokens` total (not included in inputTokens). */
  cacheReadTokens?: number;
  /** `cache_creation_input_tokens` total (already included in inputTokens). */
  cacheCreationTokens?: number;
}

const usageCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * Parse a Claude Code transcript (JSONL) and sum token usage across assistant
 * messages. Claude Code writes one line per content block, each repeating the
 * same `message.id` and `message.usage`, so lines are deduped by `message.id`
 * (last record wins); lines without an id count individually. Pure (no I/O) so
 * it is unit-testable; the transcript file read happens in the hook script
 * boundary (it is an external Claude Code artifact, not repo/tier content, so it
 * cannot go through secure-io's project-root read guard).
 */
export function summarizeTranscriptUsage(transcriptText: string): CliUsageSummary | null {
  if (!transcriptText) return null;
  const byMessage = new Map<string, { usage: any; model: string }>();
  const anonymous: { usage: any; model: string }[] = [];
  for (const line of transcriptText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: any;
    try {
      obj = parseSafeJsonInput(trimmed, 'Claude transcript entry');
    } catch {
      continue;
    }
    const msg = obj?.message;
    const usage = msg?.usage;
    if (
      usage &&
      (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number')
    ) {
      const record = { usage, model: typeof msg.model === 'string' ? msg.model : '' };
      if (typeof msg.id === 'string' && msg.id) {
        byMessage.delete(msg.id); // re-insert so iteration order tracks the last record
        byMessage.set(msg.id, record);
      } else {
        anonymous.push(record);
      }
    }
  }
  const records = [...anonymous, ...byMessage.values()];
  if (records.length === 0) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let model = '';
  for (const { usage, model: m } of records) {
    const cacheCreation = usageCount(usage.cache_creation_input_tokens);
    inputTokens += usageCount(usage.input_tokens) + cacheCreation;
    outputTokens += usageCount(usage.output_tokens);
    cacheReadTokens += usageCount(usage.cache_read_input_tokens);
    cacheCreationTokens += cacheCreation;
    if (m) model = m;
  }
  return {
    model: model || 'unknown',
    inputTokens,
    outputTokens,
    turns: records.length,
    cacheReadTokens,
    cacheCreationTokens,
  };
}

/**
 * Record front-CLI (Claude Code) token usage into the metrics collector under the
 * `claude-code-cli` component, attributed by model. Best-effort. Returns whether a
 * record was written. The Stop hook passes the host session id so the row carries
 * the session-hook provenance stamp (session-hook-provenance.ts).
 */
export function recordCliUsage(summary: CliUsageSummary | null, sessionId?: unknown): boolean {
  if (!summary) return false;
  const stamp = sessionHookProvenance(resolveHookHostProvider(), 'Stop', sessionId);
  try {
    metrics.record(SESSION_HOOK_METRICS_COMPONENT, 0, 'success', {
      model: summary.model,
      agent: SESSION_HOOK_METRICS_COMPONENT,
      turns: summary.turns,
      usage: { prompt_tokens: summary.inputTokens, completion_tokens: summary.outputTokens },
      // Top-level, not inside `usage`: prompt_tokens already includes cache
      // creation, and metrics prices usage.cache_* separately (double count).
      cache_read_tokens: summary.cacheReadTokens ?? 0,
      cache_creation_tokens: summary.cacheCreationTokens ?? 0,
      ...(stamp ? { [SESSION_HOOK_PROVENANCE_KEY]: stamp } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

function describeToolInput(
  tool: string,
  toolInput: Record<string, unknown> = {}
): Record<string, unknown> {
  if (tool === 'Bash') {
    return { command: truncate(String(toolInput.command ?? ''), 300) };
  }
  const candidate = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (typeof candidate === 'string' && candidate) {
    return { file_path: candidate, tier: detectTier(candidate) };
  }
  if (tool === 'write_to_process') {
    // Never capture text_input / bytes_input — the payload may carry secrets.
    return {
      shell_id: toolInput.shell_id,
      input_kind: typeof toolInput.text_input === 'string' ? 'text' : 'bytes',
    };
  }
  return {};
}

/**
 * Record a completed Claude Code tool execution into the audit chain.
 * Returns `{ recorded: false }` for tools we don't audit.
 */
export function recordPostToolUse(input: PostToolUseInput): {
  recorded: boolean;
  entryId?: string;
} {
  const tool = canonicalHookToolName(input.tool_name);
  // Host-specific extras (e.g. Devin `write_to_process`) audit under their
  // own tool name — no canonical alias exists.
  const extraAudited = !AUDITED_TOOLS.has(tool) && HOST_EXTRA_AUDITED.has(input.tool_name ?? '');
  if (!AUDITED_TOOLS.has(tool) && !extraAudited) return { recorded: false };
  const operation = extraAudited ? String(input.tool_name) : tool;

  const entry = auditChain.record({
    agentId: hookHostAgentId(),
    action: SESSION_HOOK_AUDIT_ACTION.tool,
    operation,
    result: 'completed',
    metadata: withSessionHookStamp('PostToolUse', input.session_id, {
      tool: operation,
      ...describeToolInput(operation, input.tool_input),
      cwd: input.cwd,
    }),
  });
  recordSessionToolEventForNudge(resolveHookHostProvider(), input.session_id);
  return { recorded: true, entryId: entry.id };
}

/** Context injected at session start so Claude Code follows the operating guide. */
export function buildSessionStartContext(input: Record<string, unknown> = {}): string {
  const provider = resolveHookHostProvider();
  const join = coSessionHookJoin({
    provider,
    session_key: input.session_id as string | undefined,
  });
  return [
    'Kyberion governance is active for this session (kyberion-claude-code plugin).',
    '- Writes into knowledge/ tiers are gated by tier-guard (PreToolUse) — leaks are denied.',
    '- Write/Edit/Bash executions are recorded into the Kyberion audit chain (PostToolUse).',
    '- UserPromptSubmit captures the user prompt as a shared coordination signal.',
    '- Run /ky-review after changes; Stop only records telemetry and never resumes the turn.',
    '- Follow the Operating Guide (CLAUDE.md §3): capture intent → align → execute → review.',
    'Use /ky-baseline to check system health, or /ky-mission-start to open a governed mission.',
    ...(join.joined
      ? [
          `Co-session ${join.session_id}: joined as ${join.participant_id}. ` +
            `Acquire a path lease before editing shared paths: ` +
            `\`co-session lease --action acquire --as ${provider} --participant-id ${join.participant_id} --path <repo/path>\`. ` +
            'Pending handoffs arrive via prompt context.',
        ]
      : []),
  ].join('\n');
}
