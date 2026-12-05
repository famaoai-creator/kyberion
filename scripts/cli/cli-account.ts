/**
 * `pnpm kyberion why "<reason>" [--mission <ID>] [--actor <id>] [--json]`
 * `pnpm kyberion explain [today | <N>h | <N>d | <MISSION_ID>] [--json]`
 *
 * The explanation half of the harness accountability kernel (P2). `why`
 * appends one decision rationale to the existing audit chain at the moment a
 * decision is made; `explain` reads the audit chain and mission state and
 * renders what was asked, decided and done, and what is still open. No new
 * store: the audit chain and mission state are the record.
 *
 * Scope: entries bound to a tenant are left out, so an account never carries
 * tenant data into the operator's untenanted terminal view.
 */
import * as path from 'node:path';
import { withExecutionContext } from '@agent/core/authority';
import type { SupportedLocale } from '@agent/core/locale';
import { auditChain } from '@agent/core/governance/audit-chain';
import { t } from '@agent/core/t';
import {
  listActiveMissions,
  listMissionsInSearchDirs,
  loadState,
} from '@agent/core/mission/mission-state';
import { readMissionNextTasks } from '@agent/core/mission/mission-lifecycle-completion';
import { hostSessionFromEnv } from '@agent/core/governance/approval-host-prompt';
import {
  buildOperatorExplanation,
  buildRationaleAuditRecord,
  renderOperatorExplanationText,
  type ExplainAuditEntry,
  type ExplainMissionSource,
  type ExplainSources,
  type OperatorExplanation,
} from '@agent/core/governance/operator-account';
import { ScriptExitError } from '../lib/harness.js';

export const WHY_USAGE = `Usage: pnpm kyberion why "<reason>" [--mission <ID>] [--actor <id>] [--json]

Record, in one line, why you made a decision — at the moment you make it.
The rationale goes into the audit chain and shows up in \`kyberion explain\`.
  --mission   Mission the decision belongs to (default: the only active mission, if exactly one)
  --actor     Who decided (default: agent)
  --json      Print the recorded entry as JSON`;

export const EXPLAIN_USAGE = `Usage: pnpm kyberion explain [today | <N>h | <N>d | <MISSION_ID>] [--json]

What was asked, which decisions were made and why, what was done, and what
is still open — for a period (default: today, UTC) or one mission.
  --json      Print the same account as JSON`;

const MISSION_ID_PATTERN = /^MSN-[A-Z0-9-]+$/u;

function onlyActiveMission(): string | undefined {
  try {
    const active = withExecutionContext('mission_controller', () => listActiveMissions());
    return active.length === 1 ? active[0].missionId : undefined;
  } catch {
    return undefined;
  }
}

export async function runWhyCommand(
  argv: string[],
  print: (text: string) => void,
  deps: {
    locale?: SupportedLocale;
    record?: (entry: ReturnType<typeof buildRationaleAuditRecord>) => void;
    activeMission?: () => string | undefined;
  } = {}
): Promise<ReturnType<typeof buildRationaleAuditRecord> | undefined> {
  const words: string[] = [];
  let missionId: string | undefined;
  let actor = 'agent';
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === undefined || value === '--verbose') continue;
    if (value === '--help' || value === '-h') {
      print(WHY_USAGE);
      return undefined;
    }
    if (value === '--json') json = true;
    else if (value === '--mission' || value === '--actor') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--'))
        throw new ScriptExitError(1, `${value} needs a value.\n\n${WHY_USAGE}`);
      if (value === '--mission') missionId = next.toUpperCase();
      else actor = next;
      i += 1;
    } else if (value.startsWith('--')) {
      throw new ScriptExitError(1, `Unknown option: ${value}\n\n${WHY_USAGE}`);
    } else words.push(value);
  }
  if (words.length === 0) throw new ScriptExitError(1, WHY_USAGE);
  if (missionId && !MISSION_ID_PATTERN.test(missionId)) {
    throw new ScriptExitError(1, `--mission must look like MSN-…, got ${missionId}`);
  }
  const resolvedMission = missionId ?? (deps.activeMission ?? onlyActiveMission)();
  let entry: ReturnType<typeof buildRationaleAuditRecord>;
  try {
    entry = buildRationaleAuditRecord({
      reason: words.join(' '),
      actor,
      ...(resolvedMission ? { missionId: resolvedMission } : {}),
    });
  } catch (error) {
    throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
  }
  (deps.record ?? ((e) => auditChain.record(e)))(entry);
  print(
    json
      ? JSON.stringify(entry, null, 2)
      : t('cli:why_recorded', { reason: String(entry.metadata.reason) }, deps.locale ?? 'en')
  );
  return entry;
}

interface ExplainTarget {
  since: Date;
  until: Date;
  missionId?: string;
}

const DURATION_PATTERN = /^(\d{1,4})([hd])$/u;

export function resolveExplainTarget(
  arg: string | undefined,
  now: Date,
  missionCreatedAt?: (missionId: string) => string | undefined
): ExplainTarget {
  const value = (arg ?? 'today').trim();
  if (value === 'today') {
    const since = new Date(now);
    since.setUTCHours(0, 0, 0, 0);
    return { since, until: now };
  }
  const duration = DURATION_PATTERN.exec(value);
  if (duration) {
    const amount = Number(duration[1]);
    const ms = amount * (duration[2] === 'h' ? 3_600_000 : 86_400_000);
    return { since: new Date(now.getTime() - ms), until: now };
  }
  const missionId = value.toUpperCase();
  if (MISSION_ID_PATTERN.test(missionId)) {
    const created = missionCreatedAt?.(missionId);
    const since = created ? new Date(created) : new Date(0);
    return { since, until: now, missionId };
  }
  throw new ScriptExitError(1, `Unknown period: ${value}\n\n${EXPLAIN_USAGE}`);
}

function missionSource(missionId: string, missionPath: string): ExplainMissionSource | null {
  const state = loadState(missionId);
  if (!state) return null;
  let openTaskIds: string[] = [];
  try {
    openTaskIds = readMissionNextTasks(missionPath)
      .filter((task) => task.status !== 'completed' && task.status !== 'superseded')
      .map((task) => String(task.task_id ?? task.id ?? ''))
      .filter(Boolean);
  } catch {
    openTaskIds = [];
  }
  return {
    mission_id: missionId,
    status: state.status,
    goal: state.outcome_contract?.requested_result?.trim() || null,
    acceptance: (state.outcome_contract?.success_criteria ?? []).filter(Boolean),
    human_acceptance: state.outcome_contract?.verification_method === 'human_acceptance',
    history: (state.history ?? []).map((h) => ({ ts: h.ts, event: h.event, note: h.note })),
    open_task_ids: openTaskIds,
    verification_method: state.outcome_contract?.verification_method,
    verdict: (() => {
      const last = state.acceptance_verdicts?.[state.acceptance_verdicts.length - 1];
      return last ? { verdict: last.verdict, source: last.source, at: last.at } : null;
    })(),
  };
}

/** Reads the audit chain (untenanted entries) and every mission's state. */
export function readExplainSources(target: ExplainTarget): ExplainSources {
  return withExecutionContext('mission_controller', () => {
    let entries: ExplainAuditEntry[] = [];
    try {
      entries = auditChain
        .loadAll()
        .filter((entry) => !entry.tenantSlug)
        .map((entry) => ({
          id: entry.id,
          timestamp: entry.timestamp,
          agentId: entry.agentId,
          action: entry.action,
          operation: entry.operation,
          metadata: entry.metadata,
        }));
    } catch {
      entries = [];
    }
    const missions: ExplainMissionSource[] = [];
    try {
      for (const { missionId, missionPath } of listMissionsInSearchDirs()) {
        if (target.missionId && missionId !== target.missionId) continue;
        const source = missionSource(missionId, path.resolve(missionPath));
        if (source) missions.push(source);
      }
    } catch {
      // No readable mission store: explain from the audit chain alone.
    }
    const hostSession = hostSessionFromEnv(process.env);
    return {
      since: target.since,
      until: target.until,
      entries,
      missions,
      ...(hostSession ? { host_session: hostSession } : {}),
      ...(target.missionId ? { mission_id: target.missionId } : {}),
    };
  });
}

function missionCreatedAt(missionId: string): string | undefined {
  try {
    const state = withExecutionContext('mission_controller', () => loadState(missionId));
    return state?.history?.find((h) => h.event === 'CREATE')?.ts ?? state?.history?.[0]?.ts;
  } catch {
    return undefined;
  }
}

export async function runExplainCommand(
  argv: string[],
  print: (text: string) => void,
  deps: {
    locale?: SupportedLocale;
    now?: Date;
    readSources?: (target: ExplainTarget) => ExplainSources;
  } = {}
): Promise<OperatorExplanation | undefined> {
  let json = false;
  const positional: string[] = [];
  for (const value of argv) {
    if (value === undefined || value === '--verbose') continue;
    if (value === '--help' || value === '-h') {
      print(EXPLAIN_USAGE);
      return undefined;
    }
    if (value === '--json') json = true;
    else if (value.startsWith('--'))
      throw new ScriptExitError(1, `Unknown option: ${value}\n\n${EXPLAIN_USAGE}`);
    else positional.push(value);
  }
  if (positional.length > 1) throw new ScriptExitError(1, EXPLAIN_USAGE);
  const target = resolveExplainTarget(positional[0], deps.now ?? new Date(), missionCreatedAt);
  const account = buildOperatorExplanation((deps.readSources ?? readExplainSources)(target));
  print(
    json
      ? JSON.stringify(account, null, 2)
      : renderOperatorExplanationText(account, { locale: deps.locale ?? 'en' })
  );
  return account;
}
