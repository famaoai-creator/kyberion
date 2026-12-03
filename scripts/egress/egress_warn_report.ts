/**
 * egress_warn_report.ts — SA-04/SA-05: the warn→enforce decision needs
 * evidence. Aggregates egress_request records from the audit chain into a
 * per-hostname summary (warned vs denied) and prints an enforce-readiness
 * recommendation: flip to enforce once every warned hostname is either
 * allowlisted or confirmed unwanted.
 *
 * Usage:
 *   pnpm egress:report              # summary + recommendation
 *   pnpm egress:report -- --json    # machine-readable
 */

import * as path from 'node:path';
import { defineScript, isDirectScript } from '../lib/harness.js';
import { loadEgressPolicy } from '@agent/core/egress-policy';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeReaddir,
} from '@agent/core/secure-io';
import { isRecord, parseSafeJsonInput, readJsonLines } from '@agent/core/foundation';
import { policyDecisionFromAuditMetadata } from '@agent/core/governance/policy-decision';
import { createStandardYargs } from '@agent/core/cli-utils';

export interface EgressHostSummary {
  hostname: string;
  warned: number;
  denied: number;
  first_seen: string;
  last_seen: string;
}

export interface EgressWarnReport {
  mode: string;
  files_scanned: number;
  hosts: EgressHostSummary[];
  recommendation: string;
  /** Every valid egress row observed — decision rows AND outcome rows. */
  observations: number;
  /**
   * Lines in scanned audit files that failed JSON parsing — evidence
   * integrity failures. Positive evidence of corruption suppresses any
   * safe-to-enforce recommendation: incomplete evidence cannot prove a
   * clean window.
   */
  malformed_rows: number;
}

type EgressAuditRecord = {
  action: 'egress_request';
  timestamp: string;
  result: 'allowed' | 'denied' | 'error' | 'completed' | 'failed';
  metadata: { hostname: string } & Record<string, unknown>;
};

function parseEgressAuditValue(value: unknown): EgressAuditRecord | undefined {
  if (!isRecord(value)) return undefined;
  const hasDangerousKey = (entry: unknown): boolean => {
    if (Array.isArray(entry)) return entry.some(hasDangerousKey);
    if (!entry || typeof entry !== 'object') return false;
    const record = entry as Record<string, unknown>;
    return (
      Object.keys(record).some((key) => ['__proto__', 'constructor', 'prototype'].includes(key)) ||
      Object.values(record).some(hasDangerousKey)
    );
  };
  if (hasDangerousKey(value) || value.action !== 'egress_request') return undefined;
  if (typeof value.timestamp !== 'string' || value.timestamp.trim() === '') return undefined;
  if (
    value.result !== 'allowed' &&
    value.result !== 'denied' &&
    value.result !== 'error' &&
    value.result !== 'completed' &&
    value.result !== 'failed'
  ) {
    return undefined;
  }
  if (!isRecord(value.metadata) || typeof value.metadata.hostname !== 'string') return undefined;
  const hostname = value.metadata.hostname.trim();
  if (!hostname) return undefined;
  // Carry the full metadata record — the policy-decision envelope embedded
  // in decision rows is the classification evidence; stripping it here
  // would force the legacy result-based fallback on every modern row.
  return {
    action: 'egress_request',
    timestamp: value.timestamp,
    result: value.result,
    metadata: { ...(value.metadata as Record<string, unknown>), hostname },
  };
}

/**
 * Classify one egress audit row by its decision evidence. Decision rows
 * (deny/warn) carry the shared policy-decision envelope; rows without one
 * are legacy — classified by the pre-envelope shape. Fetch-outcome rows
 * (`completed`/`error`) are not decisions at all: counting them as warns
 * both inflates the warn totals with every successful allowlisted fetch
 * and double-counts warned hosts (a warn decision row plus the completion
 * row of the fetch it permitted).
 */
function classifyEgressRow(record: EgressAuditRecord): 'denied' | 'warned' | 'outcome' {
  const envelope = policyDecisionFromAuditMetadata(record.metadata);
  if (envelope !== undefined) {
    if (envelope.verdict === 'deny') return 'denied';
    if (envelope.raw_verdict === 'warn') return 'warned';
    return 'outcome';
  }
  // 'failed' is what the wired writer uses; 'denied' is the natural audit
  // literal for a policy denial and part of the accepted input contract.
  if (record.result === 'failed' || record.result === 'denied') return 'denied';
  if (record.result === 'allowed') return 'warned';
  // Outcome rows annotated with the decision verdict are positive evidence
  // in their own right: even when the separate warn-decision row is lost
  // (torn append, persistence failure), a completion row carrying
  // verdict 'warn' still proves the host was NOT allowlisted. Counts may
  // then include both the decision row and the outcome row of one event —
  // the warn→enforce decision turns on the warned-host set, for which
  // double evidence is harmless, and positive evidence beats inference.
  if (record.metadata.verdict === 'warn') return 'warned';
  return 'outcome';
}

function parseEgressAuditRecord(line: string): EgressAuditRecord | undefined {
  try {
    return parseEgressAuditValue(parseSafeJsonInput(line, 'egress audit entry'));
  } catch {
    return undefined;
  }
}

export function summarizeEgressRecords(lines: string[]): Map<string, EgressHostSummary> {
  return summarizeParsedEgressRecords(
    lines.map(parseEgressAuditRecord).filter(isEgressAuditRecord)
  );
}

function isEgressAuditRecord(value: EgressAuditRecord | undefined): value is EgressAuditRecord {
  return value !== undefined;
}

function summarizeParsedEgressRecords(
  records: EgressAuditRecord[]
): Map<string, EgressHostSummary> {
  const hosts = new Map<string, EgressHostSummary>();
  for (const record of records) {
    if (record.action !== 'egress_request') continue;
    const hostname = record.metadata?.hostname;
    if (!hostname) continue;
    const classification = classifyEgressRow(record);
    if (classification === 'outcome') continue; // outcome rows are not decisions
    const at = String(record.timestamp || '');
    let entry = hosts.get(hostname);
    if (!entry) {
      entry = { hostname, warned: 0, denied: 0, first_seen: at, last_seen: at };
      hosts.set(hostname, entry);
    }
    if (classification === 'denied') entry.denied += 1;
    else entry.warned += 1;
    if (at < entry.first_seen) entry.first_seen = at;
    if (at > entry.last_seen) entry.last_seen = at;
  }
  return hosts;
}

export function buildEgressWarnReport(auditDir?: string): EgressWarnReport {
  // The audit chain writes daily records to active/shared/logs/audit —
  // scanning any other root silently reports an empty observation window
  // regardless of real egress traffic.
  const dir = assertSafeRepositoryPath(auditDir ?? pathResolver.shared('logs/audit'), {
    allowMissingLeaf: true,
  });
  const records: EgressAuditRecord[] = [];
  let filesScanned = 0;
  let malformedRows = 0;
  if (safeExistsSync(dir) && safeLstat(dir).isDirectory()) {
    for (const entry of safeReaddir(dir)) {
      if (!/^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry)) continue;
      let filePath: string;
      try {
        filePath = assertSafeRepositoryPath(path.join(dir, entry), {
          allowMissingLeaf: true,
        });
        if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) continue;
      } catch {
        continue;
      }
      filesScanned += 1;
      const values = readJsonLines<unknown>(filePath, {
        onMalformed: () => {
          malformedRows += 1;
        },
      });
      for (const value of values) {
        const record = parseEgressAuditValue(value);
        if (record) records.push(record);
      }
    }
  }
  const hosts = [...summarizeParsedEgressRecords(records).values()].sort(
    (a, b) => b.warned + b.denied - (a.warned + a.denied)
  );
  const mode = loadEgressPolicy().mode ?? 'warn';
  const warnedHosts = hosts.filter((host) => host.warned > 0);
  // Observation evidence is every valid egress row — outcome rows included.
  // hosts only carries decision rows (deny/warn), so an observation window
  // of nothing but successful allowlisted fetches has observations yet no
  // host entries; that is the ideal enforce-readiness case, not silence.
  const observations = records.length;

  let recommendation: string;
  if (mode === 'enforce') {
    recommendation = 'Already enforcing.';
  } else if (filesScanned === 0 || observations === 0) {
    recommendation =
      'No egress observations recorded yet — keep warn mode and let the durable warn records accumulate before deciding.';
  } else if (warnedHosts.length === 0 && malformedRows > 0) {
    // Fail-closed: a clean window is only proven when the evidence is
    // complete. Corrupted lines could have been warn-decision rows, so an
    // apparently clean window with integrity failures is inconclusive —
    // never the basis for flipping to enforce.
    recommendation =
      `${malformedRows} corrupted audit line(s) in the observation window — evidence is incomplete, ` +
      'so the absence of warned hostnames is not conclusive. Investigate audit integrity before deciding on enforce.';
  } else if (warnedHosts.length === 0) {
    recommendation =
      'No warned hostnames in the observation window — every allowed egress hit the allowlist. Safe to set mode: enforce in egress-policy.json.';
  } else {
    recommendation =
      `${warnedHosts.length} hostname(s) still hit warn: ` +
      `${warnedHosts
        .slice(0, 5)
        .map((host) => host.hostname)
        .join(
          ', '
        )}. Allowlist the legitimate ones (manual_allowed_domains), then flip to enforce.`;
  }

  return {
    mode,
    files_scanned: filesScanned,
    hosts,
    recommendation,
    observations,
    malformed_rows: malformedRows,
  };
}

export function formatEgressWarnReport(report: EgressWarnReport): string[] {
  const lines = [
    `Egress policy mode: ${report.mode} (audit files scanned: ${report.files_scanned})`,
  ];
  for (const host of report.hosts.slice(0, 15)) {
    lines.push(
      `  ${host.hostname}: warned=${host.warned} denied=${host.denied} last=${host.last_seen}`
    );
  }
  if (report.hosts.length === 0) {
    lines.push(
      report.observations > 0
        ? `  (no warned or denied egress decisions across ${report.observations} observed egress row(s))`
        : '  (no egress records)'
    );
  }
  lines.push(`[egress-report] ${report.recommendation}`);
  return lines;
}

function main(args: string[] = []): EgressWarnReport {
  createStandardYargs(['node', 'egress_warn_report', ...args])
    .option('json', { type: 'boolean', default: false })
    .parseSync();
  return buildEgressWarnReport();
}

if (
  isDirectScript(import.meta.url, 'egress_warn_report.ts') ||
  isDirectScript(import.meta.url, 'egress_warn_report.js')
) {
  void defineScript({
    name: 'egress:report',
    flags: ['json'],
    run(context) {
      const report = main(context.argv);
      context.print(context.json ? report : formatEgressWarnReport(report).join('\n'));
      return report;
    },
  })();
}
