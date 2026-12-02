import { afterEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeSymlinkSync, safeWriteFile } from '@agent/core/secure-io';
import { buildEgressWarnReport, summarizeEgressRecords } from './egress_warn_report.js';
import { policyDecisionEnvelope } from '@agent/core/governance/policy-decision';

const egressLoaderTestDir = pathResolver.sharedTmp(`egress-warn-report-${process.pid}`);

afterEach(() => {
  safeRmSync(egressLoaderTestDir, { recursive: true, force: true });
});

function line(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

describe('summarizeEgressRecords (SA-04/SA-05)', () => {
  it('groups warn and deny counts per hostname with seen bounds', () => {
    const hosts = summarizeEgressRecords([
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:00.000Z',
        result: 'allowed',
        metadata: { hostname: 'api.example.com', verdict: 'warn' },
      }),
      line({
        action: 'egress_request',
        timestamp: '2026-07-11T00:00:00.000Z',
        result: 'allowed',
        metadata: { hostname: 'api.example.com', verdict: 'warn' },
      }),
      line({
        action: 'egress_request',
        timestamp: '2026-07-11T01:00:00.000Z',
        result: 'failed',
        metadata: { hostname: 'evil.example.net' },
      }),
      line({ action: 'meeting.speak', metadata: { hostname: 'ignored.example' } }),
      'not json',
    ]);

    expect(hosts.size).toBe(2);
    const api = hosts.get('api.example.com');
    expect(api).toMatchObject({ warned: 2, denied: 0 });
    expect(api?.first_seen).toBe('2026-07-10T00:00:00.000Z');
    expect(api?.last_seen).toBe('2026-07-11T00:00:00.000Z');
    expect(hosts.get('evil.example.net')).toMatchObject({ warned: 0, denied: 1 });
  });

  it('does not count successful-fetch outcome rows as warns (round-9 miscount fix)', () => {
    const hosts = summarizeEgressRecords([
      // Legacy warn decision row.
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:00.000Z',
        result: 'allowed',
        metadata: { hostname: 'api.example.com', verdict: 'warn' },
      }),
      // The completion row of the fetch that warn decision permitted —
      // must count as neither warned nor denied.
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:01.000Z',
        result: 'completed',
        metadata: { hostname: 'api.example.com', mode: 'warn', allowed: true },
      }),
      // A plain successful allowlisted fetch — previously inflated warns.
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:02.000Z',
        result: 'completed',
        metadata: { hostname: 'cdn.example.com', mode: 'warn', allowed: true },
      }),
    ]);
    expect(hosts.get('api.example.com')).toMatchObject({ warned: 1, denied: 0 });
    // cdn.example.com produced only outcome rows — it is not a warned host.
    expect(hosts.has('cdn.example.com')).toBe(false);
  });

  it('classifies envelope-carrying rows by the embedded decision, not the result literal', () => {
    const envelope = policyDecisionEnvelope({
      policy_id: 'egress-policy',
      raw_verdict: 'deny',
      reason: 'blocked host',
      subject: 'evil.example.net',
    });
    const warnEnvelope = policyDecisionEnvelope({
      policy_id: 'egress-policy',
      raw_verdict: 'warn',
      reason: 'unlisted host',
      subject: 'api2.example.com',
    });
    const hosts = summarizeEgressRecords([
      // Discriminating rows: result literals that the legacy fallback would
      // classify differently (or skip), so only envelope-driven
      // classification produces these counts.
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:00.000Z',
        result: 'completed',
        metadata: { hostname: 'evil.example.net', policy_decision: envelope },
      }),
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:01.000Z',
        result: 'completed',
        metadata: { hostname: 'api2.example.com', policy_decision: warnEnvelope },
      }),
    ]);
    expect(hosts.get('evil.example.net')).toMatchObject({ warned: 0, denied: 1 });
    expect(hosts.get('api2.example.com')).toMatchObject({ warned: 1, denied: 0 });
  });

  it('classifies legacy result: denied rows as denied', () => {
    const hosts = summarizeEgressRecords([
      line({
        action: 'egress_request',
        timestamp: '2026-07-10T00:00:00.000Z',
        result: 'denied',
        metadata: { hostname: 'evil.example.net' },
      }),
    ]);
    expect(hosts.get('evil.example.net')).toMatchObject({ warned: 0, denied: 1 });
  });

  it('recommends enforce when observations exist but every fetch was allowlisted (outcome-only window)', () => {
    safeMkdir(egressLoaderTestDir, { recursive: true });
    safeWriteFile(
      `${egressLoaderTestDir}/audit-2026-08-31.jsonl`,
      `${line({
        action: 'egress_request',
        timestamp: '2026-08-31T00:00:00.000Z',
        result: 'completed',
        metadata: { hostname: 'cdn.example.com', mode: 'warn', allowed: true },
      })}\n`
    );
    const report = buildEgressWarnReport(egressLoaderTestDir);
    // Outcome-only traffic IS observation evidence: no warned hostnames
    // means enforce is safe, not that nothing was observed.
    expect(report.recommendation).toContain('Safe to set mode: enforce');
    expect(report.recommendation).not.toContain('No egress observations');
  });

  it('does not read symlinked audit records', () => {
    const target = `${egressLoaderTestDir}/target.jsonl`;
    const link = `${egressLoaderTestDir}/audit-2026-08-31.jsonl`;
    safeMkdir(egressLoaderTestDir, { recursive: true });
    safeWriteFile(
      target,
      `${line({
        action: 'egress_request',
        timestamp: '2026-08-31T00:00:00.000Z',
        result: 'allowed',
        metadata: { hostname: 'external.example.com', verdict: 'warn' },
      })}\n`
    );
    safeSymlinkSync(target, link);

    const report = buildEgressWarnReport(egressLoaderTestDir);
    expect(report.files_scanned).toBe(0);
    expect(report.hosts).toEqual([]);
  });

  it('skips malformed egress records instead of coercing their fields', () => {
    const hosts = summarizeEgressRecords([
      line({
        action: 'egress_request',
        timestamp: 42,
        result: 'allowed',
        metadata: { hostname: 'x' },
      }),
      line({
        action: 'egress_request',
        timestamp: '2026-08-31',
        result: 'unknown',
        metadata: { hostname: 'x' },
      }),
      line({
        action: 'egress_request',
        timestamp: '2026-08-31',
        result: 'allowed',
        metadata: { hostname: [] },
      }),
      line({
        action: 'egress_request',
        timestamp: '2026-08-31',
        result: 'allowed',
        metadata: { hostname: 'valid.example' },
      }),
    ]);
    expect([...hosts.keys()]).toEqual(['valid.example']);
  });
});
