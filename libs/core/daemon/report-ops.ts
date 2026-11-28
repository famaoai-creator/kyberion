/**
 * LE-03 (rollout batch 2): report/verify sweeps as callable library functions,
 * exposed as in-process `system:*` capture ops. Same rationale as
 * reconcile-ops.ts — the logic used to live in scripts reachable only via
 * `system:shell`/`system:exec` wrapper steps, invisible to trace spans and
 * structured-result consumers. The scripts remain as thin CLI shells.
 */

import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeWriteFile,
} from '../secure-io.js';
import { auditChain } from '../governance/audit-chain.js';
import {
  GLOBAL_LEDGER_PATH,
  verifyAllLedgerIntegrity,
  verifyLedgerIntegrityDetailed,
} from '../governance/ledger.js';
import {
  listMemoryPromotionCandidates,
  type MemoryCandidate,
} from '../knowledge/memory-promotion-queue.js';
import { summarizeHeuristics, type HeuristicReport } from '../knowledge/heuristic-feedback.js';
import { currentScope, type ScopeContext } from '../scope-context.js';
import { readJsonLines } from '../foundation/json.js';
import { nowIso } from '../foundation/time.js';
import {
  buildTaskRoutingSamples,
  summarizeTaskRouting,
  type TaskRoutingSample,
  type TaskRoutingSummaryRow,
} from './task-model-routing-report.js';
export {
  buildTaskRoutingSamples,
  summarizeTaskRouting,
  type TaskRoutingSample,
  type TaskRoutingSummaryRow,
};
import {
  readSupervisorEvents,
  SUPERVISOR_EVENTS_FILE_PATTERN,
  SUPERVISOR_EVENTS_LEGACY_FILE,
} from '../agent/agent-runtime-events.js';
import { activeModelPerformanceScope } from '../reasoning/model-performance-scope.js';
import { resolveOwnerScope, SHARED_TENANT } from '../governance/owner-scope.js';
import { classifyStorageFloorPath } from '../storage-layout.js';
import { KNOWLEDGE_TIER_RANK } from '../foundation/knowledge-tier.js';
import {
  loadScopedModelPerformanceIndex,
  modelRoleQualityScore,
  MODEL_PERFORMANCE_MIN_SAMPLES,
  type ModelRolePerformance,
} from '../reasoning/model-performance-index.js';

// ─── audit verify (SA-01) ───────────────────────────────────

export interface AuditVerifyCliReport {
  ok: boolean;
  audit: ReturnType<typeof auditChain.verify>;
  ledgers: Array<{
    path: string;
    ok: boolean;
    total: number;
    corrupted: string[];
    missingKey: boolean;
    /** Unkeyed (`sha256`) legacy entries: not tamper-evident without the key. */
    unkeyed: number;
    missing?: boolean;
    /** Rotated segments verified before the live file (MSN-STORE-BOUNDS-3). */
    segments?: string[];
    /**
     * Oldest present file opens with a keyed segment marker. Clean only with a
     * signed LEDGER_SEGMENT_ARCHIVED receipt on the chain; otherwise an
     * `unproven_anchor` finding is reported.
     */
    anchoredFrom?: string;
    /** Set for a tenant ledger partition (D9). */
    tier?: string;
    tenant_slug?: string;
  }>;
  /** Tenant ledger partitions this process may not verify (another tenant of a bound caller). */
  tenantLedgersWithheld?: number;
  tenantMirrors: {
    ok: boolean;
    findings: string[];
    /** Tenant mirror partitions this process may not verify (another tenant of a bound caller). */
    withheld?: number;
  };
  promotionQueue: {
    ok: boolean;
    total: number;
    audited: number;
    legacyUnlinked: number;
    findings: string[];
  };
}

export function collectAuditVerifyReport(
  input: {
    since?: string;
    ledgers?: string[];
    /**
     * Accept an unkeyed (`sha256`) legacy prefix. Off by default: a chain
     * rewritten as unkeyed from genesis would otherwise verify.
     */
    allowLegacyUnkeyed?: boolean;
  } = {}
): AuditVerifyCliReport {
  const requireKeyed = !input.allowLegacyUnkeyed;
  const audit = auditChain.verify({ since: input.since, requireKeyed });
  const ledgerPaths = [GLOBAL_LEDGER_PATH, ...(input.ledgers ?? [])].filter(
    (item, index, all) => all.indexOf(item) === index
  );
  const ledgers: AuditVerifyCliReport['ledgers'] = ledgerPaths.map((ledgerPath) => {
    const report = verifyLedgerIntegrityDetailed(ledgerPath, { requireKeyed });
    return {
      path: ledgerPath,
      ok: report.ok,
      total: report.total,
      corrupted: report.corrupted,
      missingKey: report.missingKey,
      unkeyed: report.unkeyed,
      ...(report.segments ? { segments: report.segments } : {}),
      ...(report.anchoredFrom ? { anchoredFrom: report.anchoredFrom } : {}),
      // Right after a rotation the live file is absent but its segments hold the chain.
      ...(safeExistsSync(ledgerPath) || report.segments ? {} : { missing: true }),
    };
  });
  // D9: tenant mission events live in the tenant ledger partitions — one hash
  // chain per file, each verified as the tenant-bound store role. Partitions of
  // another tenant than a bound caller's are withheld (counted, never read).
  const scopedLedgers = verifyAllLedgerIntegrity();
  for (const tenantLedger of scopedLedgers.ledgers) {
    if (!tenantLedger.tenant_slug || ledgerPaths.includes(tenantLedger.path)) continue;
    ledgers.push({
      path: tenantLedger.path,
      ok: tenantLedger.ok,
      total: tenantLedger.total,
      corrupted: tenantLedger.corrupted,
      missingKey: tenantLedger.missingKey,
      unkeyed: tenantLedger.unkeyed,
      ...(tenantLedger.segments ? { segments: tenantLedger.segments } : {}),
      ...(tenantLedger.anchoredFrom ? { anchoredFrom: tenantLedger.anchoredFrom } : {}),
      tier: tenantLedger.tier,
      tenant_slug: tenantLedger.tenant_slug,
    });
  }
  const tenantMirrors = auditChain.verifyTenantMirrors();
  const auditEntries =
    typeof (auditChain as any).loadAll === 'function' ? (auditChain as any).loadAll() : [];
  const auditById = new Map(
    (auditEntries as Array<{ id?: string; tenantSlug?: string }>).map((entry) => [entry.id, entry])
  );
  const promotionCandidates = listMemoryPromotionCandidates();
  const promotionFindings: string[] = [];
  let audited = 0;
  let legacyUnlinked = 0;
  for (const candidate of promotionCandidates) {
    if (!candidate.audit_ref) {
      legacyUnlinked += 1;
      continue;
    }
    const auditId = candidate.audit_ref.replace(/^audit:/u, '');
    const auditEntry = auditById.get(auditId);
    if (!auditEntry) {
      promotionFindings.push(`${candidate.candidate_id}: missing audit entry ${auditId}`);
      continue;
    }
    if (candidate.scope?.tenant_slug && auditEntry.tenantSlug !== candidate.scope.tenant_slug) {
      promotionFindings.push(
        `${candidate.candidate_id}: audit tenant does not match candidate scope`
      );
      continue;
    }
    audited += 1;
  }
  const promotionQueue = {
    ok: promotionFindings.length === 0,
    total: promotionCandidates.length,
    audited,
    legacyUnlinked,
    findings: promotionFindings,
  };
  return {
    ok:
      audit.corrupted.length === 0 &&
      ledgers.every((ledger) => ledger.ok) &&
      tenantMirrors.ok &&
      promotionQueue.ok,
    audit,
    ledgers,
    ...(scopedLedgers.withheld > 0 ? { tenantLedgersWithheld: scopedLedgers.withheld } : {}),
    tenantMirrors,
    promotionQueue,
  };
}

export function formatAuditVerifyReport(report: AuditVerifyCliReport): string[] {
  const lines = [
    `Audit chain: ${report.audit.corrupted.length === 0 ? 'ok' : 'failed'}; entries=${report.audit.total}; corrupted=${report.audit.corrupted.length}`,
  ];
  if (report.audit.boundaryLimited) {
    lines.push('  - since-boundary: earlier chain continuity was not checked');
  }
  if (report.audit.unkeyed) {
    lines.push(
      `  - unkeyed legacy entries: ${report.audit.unkeyed} (not tamper-evident; accepted only with --allow-legacy-unkeyed)`
    );
  }
  if (report.audit.corrupted.length > 0) {
    lines.push(`  - findings: ${report.audit.corrupted.join(', ')}`);
  }
  for (const ledger of report.ledgers) {
    lines.push(
      `Ledger: ${ledger.ok ? 'ok' : 'failed'}; entries=${ledger.total}; path=${ledger.path}` +
        (ledger.tenant_slug ? `; tenant=${ledger.tenant_slug}; tier=${ledger.tier}` : '') +
        (ledger.segments?.length ? `; segments=${ledger.segments.length}` : '')
    );
    if (ledger.anchoredFrom) {
      const unproven = ledger.corrupted.some((finding) => finding.includes(':unproven_anchor:'));
      lines.push(
        unproven
          ? `  - chain starts after segment ${ledger.anchoredFrom}, which has no archive receipt on the chain (segments were removed outside the storage janitor)`
          : `  - chain continues from archived segment ${ledger.anchoredFrom} (storage-janitor archive receipt on the chain)`
      );
    }
    if (ledger.corrupted.length > 0) {
      lines.push(`  - findings: ${ledger.corrupted.join(', ')}`);
    }
    if (ledger.missingKey) {
      lines.push('  - missing HMAC key for one or more ledger entries');
    }
    if (ledger.unkeyed) {
      lines.push(
        `  - unkeyed legacy entries: ${ledger.unkeyed} (not tamper-evident; accepted only with --allow-legacy-unkeyed)`
      );
    }
  }
  if (report.tenantLedgersWithheld) {
    lines.push(
      `  - tenant ledgers withheld: ${report.tenantLedgersWithheld} (another tenant than this process's; verify from an unbound operator process)`
    );
  }
  lines.push(`Tenant mirrors: ${report.tenantMirrors.ok ? 'ok' : 'failed'}`);
  if (report.tenantMirrors.withheld) {
    lines.push(
      `  - tenant mirrors withheld: ${report.tenantMirrors.withheld} (another tenant than this process's; verify from an unbound operator process)`
    );
  }
  if (report.tenantMirrors.findings.length > 0) {
    lines.push(`  - findings: ${report.tenantMirrors.findings.join(', ')}`);
  }
  lines.push(
    `Promotion queue: ${report.promotionQueue.ok ? 'ok' : 'failed'}; total=${report.promotionQueue.total}; audited=${report.promotionQueue.audited}; legacy_unlinked=${report.promotionQueue.legacyUnlinked}`
  );
  if (report.promotionQueue.findings.length > 0) {
    lines.push(`  - findings: ${report.promotionQueue.findings.join(', ')}`);
  }
  return lines;
}

// ─── memory promotion queue summary (KM-03) ─────────────────

export interface MemoryPromotionQueueSummaryRow {
  candidate_id: string;
  status: string;
  proposed_memory_kind: string;
  sensitivity_tier: string;
  source_ref: string;
  queued_at: string;
  age_days: number;
  occurrences: number;
  ratification_required: boolean;
}

function computeAgeDays(queuedAt: string): number {
  const ts = Date.parse(queuedAt);
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, Math.round(((Date.now() - ts) / (1000 * 60 * 60 * 24)) * 10) / 10);
}

export function summarizeMemoryPromotionQueue(status?: string): MemoryPromotionQueueSummaryRow[] {
  const filterStatus = String(status || '')
    .trim()
    .toLowerCase();
  return listMemoryPromotionCandidates()
    .filter((row) => (filterStatus ? row.status === filterStatus : true))
    .sort((a, b) => b.queued_at.localeCompare(a.queued_at))
    .map((row) => ({
      candidate_id: row.candidate_id,
      status: row.status,
      proposed_memory_kind: row.proposed_memory_kind,
      sensitivity_tier: row.sensitivity_tier,
      source_ref: row.source_ref,
      queued_at: row.queued_at,
      age_days: computeAgeDays(row.queued_at),
      occurrences: typeof row.occurrences === 'number' && row.occurrences > 0 ? row.occurrences : 1,
      ratification_required: row.ratification_required,
    }));
}

export function formatMemoryPromotionQueueMarkdown(rows: MemoryPromotionQueueSummaryRow[]): string {
  const lines = [
    '# Memory Promotion Queue Summary',
    '',
    '| Candidate | Status | Kind | Tier | Occurrences | Age (days) | Ratification | Source |',
    '|---|---|---|---|---:|---:|---|---|',
  ];
  for (const row of rows) {
    lines.push(
      `| ${row.candidate_id} | ${row.status} | ${row.proposed_memory_kind} | ${row.sensitivity_tier} | ${row.occurrences} | ${row.age_days.toFixed(1)} | ${row.ratification_required ? 'yes' : 'no'} | ${row.source_ref} |`
    );
  }
  if (rows.length === 0) {
    lines.push('| - | - | - | - | - | - | - | - |');
  }
  lines.push('');
  lines.push(`rows=${rows.length}`);
  return lines.join('\n');
}

export interface MemoryPromotionQueueSummaryResult {
  rows: MemoryPromotionQueueSummaryRow[];
  markdown: string;
  output_path?: string;
}

/** Op-shaped entry: summarize and optionally persist (markdown) to output_path. */
export function runMemoryPromotionQueueSummary(
  input: { status?: string; output_path?: string } = {}
): MemoryPromotionQueueSummaryResult {
  const rows = summarizeMemoryPromotionQueue(input.status);
  const markdown = formatMemoryPromotionQueueMarkdown(rows);
  let outputPath: string | undefined;
  if (input.output_path) {
    outputPath = assertSafeRepositoryPath(pathResolver.resolve(input.output_path), {
      allowMissingLeaf: true,
    });
    safeWriteFile(outputPath, `${markdown}\n`);
  }
  return { rows, markdown, ...(outputPath ? { output_path: outputPath } : {}) };
}

// ─── knowledge validation sweep (KO-17/19) ─────────────────

export interface KnowledgeValidationFinding {
  code: 'legacy_unscoped_candidate' | 'missing_tenant_scope' | 'tenant_reference_mismatch';
  candidate_id: string;
  detail: string;
  severity: 'warning' | 'error';
}

export interface KnowledgeValidationSweepResult {
  generated_at: string;
  scope?: ScopeContext;
  status: 'ok' | 'attention';
  heuristics: HeuristicReport;
  promotion_queue: {
    visible_count: number;
    queued_count: number;
    legacy_unscoped_count: number;
    scoped_count: number;
    audited_count: number;
    missing_audit_ref_count: number;
  };
  findings: KnowledgeValidationFinding[];
}

function candidateVisibleInScope(candidate: MemoryCandidate, scope?: ScopeContext): boolean {
  if (!scope?.tenant_slug) return true;
  return candidate.scope?.tenant_slug === scope.tenant_slug;
}

function tenantReferenceMismatch(candidate: MemoryCandidate): boolean {
  const tenant = candidate.scope?.tenant_slug;
  if (!tenant) return false;
  return [...candidate.evidence_refs, candidate.source_ref, candidate.promoted_ref || ''].some(
    (ref) => {
      const match = ref.match(/knowledge\/confidential\/([^/]+)/u);
      return Boolean(match && match[1] !== tenant);
    }
  );
}

/**
 * Read-only weekly hygiene sweep for feedback-derived knowledge. It reports
 * legacy records and scope violations but never changes queue status or
 * demotes knowledge. Tenant-scoped callers only see their own queue rows.
 */
export function runKnowledgeValidationSweep(
  input: { scope?: ScopeContext } = {}
): KnowledgeValidationSweepResult {
  const scope = input.scope ?? currentScope();
  const visible = listMemoryPromotionCandidates().filter((candidate) =>
    candidateVisibleInScope(candidate, scope)
  );
  const findings: KnowledgeValidationFinding[] = [];
  for (const candidate of visible) {
    if (!candidate.scope) {
      findings.push({
        code: 'legacy_unscoped_candidate',
        candidate_id: candidate.candidate_id,
        detail: 'promotion queue record has no scope envelope; review before promotion',
        severity: 'warning',
      });
      continue;
    }
    if (candidate.scope.tier === 'confidential' && !candidate.scope.tenant_slug) {
      findings.push({
        code: 'missing_tenant_scope',
        candidate_id: candidate.candidate_id,
        detail: 'confidential promotion candidate is missing tenant_slug',
        severity: 'error',
      });
    }
    if (tenantReferenceMismatch(candidate)) {
      findings.push({
        code: 'tenant_reference_mismatch',
        candidate_id: candidate.candidate_id,
        detail: 'evidence or promoted reference names a different confidential tenant',
        severity: 'error',
      });
    }
  }
  const queued = visible.filter((candidate) => candidate.status === 'queued');
  const errors = findings.some((finding) => finding.severity === 'error');
  return {
    generated_at: nowIso(),
    ...(scope ? { scope } : {}),
    status: errors ? 'attention' : 'ok',
    heuristics: summarizeHeuristics(10),
    promotion_queue: {
      visible_count: visible.length,
      queued_count: queued.length,
      legacy_unscoped_count: visible.filter((candidate) => !candidate.scope).length,
      scoped_count: visible.filter((candidate) => Boolean(candidate.scope)).length,
      audited_count: visible.filter((candidate) => Boolean(candidate.audit_ref)).length,
      missing_audit_ref_count: visible.filter((candidate) => !candidate.audit_ref).length,
    },
    findings,
  };
}

// ─── task model routing summary (MO-05) ─────────────────────

export function writeTaskRoutingSummary(input: {
  samples: TaskRoutingSample[];
  rows: TaskRoutingSummaryRow[];
  outputPath: string;
  quality?: TaskRoutingQuality;
}): void {
  const outputPath = assertSafeRepositoryPath(input.outputPath, { allowMissingLeaf: true });
  safeWriteFile(
    outputPath,
    JSON.stringify(
      {
        samples: input.samples,
        rows: input.rows,
        ...(input.quality ? { quality: input.quality } : {}),
      },
      null,
      2
    ),
    { mkdir: true, encoding: 'utf8' }
  );
}

interface TaskRoutingQuality {
  mission_id: string;
  tier: ScopeContext['tier'];
  tenant_slug?: string;
  minimum_samples: number;
  by_model_role: Record<
    string,
    ModelRolePerformance & { quality_score: number; enough_evidence: boolean }
  >;
}

export interface TaskModelRoutingSummaryResult {
  quality?: TaskRoutingQuality;
  samples: TaskRoutingSample[];
  rows: TaskRoutingSummaryRow[];
  output_path?: string;
}

function readJsonlEvents(filePath: string): unknown[] {
  const safePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: true });
  if (!safeExistsSync(safePath)) return [];
  if (!safeLstat(safePath).isFile()) {
    throw new Error(`[REPORT_OPS_RESOURCE] event stream must be a regular file: ${safePath}`);
  }
  return readJsonLines<unknown>(safePath, { onMalformed: 'skip' });
}

/** Op-shaped entry: collect samples from the observability JSONL streams. */
export function runTaskModelRoutingSummary(
  input: {
    mission_id?: string;
    task_events_path?: string;
    supervisor_events_path?: string;
    output_path?: string;
  } = {}
): TaskModelRoutingSummaryResult {
  const activeScope = activeModelPerformanceScope();
  const missionId = input.mission_id ?? activeScope.mission_id;
  if (
    missionId &&
    activeScope.mission_id &&
    activeScope.mission_id.toUpperCase() !== missionId.toUpperCase()
  ) {
    throw new Error('[MODEL_PERFORMANCE_SCOPE] requested mission differs from the active mission');
  }
  const owner = missionId
    ? resolveOwnerScope(
        { kind: 'mission', id: missionId },
        {
          ...(activeScope.tenant_slug ? { tenant: activeScope.tenant_slug } : {}),
          ...(activeScope.mission_id ? { tier: activeScope.tier } : {}),
        }
      )
    : undefined;
  if (
    owner &&
    ((owner.tenant === SHARED_TENANT ? undefined : owner.tenant) !== activeScope.tenant_slug ||
      KNOWLEDGE_TIER_RANK[owner.tier] > KNOWLEDGE_TIER_RANK[activeScope.tier] ||
      (activeScope.organization_id && owner.organization_id !== activeScope.organization_id) ||
      (activeScope.project_id && owner.project_id !== activeScope.project_id))
  )
    throw new Error('[MODEL_PERFORMANCE_SCOPE] mission is outside the active scope');
  const scope = owner
    ? {
        ...activeScope,
        mission_id: owner.owner.id,
        tier: owner.tier,
        organization_id: owner.organization_id,
        project_id: owner.project_id,
        tenant_slug: owner.tenant === SHARED_TENANT ? undefined : owner.tenant,
      }
    : activeScope;
  const streamDirectory = pathResolver.shared('observability/mission-control');
  const sharedTaskStream = path.join(streamDirectory, 'task-events.jsonl');
  // A mission view combines official history with real quality evidence. A
  // diagnostic file can declare arbitrary lineage and cannot establish it.
  if (owner && input.task_events_path) {
    const file = assertSafeRepositoryPath(input.task_events_path, { allowMissingLeaf: true });
    if (
      file !== sharedTaskStream &&
      file !== path.join(owner.dir, 'coordination/events/task-events.jsonl')
    ) {
      throw new Error(
        '[MODEL_PERFORMANCE_SCOPE] use the selected mission or shared task event stream'
      );
    }
  }
  if (owner && input.supervisor_events_path) {
    const file = assertSafeRepositoryPath(input.supervisor_events_path, { allowMissingLeaf: true });
    const name = path.basename(file);
    if (
      path.dirname(file) !== streamDirectory ||
      (name !== SUPERVISOR_EVENTS_LEGACY_FILE && !SUPERVISOR_EVENTS_FILE_PATTERN.test(name))
    ) {
      throw new Error(
        '[MODEL_PERFORMANCE_SCOPE] use a managed supervisor event stream for a mission report'
      );
    }
  }
  let quality: TaskRoutingQuality | undefined;
  if (owner && input.mission_id) {
    const partition = {
      tier: scope.tier,
      tenant_slug: scope.tenant_slug,
      mission_id: owner.owner.id,
    };
    const index = loadScopedModelPerformanceIndex(partition);
    quality = {
      ...partition,
      minimum_samples: MODEL_PERFORMANCE_MIN_SAMPLES,
      by_model_role: Object.fromEntries(
        Object.entries(index).map(([key, bucket]) => [
          key,
          {
            ...bucket,
            quality_score: modelRoleQualityScore(bucket),
            enough_evidence:
              bucket.samples + bucket.feedback_samples >= MODEL_PERFORMANCE_MIN_SAMPLES,
          },
        ])
      ),
    };
  }
  const taskEventsPath = input.task_events_path || sharedTaskStream;
  // AC-10: the supervisor stream rotates daily now (`agent-runtime-events.ts`),
  // so the default path reads every partition (legacy + dated) via the
  // shared helper. `input.supervisor_events_path` is a test/diagnostic
  // override pointing at one arbitrary file and is read directly, unchanged.
  const supervisorEvents: unknown[] = input.supervisor_events_path
    ? readJsonlEvents(input.supervisor_events_path)
    : readSupervisorEvents();

  const samples = buildTaskRoutingSamples(readJsonlEvents(taskEventsPath), supervisorEvents, scope);
  const rows = summarizeTaskRouting(samples);
  let outputPath: string | undefined;
  if (input.output_path) {
    outputPath = assertSafeRepositoryPath(pathResolver.resolve(input.output_path), {
      allowMissingLeaf: true,
    });
    if (owner && (owner.tier !== 'public' || owner.tenant !== SHARED_TENANT)) {
      if (!pathResolver.isPathInside(owner.dir, outputPath)) {
        throw new Error('[MODEL_PERFORMANCE_SCOPE] choose an output path in the selected mission');
      }
      assertSafeRepositoryPath(outputPath, { rootDir: owner.dir, allowMissingLeaf: true });
    } else if (!owner && (scope.tier !== 'public' || scope.tenant_slug)) {
      const partition = classifyStorageFloorPath(outputPath)?.partition;
      if (
        partition?.kind !== 'tier' ||
        partition.tier !== scope.tier ||
        partition.tenant !== scope.tenant_slug
      ) {
        throw new Error(
          '[MODEL_PERFORMANCE_SCOPE] choose an output path on a storage floor for the active tier and tenant'
        );
      }
    }
    writeTaskRoutingSummary({ samples, rows, quality, outputPath });
  }
  return {
    samples,
    rows,
    ...(quality ? { quality } : {}),
    ...(outputPath ? { output_path: outputPath } : {}),
  };
}
