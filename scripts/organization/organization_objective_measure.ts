/**
 * `pnpm organization objective kr measure` — measures an organization's
 * objective key results on demand and prints the objective roll-up.
 * `pnpm organization objective kr record` — records a value measured outside
 * Kyberion (the `manual` source, or an override for any KR).
 *
 * Organization KRs are otherwise measured only while an active dot charter
 * references the objective (`measureActiveDotKeyResults`), so an organization
 * run by hand had no way to see its objectives move.
 */
import {
  measureOrganizationKeyResults,
  readOrganizationKrMeasurements,
  recordOrganizationKeyResult,
} from '@agent/core/dot/dot-key-results';
import { runAsDotCharter } from '@agent/core/dot/dot-key-results';
import { findDotCharter } from '@agent/core/dot/dot-charter';
import { resolveIdentityContext } from '@agent/core/authority';
import { loadOrganizationPurpose } from '@agent/core/organization/organization-operating-model';
import { managedOrganizationCadenceId } from './organization_cadence_reconcile.js';
import type { OrganizationTier } from '@agent/core/organization/organization-operating-model';
import {
  rollUpObjectiveProgress,
  type OrganizationObjectiveProgress,
} from '@agent/core/organization/organization-objective-progress';

type Print = (value: unknown) => void;

type KrScope = { organizationId: string; tier: OrganizationTier; tenantSlug?: string };

/**
 * Runs a KR ledger write as the organization's own cadence dot: the same
 * role, tenant/organization binding and resident scope envelope the
 * supervisor uses, so the ledger under the protected dot partition is
 * writable without widening `organization_operator`'s ambient grants (which
 * would also reach dot autonomy state). The caller must already be bound to
 * the organization's tenant — a `--tenant-slug` flag never selects a tenant.
 */
export async function withOrganizationKrScope<T>(
  scope: KrScope,
  run: () => Promise<T> | T,
  deps: {
    find?: typeof findDotCharter;
    runAs?: typeof runAsDotCharter;
    identity?: () => { tenantSlug?: string; baseRole?: string };
  } = {}
): Promise<T> {
  if (scope.tier === 'public' || !scope.tenantSlug) return run();
  const identity = (deps.identity ?? resolveIdentityContext)();
  if (identity.baseRole !== 'sovereign' && identity.tenantSlug !== scope.tenantSlug)
    throw new Error(
      `[KR_SCOPE_TENANT_MISMATCH] --tenant-slug ${scope.tenantSlug} differs from the bound tenant '${identity.tenantSlug ?? '(none)'}' | next: run with MISSION_ROLE=organization_operator KYBERION_TENANT=${scope.tenantSlug}`
    );
  const dotId = managedOrganizationCadenceId({
    tier: scope.tier,
    tenant_slug: scope.tenantSlug,
    organization_id: scope.organizationId,
  });
  const charter = (deps.find ?? findDotCharter)(dotId)?.charter;
  if (!charter || charter.status === 'retired') return run();
  return (deps.runAs ?? runAsDotCharter)(charter, async () => run());
}

const USAGE =
  'Usage: pnpm organization objective kr measure --organization-id <id> --tier <tier> [--tenant-slug <slug>] --dry-run|--apply [--force] [--json]';

const RECORD_USAGE =
  'Usage: pnpm organization objective kr record --organization-id <id> --tier <tier> [--tenant-slug <slug>] --objective-id <id> --kr-id <id> --value <n> [--measured-at <iso>] --dry-run|--apply [--json]';

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

/** "just now", "12m ago", "3h ago", "2d ago". */
function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/**
 * One line per objective: progress, then each KR's progress or "unmeasured",
 * and how old its oldest measurement is so a stale roll-up is visible.
 */
export function formatObjectiveProgress(
  progress: OrganizationObjectiveProgress,
  now: Date = new Date()
): string[] {
  return progress.objectives.map((objective) => {
    const pct = (value: number | undefined) =>
      value === undefined ? 'unmeasured' : `${Math.round(value * 100)}%`;
    const krs = objective.key_results.length
      ? objective.key_results.map((kr) => `${kr.kr_id} ${pct(kr.progress)}`).join(', ')
      : 'no key results';
    const measuredAt = objective.key_results
      .map((kr) => (kr.measured_at ? Date.parse(kr.measured_at) : Number.NaN))
      .filter((ms) => Number.isFinite(ms));
    const age = measuredAt.length
      ? ` · measured ${formatAge(Math.max(0, now.getTime() - Math.min(...measuredAt)))}`
      : '';
    return `Objective: ${objective.title} — ${pct(objective.progress)} (${krs})${age}`;
  });
}

export async function measureOrganizationObjectives(
  args: string[],
  print: Print,
  deps: {
    measure?: typeof measureOrganizationKeyResults;
    readMeasurements?: typeof readOrganizationKrMeasurements;
    krScope?: Parameters<typeof withOrganizationKrScope>[2];
  } = {}
): Promise<void> {
  const { dryRun, ...scope } = parseScope(args, USAGE);
  const { organizationId, tier, tenantSlug } = scope;
  const purpose = loadOrganizationPurpose(organizationId, { tier, tenantSlug });
  const declared = (purpose?.objectives || []).flatMap((objective) =>
    (objective.key_results || []).map((kr) => `${objective.objective_id}/${kr.kr_id}`)
  );
  if (dryRun) {
    print(
      args.includes('--json')
        ? { mode: 'dry_run', organization_id: organizationId, key_results: declared }
        : declared.length
          ? `Would measure ${declared.length} key result(s): ${declared.join(', ')}`
          : 'No key results declared; add one with `pnpm organization objective kr add`.'
    );
    return;
  }
  const rows = await withOrganizationKrScope(
    scope,
    () =>
      (deps.measure ?? measureOrganizationKeyResults)(scope, {
        force: args.includes('--force'),
        throwOnPersistError: true,
      }),
    deps.krScope
  );
  const measured = new Set(rows.map((row) => `${row.objective_id}/${row.kr_id}`));
  const manual = new Set(
    (purpose?.objectives || []).flatMap((objective) =>
      (objective.key_results || [])
        .filter((kr) => kr.metric.source === 'manual')
        .map((kr) => `${objective.objective_id}/${kr.kr_id}`)
    )
  );
  // The ledger now holds this sweep's rows plus earlier and hand-recorded values.
  const progress = rollUpObjectiveProgress(scope, {
    readMeasurements: deps.readMeasurements ?? ((s) => readOrganizationKrMeasurements(s)),
  });
  const notMeasured = declared
    .filter((ref) => !measured.has(ref))
    .map((ref) => ({
      key_result: ref,
      reason: manual.has(ref) ? ('manual' as const) : ('not_due_or_unreadable' as const),
      next: manual.has(ref)
        ? 'record it with pnpm organization objective kr record'
        : 'measured less than its interval ago — rerun with --force — or its metric could not be read',
    }));
  if (args.includes('--json')) {
    print({
      mode: 'apply',
      organization_id: organizationId,
      measurements: rows,
      not_measured: notMeasured,
      progress,
    });
    return;
  }
  print(
    [
      `Measured ${rows.length} of ${declared.length} key result(s).`,
      ...notMeasured.map(
        ({ key_result, reason, next }) =>
          `  not measured: ${key_result} (${reason === 'manual' ? `manual — ${next}` : next})`
      ),
      ...formatObjectiveProgress(progress),
    ].join('\n')
  );
}

function parseScope(args: string[], usage: string) {
  const organizationId = flag(args, '--organization-id');
  const tier = flag(args, '--tier') as OrganizationTier | undefined;
  const tenantSlug = flag(args, '--tenant-slug');
  const apply = args.includes('--apply');
  const dryRun = args.includes('--dry-run');
  if (!organizationId || !tier || apply === dryRun) throw new Error(usage);
  if (tier !== 'public' && !tenantSlug) {
    throw new Error(`A tenant is required for ${tier} organization scope. ${usage}`);
  }
  return { organizationId, tier, ...(tenantSlug ? { tenantSlug } : {}), dryRun };
}

export async function recordOrganizationObjectiveKr(
  args: string[],
  print: Print,
  deps: {
    record?: typeof recordOrganizationKeyResult;
    krScope?: Parameters<typeof withOrganizationKrScope>[2];
  } = {}
): Promise<void> {
  const { dryRun, ...scope } = parseScope(args, RECORD_USAGE);
  const objectiveId = flag(args, '--objective-id');
  const krId = flag(args, '--kr-id');
  const rawValue = args[args.indexOf('--value') + 1];
  const value = args.includes('--value') && rawValue?.trim() ? Number(rawValue) : Number.NaN;
  if (!objectiveId || !krId || !Number.isFinite(value)) throw new Error(RECORD_USAGE);
  const measuredAt = flag(args, '--measured-at');
  const input = { objectiveId, krId, value, ...(measuredAt ? { measuredAt } : {}) };
  if (dryRun) {
    print(
      args.includes('--json')
        ? { mode: 'dry_run', organization_id: scope.organizationId, ...input }
        : `Would record ${objectiveId}/${krId} = ${value}${measuredAt ? ` at ${measuredAt}` : ''}`
    );
    return;
  }
  const row = await withOrganizationKrScope(
    scope,
    () => (deps.record ?? recordOrganizationKeyResult)(scope, input),
    deps.krScope
  );
  if (args.includes('--json')) {
    print({ mode: 'apply', organization_id: scope.organizationId, measurement: row });
    return;
  }
  const progress = deps.record
    ? undefined
    : rollUpObjectiveProgress(scope, {
        readMeasurements: (s) => readOrganizationKrMeasurements(s),
      });
  print(
    [
      `Recorded ${objectiveId}/${krId} = ${value} (${Math.round(row.progress * 100)}% of target).`,
      ...(progress ? formatObjectiveProgress(progress) : []),
    ].join('\n')
  );
}
