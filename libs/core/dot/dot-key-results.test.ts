import { afterEach, describe, expect, it } from 'vitest';
import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import type { DotCharter } from './dot-charter.js';
import type { KeyResultSpec } from '../organization/key-result-spec.js';
import {
  assertDotKrFilePathAllowed,
  dotGoalGapLines,
  measureActiveDotKeyResults,
  measureDotKeyResults,
  measureOrganizationKeyResults,
  orgKrLedgerPath,
  readLatestDotKeyResults,
  readOrganizationKrMeasurements,
  recordOrganizationKeyResult,
  DOT_GOAL_GAP_PROMPT_SECTION,
  DOT_KEY_RESULTS_STATUS_SECTION,
} from './dot-key-results.js';
import { rollUpObjectiveProgress } from '../organization/organization-objective-progress.js';

const ROOT = 'active/shared/tmp/dot-key-results-tests';
const T0 = new Date('2026-10-04T00:00:00Z');
const at = (min: number) => () => new Date(T0.getTime() + min * 60_000);

const krs: KeyResultSpec[] = [
  {
    kr_id: 'errors',
    title: 'Error count',
    metric: {
      source: 'file',
      path: 'active/shared/tmp/dot-key-results-tests/m.json',
      json_path: 'a.errors',
    },
    target: 0,
    direction: 'decrease',
    baseline: 10,
    weight: 2,
    every_s: 600,
  },
  {
    kr_id: 'health',
    title: 'Health',
    metric: { source: 'signal_ratio', signal: 'up' },
    target: 100,
    direction: 'increase',
    weight: 1,
  },
];

function charter(
  extra: Partial<DotCharter['goal']> = {},
  scope: Partial<DotCharter['scope']> = {}
): DotCharter {
  return {
    kind: 'dot-charter',
    dot_id: 'kr-dot',
    version: '1.0.0',
    title: 'KR dot',
    purpose: 'x',
    status: 'active',
    scope: { tier: 'public', ...scope },
    goal: { statement: 'g', key_results: krs, ...extra },
    attention: { triggers: [] },
    authority: { authority_role: 'infrastructure_sentinel' },
    notification: { deliver_to: { surface: 'slack', channel: '#ops' } },
    runtime: { heartbeat_id: 'dot-kr-dot' },
  } as DotCharter;
}

afterEach(() => safeRmSync(ROOT, { recursive: true, force: true }));

describe('dot key results', () => {
  it('measures, respects every_s, and ranks the goal gap', async () => {
    let errors = 8;
    const deps = {
      rootDir: ROOT,
      readFile: () => JSON.stringify({ a: { errors } }),
      readSignals: () => [
        { dot_id: 'kr-dot', signal: 'up', healthy: true, measured_at: at(-5)().toISOString() },
        { dot_id: 'kr-dot', signal: 'up', healthy: false, measured_at: at(-4)().toISOString() },
      ],
    };
    // A tenant dot may read only its own confidential knowledge / public / state subtree.
    const tenantKrs = krs.map((kr) =>
      kr.metric.source === 'file'
        ? { ...kr, metric: { ...kr.metric, path: 'knowledge/confidential/acme/metrics/m.json' } }
        : kr
    ) as KeyResultSpec[];
    const c = charter({ key_results: tenantKrs }, { tenant_slug: 'acme' });
    const first = await measureDotKeyResults(c, { ...deps, now: at(0) });
    expect(first.map((r) => [r.kr_id, r.value])).toEqual([
      ['errors', 8],
      ['health', 50],
    ]);
    expect(first[0].progress).toBeCloseTo(0.2);

    errors = 4;
    // inside every_s (600s) for errors; health has the 900s default
    expect(await measureDotKeyResults(c, { ...deps, now: at(5) })).toEqual([]);
    const second = await measureDotKeyResults(c, { ...deps, now: at(11) });
    expect(second.map((r) => r.kr_id)).toEqual(['errors']);

    const latest = readLatestDotKeyResults(c, { rootDir: ROOT });
    expect(latest.get('errors')?.value).toBe(4);
    const lines = dotGoalGapLines(c, { rootDir: ROOT, now: at(12) });
    // errors gap 2*(1-0.6)=0.8, health gap 0.5
    expect(lines[0]).toContain('errors');
    expect(lines[1]).toContain('health');
    expect(lines[0]).toContain('trend ↑');
    expect(DOT_GOAL_GAP_PROMPT_SECTION.lines(c, { rootDir: ROOT, now: at(12) })[0]).toBe(
      'Largest goal gap first:'
    );
    expect(
      DOT_KEY_RESULTS_STATUS_SECTION.collect(c, { rootDir: ROOT, now: at(12) })
    ).toHaveProperty('key_results');
  });

  it('does not throw on failures and times probes out', async () => {
    const c = charter({
      key_results: [
        {
          kr_id: 'p',
          title: 'P',
          metric: { source: 'probe', probe: { type: 'file', path: 'x', expect: 'exists' } },
          target: 1,
          direction: 'increase',
        },
        {
          kr_id: 'f',
          title: 'F',
          metric: { source: 'file', path: '../../etc/passwd', json_path: 'a' },
          target: 1,
          direction: 'increase',
        },
      ],
    });
    const rows = await measureDotKeyResults(c, {
      now: at(0),
      probeTimeoutMs: 20,
      runProbe: () => new Promise(() => undefined),
    });
    expect(rows).toEqual([]);
    expect(dotGoalGapLines(c)[0]).toContain('not measured yet');
  });

  it.each([
    { organizationId: 'org-x', tenantSlug: 'acme', tier: 'confidential' as const },
    { organizationId: 'org-x', ownerNhi: 'owner-a', tier: 'personal' as const },
  ])(
    'measures scoped org metrics and org objective KRs for the roll-up port: $tier',
    async (scope) => {
      const purpose = {
        objectives: [
          {
            objective_id: 'o1',
            title: 'O1',
            key_results: [
              {
                kr_id: 'inc',
                title: 'Incidents',
                metric: { source: 'org_metric', metric: 'open_incidents' },
                target: 0,
                direction: 'decrease',
                baseline: 4,
              },
            ],
          },
        ],
      } as never;
      const rows = await measureOrganizationKeyResults(scope, {
        rootDir: ROOT,
        now: at(0),
        loadPurpose: () => purpose,
        orgMetric: () => 2,
      });
      expect(rows[0]).toMatchObject({ scope: 'org', objective_id: 'o1', value: 2 });
      expect(readOrganizationKrMeasurements(scope, { rootDir: ROOT })).toHaveLength(1);
      const rolled = rollUpObjectiveProgress(scope, {
        readMeasurements: (s) => readOrganizationKrMeasurements(s, { rootDir: ROOT }),
        loadPurpose: () => purpose,
      });
      expect(rolled.objectives[0].progress).toBeCloseTo(0.5);
    }
  );

  it('re-measures an org KR inside its interval only when forced', async () => {
    const scope = { organizationId: 'org-f', tenantSlug: 'acme', tier: 'confidential' as const };
    const purpose = {
      objectives: [
        {
          objective_id: 'o1',
          title: 'O1',
          key_results: [
            {
              kr_id: 'inc',
              title: 'Incidents',
              metric: { source: 'org_metric', metric: 'open_incidents' },
              target: 0,
              direction: 'decrease',
              baseline: 4,
            },
          ],
        },
      ],
    } as never;
    const deps = { rootDir: ROOT, loadPurpose: () => purpose, orgMetric: () => 0 };
    expect(await measureOrganizationKeyResults(scope, { ...deps, now: at(0) })).toHaveLength(1);
    // An incident opens five minutes later: the default 15-minute throttle skips it…
    const later = { ...deps, orgMetric: () => 1, now: at(5) };
    expect(await measureOrganizationKeyResults(scope, later)).toEqual([]);
    // …and an on-demand sweep with force picks it up.
    const forced = await measureOrganizationKeyResults(scope, { ...later, force: true });
    expect(forced[0]).toMatchObject({ kr_id: 'inc', value: 1 });
  });

  it('drops rows with a warning on a ledger write failure unless the caller asks to throw', async () => {
    const scope = { organizationId: 'org-w', tenantSlug: 'acme', tier: 'confidential' as const };
    const purpose = {
      objectives: [
        {
          objective_id: 'o1',
          title: 'O1',
          key_results: [
            {
              kr_id: 'inc',
              title: 'Incidents',
              metric: { source: 'org_metric', metric: 'open_incidents' },
              target: 0,
              direction: 'decrease',
            },
          ],
        },
      ],
    } as never;
    // A directory where the ledger file should be makes every append fail.
    safeMkdir(`${ROOT}/${orgKrLedgerPath(scope)}`, { recursive: true });
    const deps = { rootDir: ROOT, now: at(0), loadPurpose: () => purpose, orgMetric: () => 0 };
    expect(await measureOrganizationKeyResults(scope, deps)).toEqual([]);
    await expect(
      measureOrganizationKeyResults(scope, { ...deps, throwOnPersistError: true })
    ).rejects.toThrow(/org KR ledger write failed for org-w/);
  });

  it('measures cost org metrics from the injected cost report with window_days', async () => {
    const scope = {
      organizationId: 'org-c',
      tenantSlug: 'acme',
      tier: 'confidential' as const,
    };
    const purpose = {
      objectives: [
        {
          objective_id: 'o1',
          title: 'O1',
          key_results: [
            {
              kr_id: 'spend',
              title: 'Spend',
              metric: { source: 'org_metric', metric: 'cost_usd', window_days: 30 },
              target: 100,
              direction: 'decrease',
              baseline: 200,
            },
            {
              kr_id: 'unknowns',
              title: 'Unknown evidence',
              metric: { source: 'org_metric', metric: 'unknown_cost_calls' },
              target: 0,
              direction: 'decrease',
            },
          ],
        },
      ],
    } as never;
    const seen: Array<{ since?: string; until?: string }> = [];
    const costReport = (opts: { since?: string; until?: string }) => {
      seen.push(opts);
      const bucket = {
        key: 'm',
        cost_usd: 42,
        estimated_cost_usd: 0,
        reference_usd: 0,
        reference_cost_calls: 0,
        actual_cost_calls: 3,
        estimated_cost_calls: 0,
        included_calls: 0,
        unknown_cost_calls: 0,
        cost_complete: true,
        calls: 3,
        prompt_tokens: 100,
        completion_tokens: 50,
        cache_read_tokens: 20,
        cache_write_tokens: 10,
        cache_write_1h_tokens: 0,
      };
      return {
        since: null,
        until: null,
        total_usd: 42,
        estimated_usd: 0,
        reference_usd: 0,
        reference_cost_calls: 0,
        actual_cost_calls: 3,
        estimated_cost_calls: 0,
        included_calls: 0,
        unknown_cost_calls: 2,
        cost_complete: false,
        calls: 5,
        by_mission: [bucket],
        by_model: [bucket],
        by_day: [],
        actual_usd: 42,
        committed_usd: 0,
        resource_usage_entries: 0,
        resource_usage_cost_usd: 0,
        by_actor: [],
        by_customer: [],
        by_cost_center: [],
        by_tenant: [],
        by_organization: [],
        by_project: [],
        by_cause: [],
      } as never;
    };
    const rows = await measureOrganizationKeyResults(scope, {
      rootDir: ROOT,
      now: at(0),
      loadPurpose: () => purpose,
      costReport,
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.kr_id === 'spend')?.value).toBe(42);
    expect(rows.find((r) => r.kr_id === 'unknowns')?.value).toBe(2);
    // cost_usd spec asked for a 30-day trailing window; unknown_cost_calls defaulted to 7.
    const days = seen.map((o) =>
      Math.round((Date.parse(o.until ?? '') - Date.parse(o.since ?? '')) / 86_400_000)
    );
    expect(days.sort((a, b) => a - b)).toEqual([7, 30]);
    expect(seen.every((o) => (o as never as { scopeFilter: unknown }).scopeFilter)).toBe(true);
  });

  it('records a manual KR value that sweeps leave alone', async () => {
    const scope = { organizationId: 'org-m', tenantSlug: 'acme', tier: 'confidential' as const };
    const purpose = {
      objectives: [
        {
          objective_id: 'o1',
          title: 'O1',
          key_results: [
            {
              kr_id: 'nps',
              title: 'NPS',
              metric: { source: 'manual' },
              target: 40,
              direction: 'increase',
            },
          ],
        },
      ],
    } as never;
    expect(
      await measureOrganizationKeyResults(scope, {
        rootDir: ROOT,
        now: at(0),
        loadPurpose: () => purpose,
      })
    ).toEqual([]);
    const row = recordOrganizationKeyResult(
      scope,
      { objectiveId: 'o1', krId: 'nps', value: 30 },
      { rootDir: ROOT, now: at(5), loadPurpose: () => purpose }
    );
    expect(row).toMatchObject({
      scope: 'org',
      organization_id: 'org-m',
      objective_id: 'o1',
      kr_id: 'nps',
      value: 30,
    });
    expect(row.progress).toBeCloseTo(0.75);
    expect(readOrganizationKrMeasurements(scope, { rootDir: ROOT })).toEqual([row]);
    expect(() =>
      recordOrganizationKeyResult(
        scope,
        { objectiveId: 'o1', krId: 'nope', value: 1 },
        { loadPurpose: () => purpose }
      )
    ).toThrow('Key result not found');
    expect(() =>
      recordOrganizationKeyResult(
        scope,
        { objectiveId: 'o9', krId: 'nps', value: 1 },
        { loadPurpose: () => purpose }
      )
    ).toThrow('Objective not found');
    expect(() =>
      recordOrganizationKeyResult(
        scope,
        { objectiveId: 'o1', krId: 'nps', value: Number.NaN },
        { loadPurpose: () => purpose }
      )
    ).toThrow('finite number');
    expect(() =>
      recordOrganizationKeyResult(
        scope,
        { objectiveId: 'o1', krId: 'nps', value: 1, measuredAt: 'yesterday' },
        { loadPurpose: () => purpose }
      )
    ).toThrow('ISO-8601');
  });

  it('sweep dedupes orgs referenced by several dots', async () => {
    const withRef = (id: string) =>
      ({
        ...charter({ key_results: [] }, { organization_id: 'org-y' }),
        dot_id: id,
        team: { goal_ref: { objective_id: 'o1' } },
      }) as unknown as DotCharter;
    let loads = 0;
    const result = await measureActiveDotKeyResults([withRef('a'), withRef('b')], {
      now: at(0),
      loadPurpose: () => {
        loads += 1;
        return null;
      },
    });
    expect(loads).toBe(1);
    expect(result.orgs_measured).toBe(1);
    safeRmSync('active/shared/runtime/dot/org-kr-ledger.jsonl', { force: true });
    void safeMkdir;
    void safeWriteFile;
  });
});

describe('file metric tenant confinement', () => {
  const fileKr = (p: string): KeyResultSpec => ({
    kr_id: 'leak',
    title: 'Leak',
    metric: { source: 'file', path: p, json_path: 'n' },
    target: 0,
    direction: 'decrease',
  });

  it("a tenant dot cannot read another tenant's confidential knowledge (file never opened)", async () => {
    const reads: string[] = [];
    const c = charter(
      { key_results: [fileKr('knowledge/confidential/globex/kpi.json')] },
      {
        tier: 'confidential',
        tenant_slug: 'acme',
      }
    );
    const rows = await measureDotKeyResults(c, {
      rootDir: ROOT,
      now: at(0),
      readFile: (rel) => {
        reads.push(rel);
        return JSON.stringify({ n: 1 });
      },
    });
    expect(rows).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('allows own confidential, public knowledge and the own state subtree; denies the rest', () => {
    const acme = { tenantSlug: 'acme', stateRoot: 'active/shared/runtime/dot/tenants/acme' };
    expect(() =>
      assertDotKrFilePathAllowed('knowledge/confidential/acme/k.json', acme)
    ).not.toThrow();
    expect(() => assertDotKrFilePathAllowed('knowledge/public/k.json', acme)).not.toThrow();
    expect(() =>
      assertDotKrFilePathAllowed('active/shared/runtime/dot/tenants/acme/x.json', acme)
    ).not.toThrow();
    for (const bad of [
      'knowledge/confidential/globex/k.json',
      'knowledge/confidential/acme/../globex/k.json',
      'knowledge/personal/me.json',
      'active/shared/runtime/dot/tenants/globex/x.json',
      'active/shared/tmp/m.json',
      '/etc/passwd',
      '../outside.json',
    ]) {
      expect(() => assertDotKrFilePathAllowed(bad, acme), bad).toThrow();
    }
    expect(() => assertDotKrFilePathAllowed('active/shared/tmp/m.json', {})).not.toThrow();
    for (const bad of [
      'knowledge/confidential/acme/k.json',
      'knowledge/personal/me.json',
      'active/shared/runtime/dot/tenants/acme/x.json',
    ]) {
      expect(() => assertDotKrFilePathAllowed(bad, {}), bad).toThrow();
    }
  });

  it('measures each charter inside its own execution context', async () => {
    const seen: string[] = [];
    await measureActiveDotKeyResults(
      [
        charter({ key_results: [] }, { tier: 'confidential', tenant_slug: 'acme' }),
        charter({ key_results: [] }),
      ],
      {
        rootDir: ROOT,
        runAs: async (c, fn) => {
          seen.push(`${c.authority.authority_role}:${c.scope.tenant_slug ?? '-'}`);
          return fn();
        },
      }
    );
    expect(seen).toEqual(['infrastructure_sentinel:acme', 'infrastructure_sentinel:-']);
  });
});
