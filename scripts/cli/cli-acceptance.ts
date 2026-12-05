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
 */
import { withExecutionContext } from '@agent/core/authority';
import type { SupportedLocale } from '@agent/core/locale';
import { t, type VocabularyKey } from '@agent/core/t';
import { listActiveMissions } from '@agent/core/mission/mission-state';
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
import { readSessionAcceptanceCondition, readWorkLane } from '../lib/work-lane-facts.js';
import type { HumanDecidedBy } from '@agent/core/mission/mission-types';
import { resolveDecidedByFromArgv } from '../lib/decided-by-args.js';
import { ScriptExitError } from '../lib/harness.js';

export const GOAL_USAGE = `Usage: pnpm kyberion goal "<condition>" [--mission <ID>] [--decided-by user:<member-id>] [--actor <id>] [--json]

Record what "done" means, in the requester's own words. The condition becomes
the mission's acceptance criterion, checked by the requester (human_acceptance).
An agreed condition is never replaced here; use \`pnpm mission scope-approve\`.
  --summary     Also record the mission's goal, when it has none yet (first record, no approval)
  --mission     Mission (default: the only active mission; with none, this session in the light lane)
  --decided-by  The human who stated the condition (user:<member-id>)
  --actor       Who typed it (default: agent)`;

export const DONE_USAGE = `Usage: pnpm kyberion done ok|tweak|redo|no [--mission <ID>] [--note "<text>"] [--decided-by user:<member-id>] [--actor <id>] [--json]

Record the requester's verdict on what was delivered:
  ok     accepted as is            tweak  accepted after edits
  redo   sent back for rework      no     rejected
Silence is never acceptance: no verdict stays "no verdict", then "silent".
With no active mission, the light lane (see \`pnpm kyberion now\`) records it for this session.
  --decided-by  The human who gave the verdict; without it the verdict is "relayed"`;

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
]);

interface ParsedArgs {
  positional: string[];
  values: Map<string, string>;
  json: boolean;
  help: boolean;
  decidedBy?: HumanDecidedBy;
}

function parseArgs(argv: string[], usage: string): ParsedArgs {
  const parsed: ParsedArgs = { positional: [], values: new Map(), json: false, help: false };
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
  try {
    parsed.decidedBy = resolveDecidedByFromArgv(argv);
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
}

/**
 * In an agent session, claim the ticket the host's dialog left for this exact
 * statement: it is marked used before anything is recorded, so one dialog
 * names its human once even if the record then fails. Refuses `--decided-by`
 * without a ticket. Does nothing outside an agent session or without
 * `--decided-by`.
 */
function claimHostPrompt(
  command: AcceptanceCommand,
  argv: string[],
  args: ParsedArgs,
  missionId: string | null,
  deps: HostProofDeps
): void {
  const env = deps.env ?? process.env;
  if (!args.decidedBy || !detectCliAgentPrincipal(env)) return;
  const hostSession = hostSessionFromEnv(env);
  const ticket: AcceptanceHostPromptTicket | null = (
    deps.findHostPrompt ?? findAcceptanceHostPrompt
  )({
    statement: acceptanceStatementFromArgv(command, argv),
    hostSession,
  });
  if (ticket) {
    (deps.markUsed ?? markAcceptanceHostPromptUsed)(ticket, {
      ...(missionId ? { missionId } : {}),
      decidedBy: args.decidedBy.id,
    });
    return;
  }
  throw new ScriptExitError(
    1,
    `[APPROVAL_HUMAN_PROOF_REQUIRED] --decided-by refused — this runs in an agent session and no host permission dialog confirmed it ` +
      `| next: run the same command again so the host shows its permission dialog and the person taps Allow, ` +
      `drop --decided-by to record it as relayed, or have the person run it from their own terminal ` +
      `| evidence: kyberion ${command}, decided-by ${args.decidedBy.id}, host session ${hostSession || 'none'}`
  );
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
  } & HostProofDeps = {}
) {
  const args = parseArgs(argv, GOAL_USAGE);
  if (args.help) {
    print(GOAL_USAGE);
    return undefined;
  }
  if (args.positional.length === 0) throw new ScriptExitError(1, GOAL_USAGE);
  const target = resolveTarget(args.values.get('--mission'), deps.activeMissions, deps.lane);
  claimHostPrompt('goal', argv, args, target.missionId, deps);
  const summary = args.values.get('--summary');
  const hostSession = hostSessionFromEnv(deps.env ?? process.env);
  if (target.missionId === null) {
    const lane = target.lane ?? { lane: 'full' as const, reasons: [] };
    let session: ReturnType<typeof recordSessionAcceptanceCondition>;
    try {
      session = withExecutionContext('mission_controller', () =>
        (deps.recordSession ?? recordSessionAcceptanceCondition)({
          condition: args.positional.join(' '),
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
      condition: args.positional.join(' '),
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
  } & HostProofDeps = {}
) {
  const args = parseArgs(argv, DONE_USAGE);
  if (args.help) {
    print(DONE_USAGE);
    return undefined;
  }
  const word = args.positional[0];
  const verdict = word ? VERDICTS[word] : undefined;
  if (!verdict || args.positional.length > 1) throw new ScriptExitError(1, DONE_USAGE);
  const target = resolveTarget(args.values.get('--mission'), deps.activeMissions, deps.lane);
  claimHostPrompt('done', argv, args, target.missionId, deps);
  const note = args.values.get('--note');
  if (target.missionId === null) {
    const lane = target.lane ?? { lane: 'full' as const, reasons: [] };
    const hostSession = hostSessionFromEnv(deps.env ?? process.env);
    const sessionCondition = (deps.sessionCondition ?? readSessionAcceptanceCondition)(hostSession);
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
    print(
      args.json
        ? JSON.stringify(session, null, 2)
        : t(
            session.source === 'human'
              ? 'cli:done_session_recorded_human'
              : 'cli:done_session_recorded_relayed',
            {
              verdict: t(VERDICT_LABEL_KEYS[session.verdict], undefined, deps.locale ?? 'en'),
            },
            deps.locale ?? 'en'
          )
    );
    return session;
  }
  const missionId = target.missionId;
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
  print(
    args.json
      ? JSON.stringify({ mission_id: missionId, ...result }, null, 2)
      : t(
          result.source === 'human' ? 'cli:done_recorded_human' : 'cli:done_recorded_relayed',
          {
            mission: missionId,
            verdict: t(VERDICT_LABEL_KEYS[result.verdict], undefined, deps.locale ?? 'en'),
          },
          deps.locale ?? 'en'
        )
  );
  return result;
}
