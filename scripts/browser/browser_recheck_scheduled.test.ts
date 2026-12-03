import { describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';
import { listRegisteredDomainOps } from '@agent/core/actuator/actuator-op-registry';
import { runInlineBrowserOperatorRecheck } from '../pipeline/pipeline-domain-ops.js';
import {
  parseScheduledRecheckArgs,
  runScheduledBrowserRechecks,
} from './browser_recheck_scheduled.js';

const JOB_A = 'BOD-11111111-1111-4111-8111-111111111111';
const JOB_B = 'BOD-22222222-2222-4222-8222-222222222222';
const JOB_C = 'BOD-44444444-4444-4444-8444-444444444444';
const SESSION = 'BCS-33333333-3333-4333-8333-333333333333';
const RECHECK = 'BOD-55555555-5555-4555-8555-555555555555';

type RunCommand = NonNullable<Parameters<typeof runScheduledBrowserRechecks>[1]>['runCommand'];

function stub(handler: (args: string[]) => unknown | Error): RunCommand {
  return vi.fn(async (args: string[], print: (text: string) => void) => {
    const result = handler(args);
    if (result instanceof Error) throw result;
    print(JSON.stringify(result));
  }) as unknown as RunCommand;
}

describe('BR-P5-09 scheduled browser recheck', () => {
  it('runs `recheck --automatic` unattended with the tenant for every target', async () => {
    const runCommand = stub(() => ({
      job_id: RECHECK,
      status: 'done',
      recheck_change: { comparable: true, changed: true },
    }));
    const report = await runScheduledBrowserRechecks(
      { targets: [{ job_id: JOB_A, session_id: SESSION }], tenant_slug: 'acme' },
      { runCommand }
    );
    expect(runCommand).toHaveBeenCalledTimes(1);
    const [args, , deps] = (runCommand as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(args).toEqual(['recheck', JOB_A, '--session', SESSION, '--automatic', '--json']);
    // A scheduled wake is never an attended operator.
    expect(deps.isInteractive()).toBe(false);
    expect(deps.tenantSlug()).toBe('acme');
    expect(report).toMatchObject({
      ok: true,
      trigger: 'automatic',
      tenant_slug: 'acme',
      total: 1,
      ran: 1,
      results: [{ job_id: JOB_A, outcome: 'ran', recheck_job_id: RECHECK, changed: true }],
    });
  });

  it('classifies skips, pauses and failures per target without stopping the batch', async () => {
    const runCommand = stub((args) => {
      const job = args[1];
      if (job === JOB_A) {
        return new Error('[BROWSER_OPERATOR_RECHECK_GRANT_REQUIRED] needs a standing grant\nmore');
      }
      if (job === JOB_B) return { job_id: RECHECK, status: 'awaiting_human_actuation' };
      return new Error('driver exploded');
    });
    const report = await runScheduledBrowserRechecks(
      {
        targets: [
          { job_id: JOB_A, session_id: SESSION },
          { job_id: JOB_B, session_id: SESSION },
          { job_id: JOB_C, session_id: SESSION },
        ],
        tenant_slug: 'acme',
      },
      { runCommand }
    );
    expect(report.results.map((r) => [r.outcome, r.skip_reason])).toEqual([
      ['skipped', 'grant_required'],
      ['paused', undefined],
      ['failed', undefined],
    ]);
    expect(report.results[0]!.detail).not.toContain('more');
    expect(report).toMatchObject({ ok: false, total: 3, skipped: 1, paused: 1, failed: 1, ran: 0 });
  });

  it.each([
    ['[BROWSER_OPERATOR_RECHECK_SUSPENDED] waiting', 'suspended'],
    ['[BROWSER_OPERATOR_RECHECK_BACKOFF] until later', 'backoff'],
    ['[BROWSER_OPERATOR_RECHECK_REFUSED] used credentials', 'refused'],
  ])('treats %s as a skip, not a failure', async (message, reason) => {
    const report = await runScheduledBrowserRechecks(
      { targets: [{ job_id: JOB_A, session_id: SESSION }], tenant_slug: 'acme' },
      { runCommand: stub(() => new Error(message)) }
    );
    expect(report.ok).toBe(true);
    expect(report.results[0]).toMatchObject({ outcome: 'skipped', skip_reason: reason });
  });

  it('falls back to the injected tenant and omits it when unknown', async () => {
    const runCommand = stub(() => ({ job_id: RECHECK, status: 'done' }));
    const withTenant = await runScheduledBrowserRechecks(
      { targets: [{ job_id: JOB_A, session_id: SESSION }] },
      { runCommand, tenantSlug: () => 'beta' }
    );
    expect(withTenant.tenant_slug).toBe('beta');
    const without = await runScheduledBrowserRechecks(
      { targets: [{ job_id: JOB_A, session_id: SESSION }] },
      { runCommand, tenantSlug: () => undefined }
    );
    expect(without).not.toHaveProperty('tenant_slug');
  });

  it('rejects malformed targets before running anything', async () => {
    const runCommand = stub(() => ({}));
    await expect(runScheduledBrowserRechecks({ targets: 'nope' }, { runCommand })).rejects.toThrow(
      /array/
    );
    await expect(
      runScheduledBrowserRechecks(
        { targets: [{ job_id: 'x', session_id: SESSION }] },
        { runCommand }
      )
    ).rejects.toThrow(/job_id/);
    await expect(
      runScheduledBrowserRechecks({ targets: [{ job_id: JOB_A, session_id: 'y' }] }, { runCommand })
    ).rejects.toThrow(/session_id/);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('an empty schedule is a clean no-op report', async () => {
    const report = await runScheduledBrowserRechecks(
      { targets: [], tenant_slug: 'acme' },
      { runCommand: stub(() => ({})) }
    );
    expect(report).toMatchObject({ ok: true, total: 0, results: [] });
  });

  it('parses --targets-json and --tenant for the direct script', () => {
    const targets = [{ job_id: JOB_A, session_id: SESSION }];
    expect(
      parseScheduledRecheckArgs(['--targets-json', JSON.stringify(targets), '--tenant', 'acme'])
    ).toEqual({ targets, tenant_slug: 'acme' });
    expect(() => parseScheduledRecheckArgs([])).toThrow(/--targets-json/);
    expect(() => parseScheduledRecheckArgs(['--targets-json', '{'])).toThrow(/valid JSON/);
  });

  describe('schedulable wiring', () => {
    const templatePath = pathResolver.rootResolve(
      'knowledge/product/pipeline-templates/browser-operator-recheck-scheduled.json'
    );

    it('ships a disabled-by-default pipeline template that calls the typed op', () => {
      const template = JSON.parse(safeReadFile(templatePath, { encoding: 'utf8' }) as string);
      expect(template.schedule).toMatchObject({
        id: 'browser-operator-recheck-scheduled',
        enabled: false,
      });
      expect(template.context.targets).toEqual([]);
      const ops = template.steps.map((step: { op: string }) => step.op);
      expect(ops).toContain('core:run_browser_operator_recheck');
      // Layered: no shell wrapper around the script.
      expect(ops).not.toContain('system:shell');
      expect(listRegisteredDomainOps('core').apply).toContain('run_browser_operator_recheck');
    });

    it('the pipeline op resolves context targets and returns the report', async () => {
      const result = await runInlineBrowserOperatorRecheck(
        {
          id: 'recheck_targets',
          op: 'core:run_browser_operator_recheck',
          params: { targets: '{{targets}}', tenant_slug: '{{tenant_slug}}', export_as: 'report' },
        } as never,
        { targets: '{{targets}}', tenant_slug: '{{tenant_slug}}', export_as: 'report' },
        { targets: [], tenant_slug: 'acme' }
      );
      expect(result).toMatchObject({ report: { ok: true, total: 0, tenant_slug: 'acme' } });
    });
  });
});
