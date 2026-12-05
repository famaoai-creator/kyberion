/**
 * `pnpm kyberion goal "<condition>" [--mission <ID>] [--decided-by user:<id>] [--actor <id>]`
 * `pnpm kyberion done ok|tweak|redo|no [--mission <ID>] [--note "<text>"] [--decided-by user:<id>] [--actor <id>]`
 *
 * Acceptance (harness accountability kernel P3). `goal` records the
 * requester's acceptance condition in their own words; `done` records their
 * verdict on what was delivered. Both act on the only active mission unless
 * `--mission` names one, and write through the governed mission module
 * (`@agent/core/mission/mission-acceptance`) with the operator's mission
 * controller role, like the home CLI.
 *
 * A verdict names its human with `--decided-by user:<member-id>`; without it
 * the verdict is recorded as `relayed` (an agent reporting what it heard).
 * Inside an agent session the agent could type any name, so `--decided-by`
 * holds only when the person allowed this exact statement in the host's own
 * permission dialog (acceptance-host-prompt.ts); otherwise it is refused.
 *
 * With no active mission and no `--mission`, the light lane reported by
 * `kyberion now` (work-lane.ts) records the condition / verdict for the
 * session — to the audit chain, with no mission id. In the full lane the
 * command still refuses and says how to start a mission.
 *
 * `--confirm-candidate <id>` makes official a condition or verdict the prompt
 * hook captured from the person's own prompt (acceptance-candidate.ts): the
 * words come from the candidate, the authority is the same as above (a host
 * permission dialog for `--decided-by user:<id>`, or an explicit
 * `--decided-by relayed`), and the candidate is used once.
 * `--reject-candidate <id>` dismisses it; nothing is recorded.
 *
 * `done … --lessons-used <n>[,<n>…]|none` also confirms which past lessons
 * prompt-time recall showed this host session helped (host-session-lessons.ts):
 * the ordinals of the injected block, checked against the session ledger
 * before the dialog ticket is spent. It needs a person — `--decided-by
 * user:<id>` confirmed in the host dialog, or typed in their own terminal
 * (an interactive one: stdin must be a TTY) — and is refused with `relayed`,
 * with `redo` / `no`, and when the dialog's ticket does not carry the digest
 * of the exact lesson set this command resolves to (then the ticket is left
 * unclaimed and nothing is recorded). Lessons are resolved once per session.
 * A Codex session's lessons are confirmed from the person's own terminal with
 * `KYBERION_HOST_SESSION=codex:<session id>`.
 */
import { withExecutionContext } from '@agent/core/authority';
import type { SupportedLocale } from '@agent/core/locale';
import { t, type VocabularyKey } from '@agent/core/t';
import { listActiveMissions, loadState } from '@agent/core/mission/mission-state';
import { detectCliAgentPrincipal } from '@agent/core/governance/cli-operator-principal';
import {
  hostSessionFromEnv,
  ACCEPTANCE_VERDICT_WORDS,
  acceptanceStatementFromArgv,
  findAcceptanceHostPrompt,
  markAcceptanceHostPromptUsed,
  type AcceptanceCommand,
  type AcceptanceHostPromptTicket,
} from '@agent/core/governance/approval-host-prompt';
import {
  recordMissionAcceptanceCondition,
  recordMissionAcceptanceVerdict,
  recordMissionGoalBaseline,
  recordSessionAcceptanceCondition,
  recordSessionAcceptanceVerdict,
  type AcceptanceVerdict,
} from '@agent/core/mission/mission-acceptance';
import type { WorkLaneEvaluation } from '@agent/core/governance/work-lane';
import {
  candidateMissionRefusal,
  deriveVerdictState,
  type CandidateMissionFacts,
} from '@agent/core/governance/operator-now';
import { readSessionAcceptanceCondition, readWorkLane } from '../lib/work-lane-facts.js';
import type { HumanDecidedBy } from '@agent/core/mission/mission-types';
import { resolveDecidedByFromArgv } from '../lib/decided-by-args.js';
import { ScriptExitError } from '../lib/harness.js';
import {
  findAcceptanceCandidate,
  resolveAcceptanceCandidate,
  type AcceptanceCandidate,
} from '@agent/core/governance/acceptance-candidate-store';
import {
  applyHostSessionLessons,
  hostLessonSessionFromEnv,
  LessonsRefusedError,
  planHostSessionLessons,
  type HostSessionLessonsOutcome,
  type HostSessionLessonsPlan,
} from '@agent/core/knowledge/host-session-lessons';

export const GOAL_USAGE = `Usage: pnpm kyberion goal "<condition>" [--mission <ID>] [--decided-by user:<member-id>] [--actor <id>] [--json]

Record what "done" means, in the requester's own words. The condition becomes
the mission's acceptance criterion, checked by the requester (human_acceptance).
An agreed condition is never replaced here; use \`pnpm mission scope-approve\`.
  --summary     Also record the mission's goal, when it has none yet (first record, no approval)
  --mission     Mission (default: the only active mission; with none, this session in the light lane)
  --decided-by  The human who stated the condition (user:<member-id>), or "relayed"
  --actor       Who typed it (default: agent)
  --confirm-candidate <id>  Record the condition captured from the person's prompt
                (\`pnpm kyberion now\` asks for it); needs --decided-by user:<id> or relayed
  --reject-candidate <id>   Dismiss that captured condition; nothing is recorded`;

export const DONE_USAGE = `Usage: pnpm kyberion done ok|tweak|redo|no [--mission <ID>] [--note "<text>"] [--decided-by user:<member-id>] [--lessons-used <n,n…|none>] [--actor <id>] [--json]

Record the requester's verdict on what was delivered:
  ok     accepted as is            tweak  accepted after edits
  redo   sent back for rework      no     rejected
Silence is never acceptance: no verdict stays "no verdict", then "silent".
With no active mission, the light lane (see \`pnpm kyberion now\`) records it for this session.
  --decided-by  The human who gave the verdict; without it (or with "relayed") the verdict is "relayed"
  --lessons-used <n,n…|none>  Which past lessons shown in this session helped (their numbers), or none;
                the person confirms them with an ok or tweak verdict (needs --decided-by user:<id>), once per session;
                from the person's own terminal, KYBERION_HOST_SESSION=<claude|codex|devin>:<session id> names the session
  --confirm-candidate <id>  Record the verdict captured from the person's prompt
                (\`pnpm kyberion now\` asks for it); needs --decided-by user:<id> or relayed
  --reject-candidate <id>   Dismiss that captured verdict; nothing is recorded`;

const VERDICTS: Record<string, AcceptanceVerdict> = ACCEPTANCE_VERDICT_WORDS;

const VERDICT_LABEL_KEYS: Record<AcceptanceVerdict, VocabularyKey> = {
  accepted: 'cli:verdict_accepted',
  accepted_with_edits: 'cli:verdict_accepted_with_edits',
  reworked: 'cli:verdict_reworked',
  rejected: 'cli:verdict_rejected',
};

const VALUE_FLAGS = new Set([
  '--mission',
  '--summary',
  '--actor',
  '--note',
  '--decided-by',
  '--decided-by-name',
  '--decided-by-role',
  '--confirm-candidate',
  '--reject-candidate',
  '--lessons-used',
]);

/** `--decided-by relayed`: explicitly no human named (an agent reporting what it heard). */
const RELAYED = 'relayed';

interface ParsedArgs {
  positional: string[];
  values: Map<string, string>;
  json: boolean;
  help: boolean;
  decidedBy?: HumanDecidedBy;
  /** `--decided-by relayed` was given. */
  relayed: boolean;
}

function parseArgs(argv: string[], usage: string): ParsedArgs {
  const parsed: ParsedArgs = {
    positional: [],
    values: new Map(),
    json: false,
    help: false,
    relayed: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === undefined || value === '--verbose') continue;
    if (value === '--help' || value === '-h') parsed.help = true;
    else if (value === '--json') parsed.json = true;
    else if (VALUE_FLAGS.has(value)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--'))
        throw new ScriptExitError(1, `${value} needs a value.\n\n${usage}`);
      parsed.values.set(value, next);
      i += 1;
    } else if (value.startsWith('--')) {
      throw new ScriptExitError(1, `Unknown option: ${value}\n\n${usage}`);
    } else parsed.positional.push(value);
  }
  parsed.relayed = parsed.values.get('--decided-by') === RELAYED;
  try {
    if (!parsed.relayed) parsed.decidedBy = resolveDecidedByFromArgv(argv);
  } catch (error) {
    throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
  }
  return parsed;
}

/**
 * The mission to act on, or `missionId: null` with the evaluated light lane
 * for a session-scoped record (no active mission).
 */
interface AcceptanceTarget {
  missionId: string | null;
  lane: WorkLaneEvaluation | null;
}

function resolveTarget(
  explicit: string | undefined,
  activeMission?: () => string[],
  lane: () => WorkLaneEvaluation = readWorkLane
): AcceptanceTarget {
  if (explicit) return { missionId: explicit.toUpperCase(), lane: null };
  const active =
    activeMission?.() ??
    withExecutionContext('mission_controller', () =>
      listActiveMissions().map((entry) => entry.missionId)
    );
  if (active.length === 1) return { missionId: active[0], lane: null };
  if (active.length > 1)
    throw new ScriptExitError(
      1,
      `Several missions are active (${active.join(', ')}) — name one with --mission <ID>.`
    );
  const evaluation = lane();
  if (evaluation.lane === 'light') return { missionId: null, lane: evaluation };
  throw new ScriptExitError(
    1,
    `No active mission — this work is in the full lane (${evaluation.reasons.join(', ')}), so it needs one ` +
      `| next: create and start one (\`pnpm mission create <ID> --tier public\`, then \`pnpm mission start <ID> --goal "<goal>"\`) and run this again, ` +
      `or name an existing one with --mission <ID> | evidence: \`pnpm kyberion now\` shows the lane and why`
  );
}

function fail(error: unknown): never {
  throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
}

interface HostProofDeps {
  env?: NodeJS.ProcessEnv;
  findHostPrompt?: typeof findAcceptanceHostPrompt;
  markUsed?: typeof markAcceptanceHostPromptUsed;
  /** Test seam: whether stdin is an interactive terminal (default: `process.stdin.isTTY`). */
  stdinIsTTY?: () => boolean;
}

/**
 * In an agent session, claim the ticket the host's dialog left for this exact
 * statement: it is marked used before anything is recorded, so one dialog
 * names its human once even if the record then fails. Refuses `--decided-by`
 * without a ticket. Does nothing outside an agent session or without
 * `--decided-by`. With `lessons` (a planned `--lessons-used`), the ticket
 * must carry that plan's digest — the set the card showed — or the command
 * is refused and the ticket stays unclaimed.
 */
function claimHostPrompt(
  command: AcceptanceCommand,
  argv: string[],
  args: ParsedArgs,
  missionId: string | null,
  deps: HostProofDeps,
  lessons: HostSessionLessonsPlan | null = null
): 'host_permission_prompt' | 'terminal' | null {
  const env = deps.env ?? process.env;
  if (!args.decidedBy) return null;
  if (!detectCliAgentPrincipal(env)) return 'terminal';
  const hostSession = hostSessionFromEnv(env);
  const ticket: AcceptanceHostPromptTicket | null = (
    deps.findHostPrompt ?? findAcceptanceHostPrompt
  )({
    statement: acceptanceStatementFromArgv(command, argv),
    hostSession,
  });
  if (ticket && lessons && (!ticket.lessons?.shown || ticket.lessons.digest !== lessons.digest))
    throw new ScriptExitError(
      1,
      `[LESSONS_USED_REFUSED] --lessons-used refused — the permission dialog did not show this exact set of lessons, so the person did not confirm it; nothing was recorded, not even the verdict ` +
        `| next: run the same command again so the dialog shows the lessons it will record, or drop --lessons-used ` +
        `| evidence: kyberion ${command}, host session ${hostSession}, dialog ${ticket.lessons?.shown ? 'showed another set' : 'showed no lessons'}`
    );
  if (ticket) {
    (deps.markUsed ?? markAcceptanceHostPromptUsed)(ticket, {
      ...(missionId ? { missionId } : {}),
      decidedBy: args.decidedBy.id,
    });
    return 'host_permission_prompt';
  }
  throw new ScriptExitError(
    1,
    `[APPROVAL_HUMAN_PROOF_REQUIRED] --decided-by refused — this runs in an agent session and no host permission dialog confirmed it ` +
      `| next: run the same command again so the host shows its permission dialog and the person taps Allow, ` +
      `drop --decided-by to record it as relayed, or have the person run it from their own terminal ` +
      `| evidence: kyberion ${command}, decided-by ${args.decidedBy.id}, host session ${hostSession || 'none'}`
  );
}

interface CandidateDeps {
  findCandidate?: (id: string) => AcceptanceCandidate | null;
  resolveCandidate?: typeof resolveAcceptanceCandidate;
  /** What `candidateMissionRefusal` checks on a mission, read before a candidate is used up. */
  missionFacts?: (missionId: string) => CandidateMissionFacts | null;
}

function readMissionAcceptanceFacts(missionId: string): CandidateMissionFacts | null {
  const state = withExecutionContext('mission_controller', () => loadState(missionId));
  if (!state) return null;
  const latest = state.acceptance_verdicts?.[state.acceptance_verdicts.length - 1];
  return {
    status: state.status,
    human_acceptance: state.outcome_contract?.verification_method === 'human_acceptance',
    agreed_condition: state.intent?.success_condition?.replace(/\s+/gu, ' ').trim() || null,
    verdict: deriveVerdictState(
      {
        verdict: latest ?? null,
        status: state.status,
        verification_method: state.outcome_contract?.verification_method,
        last_event_at: state.history?.[state.history.length - 1]?.ts,
      },
      new Date()
    ),
  };
}

const MISSION_REFUSALS: Record<
  NonNullable<ReturnType<typeof candidateMissionRefusal>>,
  (missionId: string, facts: CandidateMissionFacts | null) => string
> = {
  mission_not_found: () => 'the mission was not found',
  not_in_progress: (_id, facts) =>
    `the mission is ${facts?.status ?? 'not in progress'}, so its acceptance condition is no longer set here`,
  agreed_condition_differs: (id, facts) =>
    `it already has an agreed acceptance condition ("${facts?.agreed_condition ?? ''}") | next: \`pnpm mission scope-approve ${id} --success-condition "<new>" --request-approval\``,
  no_condition: (id) =>
    `it has no acceptance condition in the requester's words | next: \`pnpm kyberion goal "<condition>" --mission ${id}\``,
  not_awaiting_verdict: (_id, facts) =>
    `it is not waiting for a verdict (status ${facts?.status ?? 'unknown'}, verdict ${facts?.verdict ?? 'none'})`,
};

/**
 * The same rule `kyberion now` uses to offer a candidate
 * (`candidateMissionRefusal`), checked before the candidate is marked
 * confirmed so a refused record does not use it up.
 */
function assertMissionAccepts(
  missionId: string,
  candidate: AcceptanceCandidate,
  condition: string | null,
  deps: CandidateDeps
): void {
  let facts: CandidateMissionFacts | null;
  try {
    facts = (deps.missionFacts ?? readMissionAcceptanceFacts)(missionId);
  } catch (error) {
    fail(error);
  }
  const refusal = candidateMissionRefusal(candidate.kind, condition, facts);
  if (refusal)
    throw new ScriptExitError(
      1,
      `[ACCEPTANCE_CANDIDATE] Candidate ${candidate.id} cannot be recorded on ${missionId}: ${MISSION_REFUSALS[refusal](missionId, facts)} — the candidate is kept`
    );
}

const CANDIDATE_STATUS_REFUSALS: Record<string, string> = {
  confirmed: 'was already confirmed — a candidate is used once',
  rejected: 'was dismissed',
  expired: 'expired unconfirmed — silence is not acceptance; ask the person again',
  superseded: 'was replaced by a newer candidate from the same session — see `pnpm kyberion now`',
};

/**
 * The captured candidate `--confirm-candidate` / `--reject-candidate` names,
 * checked: it exists, is of the command's kind and, inside an agent session,
 * was captured in this host session. Confirmation also needs it pending.
 */
function loadCandidate(
  command: AcceptanceCommand,
  id: string,
  purpose: 'confirm' | 'reject',
  deps: CandidateDeps & HostProofDeps
): AcceptanceCandidate {
  const kind = command === 'goal' ? 'condition' : 'verdict';
  let candidate: AcceptanceCandidate | null;
  try {
    candidate = (deps.findCandidate ?? findAcceptanceCandidate)(id);
  } catch (error) {
    fail(error);
  }
  const refuse = (why: string): never => {
    throw new ScriptExitError(
      1,
      `[ACCEPTANCE_CANDIDATE] Candidate ${id} ${why} | next: \`pnpm kyberion now\` shows the candidate waiting for confirmation, ` +
        `or record the person's words directly with \`pnpm kyberion ${command}\``
    );
  };
  if (!candidate) return refuse('was not found among the candidates of the last 24 hours');
  if (candidate.kind !== kind)
    return refuse(
      `is a ${candidate.kind}, not a ${kind} — use \`pnpm kyberion ${kind === 'condition' ? 'done' : 'goal'} --${purpose}-candidate ${id}\``
    );
  const env = deps.env ?? process.env;
  if (detectCliAgentPrincipal(env) && candidate.host_session !== hostSessionFromEnv(env))
    return refuse('was captured in another host session');
  if (purpose === 'confirm' && candidate.status !== 'pending')
    return refuse(CANDIDATE_STATUS_REFUSALS[candidate.status] ?? candidate.status);
  if (purpose === 'reject' && (candidate.status === 'confirmed' || candidate.status === 'rejected'))
    return refuse(CANDIDATE_STATUS_REFUSALS[candidate.status]!);
  return candidate;
}

/** Confirmation is an explicit act: it names the human or says `relayed`. */
function assertConfirmAuthority(command: AcceptanceCommand, args: ParsedArgs, id: string): void {
  if (args.decidedBy || args.relayed) return;
  throw new ScriptExitError(
    1,
    `[ACCEPTANCE_CANDIDATE] --confirm-candidate needs --decided-by — confirming is the person's act, never a default ` +
      `| next: \`pnpm kyberion ${command} --confirm-candidate ${id} --decided-by user:<member-id>\` (the host asks the person in its permission dialog), ` +
      `or \`--decided-by relayed\` when you only report what they said`
  );
}

/**
 * The mission a confirmed candidate goes to: its own target. A session
 * candidate stays a session record (light lane), and `--mission` cannot move it.
 */
function candidateMission(
  candidate: AcceptanceCandidate,
  explicit: string | undefined
): string | undefined {
  const own = candidate.target.scope === 'mission' ? candidate.target.mission_id : undefined;
  if (explicit && explicit.toUpperCase() !== own)
    throw new ScriptExitError(
      1,
      `[ACCEPTANCE_CANDIDATE] Candidate ${candidate.id} was captured for ${own ?? 'this session'}, not ${explicit.toUpperCase()} — drop --mission, or record it there with \`pnpm kyberion goal|done\``
    );
  return own;
}

function assertSessionCandidateStaysInSession(
  candidate: AcceptanceCandidate,
  target: AcceptanceTarget
): void {
  if (candidate.target.scope === 'session' && target.missionId !== null)
    throw new ScriptExitError(
      1,
      `[ACCEPTANCE_CANDIDATE] Candidate ${candidate.id} was captured for this session (no mission), but ${target.missionId} is active now | next: record the person's words on the mission with \`pnpm kyberion goal|done --mission ${target.missionId}\``
    );
}

function rejectCandidate(
  command: AcceptanceCommand,
  id: string,
  argv: string[],
  args: ParsedArgs,
  print: (text: string) => void,
  deps: CandidateDeps & HostProofDeps & { locale?: SupportedLocale }
) {
  const candidate = loadCandidate(command, id, 'reject', deps);
  // Naming the person who dismissed it needs the same proof as confirming;
  // without --decided-by user:<id> the dismissal is recorded as relayed.
  claimHostPrompt(
    command,
    argv,
    args,
    candidate.target.scope === 'mission' ? candidate.target.mission_id : null,
    deps
  );
  try {
    (deps.resolveCandidate ?? resolveAcceptanceCandidate)(candidate, {
      resolution: 'rejected',
      actor: args.values.get('--actor') ?? 'agent',
      ...(args.decidedBy ? { decidedBy: args.decidedBy.id } : {}),
    });
  } catch (error) {
    fail(error);
  }
  const result = { candidate_id: candidate.id, resolution: 'rejected' as const };
  print(
    args.json
      ? JSON.stringify(result, null, 2)
      : t('cli:candidate_rejected', { id: candidate.id }, deps.locale ?? 'en')
  );
  return result;
}

function candidateFlags(args: ParsedArgs, usage: string) {
  const confirm = args.values.get('--confirm-candidate');
  const reject = args.values.get('--reject-candidate');
  if (confirm && reject)
    throw new ScriptExitError(
      1,
      `Use --confirm-candidate or --reject-candidate, not both.\n\n${usage}`
    );
  return { confirm, reject };
}

/**
 * Mark the candidate confirmed before the record is written — like the host
 * dialog ticket, it is used once even if the record then fails.
 */
function confirmCandidate(
  candidate: AcceptanceCandidate | null,
  args: ParsedArgs,
  deps: CandidateDeps
): void {
  if (!candidate) return;
  try {
    (deps.resolveCandidate ?? resolveAcceptanceCandidate)(candidate, {
      resolution: 'confirmed',
      actor: args.values.get('--actor') ?? 'agent',
      ...(args.decidedBy ? { decidedBy: args.decidedBy.id } : {}),
    });
  } catch (error) {
    fail(error);
  }
}

interface LessonsDeps {
  planLessons?: typeof planHostSessionLessons;
  applyLessons?: typeof applyHostSessionLessons;
}

/**
 * `--lessons-used`, checked in full before the dialog ticket is spent: a
 * person must be named (never `relayed`), and the ordinals must name lessons
 * this host session was shown and has not resolved yet.
 */
function planLessons(
  args: ParsedArgs,
  deps: LessonsDeps & HostProofDeps
): HostSessionLessonsPlan | null {
  const value = args.values.get('--lessons-used');
  if (value === undefined) return null;
  if (!args.decidedBy)
    throw new ScriptExitError(
      1,
      `[LESSONS_USED_REFUSED] --lessons-used needs the person: a lesson counts as used only when they confirm it, never on an agent's word ` +
        `| next: add --decided-by user:<member-id> (the host asks them in its permission dialog), or drop --lessons-used ` +
        `| evidence: decided-by ${args.relayed ? RELAYED : 'none'}`
    );
  const env = deps.env ?? process.env;
  // In a person's own terminal the statement is theirs only when they type it.
  if (!detectCliAgentPrincipal(env) && !(deps.stdinIsTTY ?? (() => process.stdin.isTTY === true))())
    throw new ScriptExitError(
      1,
      `[LESSONS_USED_REFUSED] --lessons-used refused — outside an agent session it needs an interactive terminal (stdin is not a TTY), so it is not known that the person typed it; nothing was recorded ` +
        `| next: have the person run the command themselves in their own terminal, or drop --lessons-used`
    );
  try {
    return (deps.planLessons ?? planHostSessionLessons)(hostLessonSessionFromEnv(env), value);
  } catch (error) {
    if (!(error instanceof LessonsRefusedError)) fail(error);
    const next =
      error.refusal === 'no_session'
        ? 'run it inside the Claude Code or Devin session that was shown the lessons; for a Codex session (it has no permission dialog), the person runs it in their own terminal with KYBERION_HOST_SESSION=codex:<session id>; or drop --lessons-used'
        : error.refusal === 'already_resolved' || error.refusal === 'no_lessons'
          ? 'drop --lessons-used'
          : 'use the numbers of the lessons shown in this session (the injected block), or none';
    throw new ScriptExitError(
      1,
      `[LESSONS_USED_REFUSED] --lessons-used refused — ${error.detail}; nothing was recorded | next: ${next}`
    );
  }
}

/** Records the confirmed lessons after the verdict; a failure is reported, never hidden. */
function applyLessons(
  plan: HostSessionLessonsPlan | null,
  args: ParsedArgs,
  method: 'host_permission_prompt' | 'terminal' | null,
  deps: LessonsDeps & { locale?: SupportedLocale }
): { outcome: HostSessionLessonsOutcome; line: string } | null {
  if (!plan || !args.decidedBy || !method) return null;
  let outcome: HostSessionLessonsOutcome;
  try {
    outcome = (deps.applyLessons ?? applyHostSessionLessons)(plan, {
      member_id: args.decidedBy.id,
      method,
    });
  } catch {
    outcome = {
      recorded: 0,
      status: plan.spec.kind === 'none' ? 'not_used' : 'used',
      failed: plan.items.map((item) => item.path),
      unconfirmed: [],
    };
  }
  const locale = deps.locale ?? 'en';
  const line =
    outcome.failed.length > 0
      ? t('cli:done_lessons_failed', { count: String(outcome.failed.length) }, locale)
      : outcome.status === 'not_used'
        ? t('cli:done_lessons_none_confirmed', { count: String(outcome.recorded) }, locale)
        : t('cli:done_lessons_confirmed', { count: String(outcome.recorded) }, locale);
  const unconfirmed = outcome.unconfirmed?.length ?? 0;
  return {
    outcome,
    line:
      unconfirmed > 0
        ? `${line}\n${t('cli:done_lessons_unconfirmed', { count: String(unconfirmed) }, locale)}`
        : line,
  };
}

export async function runGoalCommand(
  argv: string[],
  print: (text: string) => void,
  deps: {
    locale?: SupportedLocale;
    activeMissions?: () => string[];
    record?: typeof recordMissionAcceptanceCondition;
    recordGoal?: typeof recordMissionGoalBaseline;
    recordSession?: typeof recordSessionAcceptanceCondition;
    lane?: () => WorkLaneEvaluation;
  } & HostProofDeps &
    CandidateDeps = {}
) {
  const args = parseArgs(argv, GOAL_USAGE);
  if (args.help) {
    print(GOAL_USAGE);
    return undefined;
  }
  if (args.values.has('--lessons-used'))
    throw new ScriptExitError(
      1,
      `--lessons-used belongs to \`kyberion done\` (the verdict), not to goal.\n\n${GOAL_USAGE}`
    );
  const flags = candidateFlags(args, GOAL_USAGE);
  if (flags.reject) return rejectCandidate('goal', flags.reject, argv, args, print, deps);
  let candidate: AcceptanceCandidate | null = null;
  let condition = args.positional.join(' ');
  let explicitMission = args.values.get('--mission');
  if (flags.confirm) {
    candidate = loadCandidate('goal', flags.confirm, 'confirm', deps);
    assertConfirmAuthority('goal', args, candidate.id);
    if (candidate.text) {
      // The person's captured words are the condition; the agent cannot reword them.
      if (condition && condition.replace(/\s+/gu, ' ').trim() !== candidate.text)
        throw new ScriptExitError(
          1,
          `[ACCEPTANCE_CANDIDATE] Candidate ${candidate.id} holds the person's words ("${candidate.text}") — drop the text, or record different words with \`pnpm kyberion goal "<condition>"\` after asking them`
        );
      condition = candidate.text;
    } else if (!condition) {
      // Text withheld (non-public work): the person's words are given again here.
      throw new ScriptExitError(
        1,
        `[ACCEPTANCE_CANDIDATE] Candidate ${candidate.id} kept no text (the work is not public) — pass the condition in the person's words: \`pnpm kyberion goal "<condition>" --confirm-candidate ${candidate.id} --decided-by …\``
      );
    }
    explicitMission = candidateMission(candidate, explicitMission);
  }
  if (!condition) throw new ScriptExitError(1, GOAL_USAGE);
  const target = resolveTarget(explicitMission, deps.activeMissions, deps.lane);
  if (candidate) assertSessionCandidateStaysInSession(candidate, target);
  if (candidate && target.missionId !== null)
    assertMissionAccepts(target.missionId, candidate, condition, deps);
  claimHostPrompt('goal', argv, args, target.missionId, deps);
  confirmCandidate(candidate, args, deps);
  const summary = args.values.get('--summary');
  const hostSession = hostSessionFromEnv(deps.env ?? process.env);
  if (target.missionId === null) {
    const lane = target.lane ?? { lane: 'full' as const, reasons: [] };
    let session: ReturnType<typeof recordSessionAcceptanceCondition>;
    try {
      session = withExecutionContext('mission_controller', () =>
        (deps.recordSession ?? recordSessionAcceptanceCondition)({
          condition,
          recordedBy: args.values.get('--actor') ?? 'agent',
          lane,
          ...(hostSession ? { hostSession } : {}),
          ...(summary ? { goal: summary } : {}),
          ...(args.decidedBy ? { decidedBy: args.decidedBy } : {}),
        })
      );
    } catch (error) {
      fail(error);
    }
    print(
      args.json
        ? JSON.stringify(session, null, 2)
        : t('cli:goal_session_recorded', { condition: session.condition }, deps.locale ?? 'en')
    );
    return session;
  }
  const missionId = target.missionId;
  const lines: string[] = [];
  let goalResult: Awaited<ReturnType<typeof recordMissionGoalBaseline>> | undefined;
  if (summary) {
    const recordGoal = deps.recordGoal ?? recordMissionGoalBaseline;
    goalResult = await withExecutionContext('mission_controller', () =>
      recordGoal({
        missionId,
        goal: summary,
        recordedBy: args.values.get('--actor') ?? 'agent',
        ...(args.decidedBy ? { decidedBy: args.decidedBy } : {}),
      })
    ).catch(fail);
    lines.push(
      t(
        goalResult.changed ? 'cli:goal_summary_recorded' : 'cli:goal_summary_unchanged',
        { mission: goalResult.mission_id, goal: goalResult.goal },
        deps.locale ?? 'en'
      )
    );
  }
  const record = deps.record ?? recordMissionAcceptanceCondition;
  const result = await withExecutionContext('mission_controller', () =>
    record({
      missionId,
      condition,
      recordedBy: args.values.get('--actor') ?? 'agent',
      ...(args.decidedBy ? { decidedBy: args.decidedBy } : {}),
    })
  ).catch(fail);
  lines.push(
    t(
      result.changed ? 'cli:goal_recorded' : 'cli:goal_unchanged',
      { mission: result.mission_id, condition: result.condition },
      deps.locale ?? 'en'
    )
  );
  print(
    args.json
      ? JSON.stringify(goalResult ? { ...result, goal: goalResult } : result, null, 2)
      : lines.join('\n')
  );
  return result;
}

export async function runDoneCommand(
  argv: string[],
  print: (text: string) => void,
  deps: {
    locale?: SupportedLocale;
    activeMissions?: () => string[];
    record?: typeof recordMissionAcceptanceVerdict;
    recordSession?: typeof recordSessionAcceptanceVerdict;
    lane?: () => WorkLaneEvaluation;
    sessionCondition?: (hostSession: string) => { at: string; condition: string } | null;
  } & HostProofDeps &
    CandidateDeps &
    LessonsDeps = {}
) {
  const args = parseArgs(argv, DONE_USAGE);
  if (args.help) {
    print(DONE_USAGE);
    return undefined;
  }
  const flags = candidateFlags(args, DONE_USAGE);
  if (flags.reject && args.values.has('--lessons-used'))
    throw new ScriptExitError(
      1,
      `--lessons-used goes with a verdict, not with --reject-candidate.\n\n${DONE_USAGE}`
    );
  if (flags.reject) return rejectCandidate('done', flags.reject, argv, args, print, deps);
  let candidate: AcceptanceCandidate | null = null;
  let word = args.positional[0];
  let explicitMission = args.values.get('--mission');
  if (flags.confirm) {
    candidate = loadCandidate('done', flags.confirm, 'confirm', deps);
    assertConfirmAuthority('done', args, candidate.id);
    if (word && word !== candidate.verdict)
      throw new ScriptExitError(
        1,
        `[ACCEPTANCE_CANDIDATE] Candidate ${candidate.id} holds the verdict "${candidate.verdict}", not "${word}" — drop the word, or record the person's verdict directly after asking them`
      );
    word = candidate.verdict ?? undefined;
    explicitMission = candidateMission(candidate, explicitMission);
  }
  const verdict = word ? VERDICTS[word] : undefined;
  if (!verdict || args.positional.length > 1) throw new ScriptExitError(1, DONE_USAGE);
  const target = resolveTarget(explicitMission, deps.activeMissions, deps.lane);
  if (candidate) assertSessionCandidateStaysInSession(candidate, target);
  if (candidate && target.missionId !== null)
    assertMissionAccepts(target.missionId, candidate, null, deps);
  if (
    args.values.has('--lessons-used') &&
    verdict !== 'accepted' &&
    verdict !== 'accepted_with_edits'
  )
    throw new ScriptExitError(
      1,
      `[LESSONS_USED_REFUSED] --lessons-used goes with ok or tweak — a rework or a rejection confirms no lesson; nothing was recorded | next: drop --lessons-used`
    );
  // Every lessons precondition is checked before the dialog ticket is spent.
  const lessonsPlan = planLessons(args, deps);
  const method = claimHostPrompt('done', argv, args, target.missionId, deps, lessonsPlan);
  const note = args.values.get('--note');
  if (target.missionId === null) {
    const lane = target.lane ?? { lane: 'full' as const, reasons: [] };
    const hostSession = hostSessionFromEnv(deps.env ?? process.env);
    const sessionCondition = (deps.sessionCondition ?? readSessionAcceptanceCondition)(hostSession);
    // A session verdict needs a condition; check before the candidate is used up.
    if (candidate && sessionCondition) confirmCandidate(candidate, args, deps);
    let session: ReturnType<typeof recordSessionAcceptanceVerdict>;
    try {
      session = withExecutionContext('mission_controller', () =>
        (deps.recordSession ?? recordSessionAcceptanceVerdict)({
          verdict,
          recordedBy: args.values.get('--actor') ?? 'agent',
          lane,
          sessionCondition,
          ...(hostSession ? { hostSession } : {}),
          ...(args.decidedBy ? { decidedBy: args.decidedBy } : {}),
          ...(note ? { note } : {}),
        })
      );
    } catch (error) {
      fail(error);
    }
    const lessons = applyLessons(lessonsPlan, args, method, deps);
    print(
      args.json
        ? JSON.stringify(lessons ? { ...session, lessons: lessons.outcome } : session, null, 2)
        : [
            t(
              session.source === 'human'
                ? 'cli:done_session_recorded_human'
                : 'cli:done_session_recorded_relayed',
              {
                verdict: t(VERDICT_LABEL_KEYS[session.verdict], undefined, deps.locale ?? 'en'),
              },
              deps.locale ?? 'en'
            ),
            ...(lessons ? [lessons.line] : []),
          ].join('\n')
    );
    return session;
  }
  const missionId = target.missionId;
  confirmCandidate(candidate, args, deps);
  const record = deps.record ?? recordMissionAcceptanceVerdict;
  const result = await withExecutionContext('mission_controller', () =>
    record({
      missionId,
      verdict,
      recordedBy: args.values.get('--actor') ?? 'agent',
      ...(args.decidedBy ? { decidedBy: args.decidedBy } : {}),
      ...(note ? { note } : {}),
    })
  ).catch(fail);
  const lessons = applyLessons(lessonsPlan, args, method, deps);
  print(
    args.json
      ? JSON.stringify(
          {
            mission_id: missionId,
            ...result,
            ...(lessons ? { lessons: lessons.outcome } : {}),
          },
          null,
          2
        )
      : [
          t(
            result.source === 'human' ? 'cli:done_recorded_human' : 'cli:done_recorded_relayed',
            {
              mission: missionId,
              verdict: t(VERDICT_LABEL_KEYS[result.verdict], undefined, deps.locale ?? 'en'),
            },
            deps.locale ?? 'en'
          ),
          ...(lessons ? [lessons.line] : []),
        ].join('\n')
  );
  return result;
}
