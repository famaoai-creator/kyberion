import { describe, expect, it } from 'vitest';
import {
  formatObjectiveProgress,
  measureOrganizationObjectives,
  recordOrganizationObjectiveKr,
  withOrganizationKrScope,
} from './organization_objective_measure.js';

describe('organization objective kr measure', () => {
  it('formats objective progress with each key result', () => {
    expect(
      formatObjectiveProgress({
        organization_id: 'acme',
        objectives: [
          {
            objective_id: 'obj-a',
            title: 'Halve activation time',
            progress: 0.5,
            key_results: [
              { kr_id: 'kr-1', weight: 1, progress: 1 },
              { kr_id: 'kr-2', weight: 1, progress: 0 },
            ],
            unmeasured_krs: [],
          },
          {
            objective_id: 'obj-b',
            title: 'Unmeasured goal',
            key_results: [{ kr_id: 'kr-3', weight: 1 }],
            unmeasured_krs: ['kr-3'],
          },
          {
            objective_id: 'obj-c',
            title: 'No key results yet',
            key_results: [],
            unmeasured_krs: [],
          },
        ],
      })
    ).toEqual([
      'Objective: Halve activation time — 50% (kr-1 100%, kr-2 0%)',
      'Objective: Unmeasured goal — unmeasured (kr-3 unmeasured)',
      'Objective: No key results yet — unmeasured (no key results)',
    ]);
  });

  it('shows how old the oldest key-result measurement is', () => {
    expect(
      formatObjectiveProgress(
        {
          organization_id: 'acme',
          objectives: [
            {
              objective_id: 'obj-a',
              title: 'Stable billing',
              progress: 1,
              key_results: [
                { kr_id: 'kr-1', weight: 1, progress: 1, measured_at: '2026-10-07T00:48:00.000Z' },
                { kr_id: 'kr-2', weight: 1, progress: 1, measured_at: '2026-10-06T22:00:00.000Z' },
              ],
              unmeasured_krs: [],
            },
          ],
        },
        new Date('2026-10-07T01:00:00.000Z')
      )
    ).toEqual(['Objective: Stable billing — 100% (kr-1 100%, kr-2 100%) · measured 3h ago']);
  });

  it('passes --force through to the sweep', async () => {
    const seen: unknown[] = [];
    await measureOrganizationObjectives(
      ['--organization-id', 'acme', '--tier', 'public', '--apply', '--force'],
      () => undefined,
      {
        measure: async (_scope, deps) => {
          seen.push(deps);
          return [];
        },
        readMeasurements: () => [],
      }
    );
    expect(seen).toEqual([{ force: true, throwOnPersistError: true }]);
  });

  it('requires exactly one of --dry-run and --apply and a tenant for confidential scope', async () => {
    const print = () => undefined;
    await expect(
      measureOrganizationObjectives(['--organization-id', 'acme', '--tier', 'public'], print)
    ).rejects.toThrow('--dry-run|--apply');
    await expect(
      measureOrganizationObjectives(
        ['--organization-id', 'acme', '--tier', 'confidential', '--apply'],
        print
      )
    ).rejects.toThrow('A tenant is required');
  });

  it('records a key result value only with a finite --value and an explicit mode', async () => {
    const lines: unknown[] = [];
    const print = (value: unknown) => lines.push(value);
    const scope = ['--organization-id', 'acme', '--tier', 'public'];
    const kr = ['--objective-id', 'obj-a', '--kr-id', 'kr-1'];
    await expect(
      recordOrganizationObjectiveKr([...scope, ...kr, '--value', 'ten', '--apply'], print)
    ).rejects.toThrow('kr record');
    await expect(
      recordOrganizationObjectiveKr([...scope, ...kr, '--value', '3'], print)
    ).rejects.toThrow('--dry-run|--apply');
    await recordOrganizationObjectiveKr([...scope, ...kr, '--value', '-2', '--dry-run'], print);
    expect(lines).toEqual(['Would record obj-a/kr-1 = -2']);
    const calls: unknown[] = [];
    await recordOrganizationObjectiveKr([...scope, ...kr, '--value', '3', '--apply'], print, {
      record: (recordScope, input) => {
        calls.push([recordScope, input]);
        return {
          scope: 'org',
          organization_id: 'acme',
          objective_id: 'obj-a',
          kr_id: 'kr-1',
          value: 3,
          progress: 0.5,
          measured_at: '2026-10-05T00:00:00.000Z',
        };
      },
    });
    expect(calls).toEqual([
      [
        { organizationId: 'acme', tier: 'public' },
        { objectiveId: 'obj-a', krId: 'kr-1', value: 3 },
      ],
    ]);
    expect(lines[1]).toBe('Recorded obj-a/kr-1 = 3 (50% of target).');
  });

  describe('KR ledger write scope', () => {
    const scope = { organizationId: 'org-a', tier: 'confidential' as const, tenantSlug: 'acme' };
    const charter = { dot_id: 'org-cadence-x', status: 'active' } as never;

    it("runs a confidential write as the organization's cadence dot", async () => {
      const ran: unknown[] = [];
      const result = await withOrganizationKrScope(scope, () => 'measured', {
        identity: () => ({ tenantSlug: 'acme' }),
        find: (id) => {
          ran.push(id);
          return { charter } as never;
        },
        runAs: async (c, fn) => {
          ran.push(c);
          return fn();
        },
      });
      expect(result).toBe('measured');
      expect(ran[0]).toMatch(/^org-cadence-/);
      expect(ran[1]).toBe(charter);
    });

    it('refuses a --tenant-slug that is not the bound tenant', async () => {
      await expect(
        withOrganizationKrScope(scope, () => 'never', {
          identity: () => ({ tenantSlug: 'other' }),
          find: () => ({ charter }) as never,
          runAs: async (_c, fn) => fn(),
        })
      ).rejects.toThrow(/KR_SCOPE_TENANT_MISMATCH/);
    });

    it('runs public scope and organizations without a cadence dot directly', async () => {
      let runAs = 0;
      const deps = {
        identity: () => ({ tenantSlug: 'acme' }),
        find: () => undefined,
        runAs: async <T>(_c: unknown, fn: () => Promise<T>) => {
          runAs += 1;
          return fn();
        },
      };
      expect(
        await withOrganizationKrScope({ organizationId: 'p', tier: 'public' }, () => 1, deps)
      ).toBe(1);
      expect(await withOrganizationKrScope(scope, () => 2, deps)).toBe(2);
      expect(runAs).toBe(0);
    });
  });
});
