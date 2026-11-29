import { isRecord } from '../foundation/text.js';
import type { ScopeContext } from '../scope-context.js';
import { KNOWLEDGE_TIER_RANK } from '../foundation/knowledge-tier.js';
import type { TaskModelHint } from '../reasoning/reasoning-model-routing.js';

type Hint = Pick<TaskModelHint, 'tier' | 'effort' | 'model_id'>;
type Status = 'issued' | 'completed' | 'failed';
type Measurements = Pick<
  TaskRoutingSample,
  'duration_ms' | 'input_tokens' | 'output_tokens' | 'total_tokens'
>;

export interface TaskRoutingSample {
  mission_id: string;
  task_id: string;
  team_role: string;
  planned_tier: Hint['tier'];
  planned_effort: Hint['effort'];
  planned_model_id: string;
  routing_attempt_id?: string;
  actual_model_id?: string;
  configured_model_id?: string;
  duration_ms?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  usage_estimated?: boolean;
  status: Status;
  rework_count: number | null;
}

export interface TaskRoutingSummaryRow {
  team_role: string;
  planned_tier: Hint['tier'];
  samples: number;
  attempts: number;
  issued_only: number;
  completed: number;
  failed: number;
  observed_models: number;
  estimated_usage_samples: number;
  measurement_counts: Record<keyof Measurements, number>;
  avg_duration_ms: number | null;
  avg_input_tokens: number | null;
  avg_output_tokens: number | null;
  avg_total_tokens: number | null;
  avg_rework_count: number | null;
  planned_models: string[];
  actual_models: string[];
  configured_models: string[];
}

interface Observation {
  partition: string;
  session?: string;
  agent: string;
  mission?: string;
  task?: string;
  role?: string;
  correlation?: string;
  attempt?: string;
  ts?: string;
  hint?: Hint;
  status: Status;
  measurements: Measurements;
  actual?: string;
  configured?: string;
  estimated?: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function measurement(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readHint(value: unknown): Hint | undefined {
  if (!isRecord(value)) return undefined;
  const { tier, effort } = value;
  const model_id = text(value.model_id);
  if (tier !== 'small' && tier !== 'standard' && tier !== 'large') return undefined;
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') return undefined;
  return model_id ? { tier, effort, model_id } : undefined;
}

function readObservation(value: unknown, scope?: ScopeContext): Observation | undefined {
  if (!isRecord(value)) return undefined;
  const agent = text(value.agent_id);
  if (!agent) return undefined;
  let status: Status;
  if (
    value.event_type === 'task_issued' ||
    (value.decision === 'agent_runtime_ask_requested' && text(value.routing_attempt_id))
  )
    status = 'issued';
  else if (
    value.decision === 'agent_runtime_ask_completed' ||
    value.decision === 'task_model_routing_completed'
  )
    status = 'completed';
  else if (
    value.decision === 'agent_runtime_ask_failed' ||
    value.decision === 'task_model_routing_failed'
  )
    status = 'failed';
  else return undefined;
  const lineage = isRecord(value.scope) ? value.scope : {};
  if (lineage.tenant_id && lineage.tenant_slug && lineage.tenant_id !== lineage.tenant_slug)
    return undefined;
  const tenant = text(lineage.tenant_slug ?? lineage.tenant_id);
  const tier = text(lineage.tier);
  if (tier && tier !== 'public' && tier !== 'confidential' && tier !== 'personal') return undefined;
  if (scope && tier && KNOWLEDGE_TIER_RANK[tier] > KNOWLEDGE_TIER_RANK[scope.tier])
    return undefined;
  // Explicit mission views must distinguish equal mission IDs in different partitions.
  if (scope && scope.tenant_slug !== tenant) return undefined;
  if (scope?.mission_id && scope.tier !== tier) return undefined;
  if (scope && tier === 'personal' && !scope.mission_id) return undefined;
  if (scope?.organization_id && scope.organization_id !== lineage.organization_id) return undefined;
  if (scope?.project_id && scope.project_id !== lineage.project_id) return undefined;
  if (scope?.session_id && scope.session_id !== lineage.session_id) return undefined;
  if (lineage.mission_id && value.mission_id && lineage.mission_id !== value.mission_id)
    return undefined;
  if (lineage.task_id && value.task_id && lineage.task_id !== value.task_id) return undefined;
  const mission = text(lineage.mission_id ?? value.mission_id);
  const task = text(lineage.task_id ?? value.task_id);
  if (scope?.mission_id && scope.mission_id !== mission) return undefined;
  if (scope?.task_id && scope.task_id !== task) return undefined;
  const providerReported = value.model_identity_source === 'provider_reported';
  return {
    partition: JSON.stringify([tier, tenant, lineage.organization_id, lineage.project_id]),
    session: text(lineage.session_id),
    agent,
    mission,
    task,
    role: text(value.team_role),
    ts: text(value.ts),
    correlation: text(value.correlation_id),
    attempt: text(value.routing_attempt_id),
    hint: readHint(
      value.task_model_hint ?? (isRecord(value.payload) ? value.payload.task_model_hint : undefined)
    ),
    status,
    measurements: {
      duration_ms: measurement(value.duration_ms),
      input_tokens: measurement(value.input_tokens),
      output_tokens: measurement(value.output_tokens),
      total_tokens: measurement(value.total_tokens),
    },
    actual: providerReported ? text(value.model_id) : undefined,
    // Older supervisor events recorded the agent configuration as model_id.
    configured:
      text(value.configured_model_id) ?? (!providerReported ? text(value.model_id) : undefined),
    estimated: typeof value.usage_estimated === 'boolean' ? value.usage_estimated : undefined,
  };
}

function* collect(values: Iterable<unknown>, scope?: ScopeContext): Generator<Observation> {
  for (const value of values) {
    const row = readObservation(value, scope);
    if (row) yield row;
  }
}

function joinKey(row: Observation, method: 'attempt' | 'correlation' | 'task'): string | undefined {
  const domain = [row.partition, row.session, row.agent];
  switch (method) {
    case 'attempt':
      return row.attempt && JSON.stringify([...domain, row.mission, row.task, row.attempt]);
    case 'correlation':
      return row.correlation && JSON.stringify([...domain, row.correlation]);
    case 'task':
      return row.mission && row.task && JSON.stringify([...domain, row.mission, row.task]);
  }
}

function uniqueIndex(
  rows: Observation[],
  method: Parameters<typeof joinKey>[1]
): Map<string, Observation | null> {
  const result = new Map<string, Observation | null>();
  for (const row of rows) {
    const key = joinKey(row, method);
    if (key) result.set(key, result.has(key) ? null : row);
  }
  return result;
}

function compatible(issue: Observation, run: Observation): boolean {
  return (['mission', 'task', 'correlation', 'role'] as const).every(
    (key) => !issue[key] || !run[key] || issue[key] === run[key]
  );
}

function mergePlan(plan: Observation, run: Observation): Observation {
  return {
    ...run,
    mission: run.mission ?? plan.mission,
    task: run.task ?? plan.task,
    role: run.role ?? plan.role,
    hint: run.hint ?? plan.hint,
    correlation: run.correlation ?? plan.correlation,
    ts: plan.ts ?? run.ts,
  };
}

export function buildTaskRoutingSamples(
  taskEvents: Iterable<unknown>,
  supervisorEvents: Iterable<unknown>,
  scope?: ScopeContext
): TaskRoutingSample[] {
  const issues: Observation[] = [];
  for (const event of collect(taskEvents, scope)) {
    if (event.status === 'issued') issues.push(event);
  }
  const runs: Observation[] = [];
  const attempts = new Map<string, Observation>();
  // Modern asks carry their own plan and a per-invocation identity on both
  // ends. A retry may share a logical task or transport correlation ID.
  for (const event of collect(supervisorEvents, scope)) {
    const key = joinKey(event, 'attempt');
    if (!key) {
      if (event.status !== 'issued') runs.push(event);
      continue;
    }
    const previous = attempts.get(key);
    if (!previous) attempts.set(key, event);
    else if (event.status === 'issued') attempts.set(key, mergePlan(event, previous));
    else attempts.set(key, mergePlan(previous, event));
  }
  runs.push(...attempts.values());

  // Legacy plan streams may carry the hint only in mission-local payloads,
  // or only the role on redacted shared task events. Match only 1:1 keys.
  // Index the entire input for every pass; a previous match cannot turn an
  // originally ambiguous task into an apparently unique candidate.
  const matched = new Map<Observation, Observation>();
  const matchedRuns = new Set<Observation>();
  for (const method of ['correlation', 'task'] as const) {
    const plans = uniqueIndex(issues, method);
    const results = uniqueIndex(runs, method);
    for (const [key, plan] of plans) {
      const run = results.get(key);
      if (plan && run && !matched.has(plan) && !matchedRuns.has(run) && compatible(plan, run)) {
        matched.set(plan, mergePlan(plan, run));
        matchedRuns.add(run);
      }
    }
  }
  const rows = [
    ...issues.map((issue) => matched.get(issue) ?? issue),
    ...runs.filter((run) => !matchedRuns.has(run)),
  ];
  // Unstamped legacy rows retain their input order.
  rows.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''));
  const attemptsByTask = new Map<string, number>();
  const samples: TaskRoutingSample[] = [];
  for (const row of rows) {
    if (!row.hint || !row.mission || !row.task || !row.role) continue;
    const key = JSON.stringify([row.partition, row.mission, row.task, row.role]);
    // An unmatched legacy plan is coverage of an issue only. It cannot
    // establish an execution or consume a rework position among real asks.
    const rework = row.attempt || row.status !== 'issued' ? (attemptsByTask.get(key) ?? 0) : null;
    if (rework !== null) attemptsByTask.set(key, rework + 1);
    samples.push({
      mission_id: row.mission,
      task_id: row.task,
      team_role: row.role,
      planned_tier: row.hint.tier,
      planned_effort: row.hint.effort,
      planned_model_id: row.hint.model_id,
      ...(row.attempt ? { routing_attempt_id: row.attempt } : {}),
      status: row.status,
      rework_count: rework,
      actual_model_id: row.actual,
      configured_model_id: row.configured,
      usage_estimated: row.estimated,
      ...row.measurements,
    });
  }
  return samples;
}

export function summarizeTaskRouting(samples: TaskRoutingSample[]): TaskRoutingSummaryRow[] {
  const groups = new Map<string, TaskRoutingSample[]>();
  for (const sample of samples) {
    const key = JSON.stringify([sample.team_role, sample.planned_tier]);
    const list = groups.get(key) ?? [];
    list.push(sample);
    groups.set(key, list);
  }
  return [...groups.values()]
    .map((list) => {
      const counts = { duration_ms: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 };
      const average = (field: keyof Measurements): number | null => {
        let total = 0;
        for (const sample of list) {
          const value = sample[field];
          if (value === undefined) continue;
          total += value;
          counts[field]++;
        }
        return counts[field] ? Math.round(total / counts[field]) : null;
      };
      const models = (key: 'planned_model_id' | 'actual_model_id' | 'configured_model_id') =>
        [...new Set(list.map((sample) => sample[key]).filter((id): id is string => !!id))].sort();
      const reworkCounts = list
        .map((sample) => sample.rework_count)
        .filter((count): count is number => count !== null);
      return {
        team_role: list[0].team_role,
        planned_tier: list[0].planned_tier,
        samples: list.length,
        attempts: reworkCounts.length,
        issued_only: list.length - reworkCounts.length,
        completed: list.filter((s) => s.status === 'completed').length,
        failed: list.filter((s) => s.status === 'failed').length,
        observed_models: list.filter((s) => s.actual_model_id).length,
        estimated_usage_samples: list.filter((s) => s.usage_estimated).length,
        avg_duration_ms: average('duration_ms'),
        avg_input_tokens: average('input_tokens'),
        avg_output_tokens: average('output_tokens'),
        avg_total_tokens: average('total_tokens'),
        measurement_counts: counts,
        avg_rework_count: reworkCounts.length
          ? Math.round(
              (100 * reworkCounts.reduce((sum, count) => sum + count, 0)) / reworkCounts.length
            ) / 100
          : null,
        planned_models: models('planned_model_id'),
        actual_models: models('actual_model_id'),
        configured_models: models('configured_model_id'),
      };
    })
    .sort(
      (a, b) =>
        a.team_role.localeCompare(b.team_role) || a.planned_tier.localeCompare(b.planned_tier)
    );
}
