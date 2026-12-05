/**
 * `pnpm kyberion now [--json] [--locale <ja|en>]`
 *
 * The agent's single pre-work call (harness accountability kernel, D1): who is
 * responsible, what the agent may do right now, the work in progress and its
 * acceptance condition, and what to ask the human for next. Plain text by
 * default so a human can type it; `--json` returns the same facts for agents.
 *
 * Read-only projection over existing stores (onboarding identity, charter
 * registry and ledger, operations halt, active missions, and — for the work
 * lane — the bound tenant and the audit chain since the lane window started;
 * the acceptance candidate captured from this host session's prompts; the
 * past lessons recall showed this host session). It grants nothing and
 * changes nothing; the lessons hint shows whenever a verdict is pending and
 * the session's lessons are unresolved.
 */
import * as path from 'node:path';
import { withExecutionContext } from '@agent/core/authority';
import { pathResolver } from '@agent/core/path-resolver';
import { resolveActiveProfileRoot } from '@agent/core/profile-root';
import type { SupportedLocale } from '@agent/core/locale';
import { resolveOperatorDisplayName } from '@agent/core/surface/operator-identity';
import { isOperationsHalted } from '@agent/core/governance/operations-halt';
import {
  listActiveCharters,
  loadCharterUsage,
} from '@agent/core/governance/accountability-charter-registry';
import { listMissionsInSearchDirs, loadState } from '@agent/core/mission/mission-state';
import type { AcceptanceCandidate } from '@agent/core/governance/acceptance-candidate-store';
import { listApprovalRequests } from '@agent/core/governance/approval-store-reader';
import { readPendingProposalForAcceptance } from '@agent/core/governance/charter-proposal';
import {
  buildOperatorNow,
  deriveVerdictState,
  renderOperatorNowText,
  summarizeApprovalDelegationDemand,
  type OperatorNowMissionSource,
  type OperatorNowSnapshot,
  type OperatorNowSources,
} from '@agent/core/governance/operator-now';
import { hostSessionFromEnv } from '@agent/core/governance/approval-host-prompt';
import { readPendingAcceptanceCandidates } from '@agent/core/governance/acceptance-candidate-store';
import { pendingLessonsHint } from '@agent/core/knowledge/host-session-lessons';
import { ScriptExitError } from '../lib/harness.js';
import { readSessionAcceptanceCondition, readWorkLaneFacts } from '../lib/work-lane-facts.js';

export const NOW_USAGE = `Usage: pnpm kyberion now [--json] [--locale <ja|en>]

Who is responsible, what the agent may do right now, the work in progress and
its acceptance condition, and what to ask the human for next.
  --json      Print the same facts as JSON (for agents)
  --locale    Output language, ja or en (default: the operator's locale)
  --verbose   Keep runtime logs`;

interface NowArgs {
  json: boolean;
  help: boolean;
}

/** `--locale` is resolved and stripped by the CLI dispatcher before this runs. */
function parseNowArgs(argv: string[]): NowArgs {
  const args: NowArgs = { json: false, help: false };
  for (const value of argv) {
    if (value === undefined || value === '--verbose') continue;
    if (value === '--json') args.json = true;
    else if (value === '--help' || value === '-h') args.help = true;
    else throw new ScriptExitError(1, `Unknown argument: ${value}\n\n${NOW_USAGE}`);
  }
  return args;
}

function latestVerdict(
  verdicts: Array<{ verdict: string; source: 'human' | 'relayed'; at: string }> | undefined
): OperatorNowMissionSource['verdict'] {
  const last = verdicts?.[verdicts.length - 1];
  return last ? { verdict: last.verdict, source: last.source, at: last.at } : null;
}

/** Delivered, checked by the requester, and no verdict yet (`awaiting` or `silent`). */
function awaitsVerdict(state: NonNullable<ReturnType<typeof loadState>>, now: Date): boolean {
  const verdict = deriveVerdictState(
    {
      verdict: latestVerdict(state.acceptance_verdicts),
      status: state.status,
      verification_method: state.outcome_contract?.verification_method,
      last_event_at: state.history?.[state.history.length - 1]?.ts,
    },
    now
  );
  return verdict === 'awaiting' || verdict === 'silent';
}

/** Reads every source; a store that cannot be read contributes nothing. */
export function readOperatorNowSources(now: Date = new Date()): OperatorNowSources {
  return withExecutionContext('mission_controller', () => {
    const name = resolveOperatorDisplayName('');
    const charters = (() => {
      try {
        return listActiveCharters(now).map((charter) => ({
          charter,
          usage: loadCharterUsage(charter, now),
        }));
      } catch {
        return [];
      }
    })();
    const missions: OperatorNowMissionSource[] = [];
    try {
      // Work in progress, plus delivered work still waiting for the requester's
      // verdict (D3): without it `ask_verdict` could never be offered.
      for (const { missionId } of listMissionsInSearchDirs()) {
        let state: ReturnType<typeof loadState>;
        try {
          state = loadState(missionId);
        } catch {
          continue;
        }
        if (!state || !(state.status === 'active' || awaitsVerdict(state, now))) continue;
        missions.push({
          mission_id: missionId,
          requested_result: state.outcome_contract?.requested_result,
          success_criteria: state.outcome_contract?.success_criteria ?? [],
          verification_method: state.outcome_contract?.verification_method,
          status: state.status,
          verdict: latestVerdict(state.acceptance_verdicts),
          last_event_at: state.history?.[state.history.length - 1]?.ts,
        });
      }
    } catch {
      // No readable mission store: report no work rather than fail the call.
    }
    let pending: OperatorNowSources['pending_charter_proposal'] = null;
    let refused: OperatorNowSources['refused_charter_proposal'] = null;
    try {
      // A draft the proposal-store check refuses is never offered for a
      // signature: `now` says why and asks for a fresh draft instead.
      const draft = readPendingProposalForAcceptance('');
      if (draft.ok === false)
        refused = {
          scope: 'person',
          reason: draft.issues.map((issue) => `${issue.kind}: ${issue.detail}`).join('; '),
        };
      else if (draft.proposal)
        pending = { scope: 'person', proposed_at: draft.proposal.proposed_at };
    } catch {
      pending = null;
    }
    let demand: OperatorNowSources['delegation_demand'] = [];
    let profileDir: string | undefined;
    try {
      // An unresolvable profile leaves nothing to suggest: the command would fail.
      profileDir = path.relative(pathResolver.rootDir(), resolveActiveProfileRoot());
      demand = summarizeApprovalDelegationDemand(
        listApprovalRequests({ storageChannels: ['external-operation'] }),
        charters.flatMap(({ charter }) =>
          charter.scope.kind === 'person' ? (charter.envelope.external_operations ?? []) : []
        ),
        now
      );
    } catch {
      demand = [];
    }
    let candidates: AcceptanceCandidate[] = [];
    let sessionCondition = false;
    // Past lessons shown in this host session and not yet resolved by a person.
    const lessons = pendingLessonsHint(process.env)?.count ?? 0;
    try {
      // Candidates captured from this host session's prompts that still wait.
      const hostSession = hostSessionFromEnv(process.env);
      candidates = readPendingAcceptanceCandidates(hostSession, now);
      sessionCondition =
        (candidates.length > 0 || lessons > 0) &&
        readSessionAcceptanceCondition(hostSession, now) !== null;
    } catch {
      candidates = [];
    }
    return {
      now,
      acceptance_candidates: candidates,
      session_condition_recorded: sessionCondition,
      ...(lessons > 0 ? { session_lessons_shown: lessons } : {}),
      lane_facts: readWorkLaneFacts(now),
      pending_charter_proposal: pending,
      refused_charter_proposal: refused,
      delegation_demand: demand,
      profile_dir: profileDir,
      identity_name: name || null,
      operations_halted: isOperationsHalted(),
      charters,
      missions,
    };
  });
}

export async function runNowCommand(
  argv: string[],
  print: (text: string) => void,
  deps: {
    locale?: SupportedLocale;
    readSources?: () => OperatorNowSources;
  } = {}
): Promise<OperatorNowSnapshot | undefined> {
  const args = parseNowArgs(argv);
  if (args.help) {
    print(NOW_USAGE);
    return undefined;
  }
  const snapshot = buildOperatorNow((deps.readSources ?? readOperatorNowSources)());
  print(
    args.json
      ? JSON.stringify(snapshot, null, 2)
      : renderOperatorNowText(snapshot, { locale: deps.locale ?? 'en' })
  );
  return snapshot;
}
