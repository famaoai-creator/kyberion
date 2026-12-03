import * as path from 'node:path';
import { grantVoiceConsent } from '@agent/core/voice/voice-consent';
import { pathResolver } from '@agent/core/path-resolver';
import { resolveVars } from '@agent/core/pipeline/logic-utils';
import { safeExecResult, safeMkdir, safeRmSync } from '@agent/core/secure-io';
import { resolveActiveProfileRoot } from '@agent/core/profile-root';
import { nowIso, parseSafeJsonInput } from '@agent/core/foundation';
import type { PipelineAdfStep } from '@agent/core/pipeline/pipeline-contract';
import { validateProductivityTaskPlan } from '@agent/core/productivity-task-plan';
import { parseSafeJsonObjectInput, parseSafeJsonObjectValue } from '../lib/json-input.js';
import { applyOnboardingInput } from '../onboarding/onboarding_apply.js';
import { runCampaignSuite } from '../campaign_suite.js';
import { runAiAudit } from '../run_ai_audit.js';
import { main as runFirstWinLifecycle } from '../onboarding/first_win_lifecycle_smoke.js';
import { runDependencyVulnerabilityScanOnce } from '../scan/scan_dependency_vulns.js';
import { runHealthDegradationWatch } from '../health_degradation_watch.js';
import { runUsageWeeklyReportOnce } from '../report/report_usage_weekly.js';
import {
  runMeetingReadinessCheck,
  type MeetingReadinessStage,
} from '../meeting/meeting_readiness_check.js';
import { runKnowledgeHygieneProbe } from '@agent/core/knowledge/knowledge-hygiene-probe';
import { runOpsHealthProbe } from '@agent/core/ops-health-probe';
import { runScheduledBrowserRechecks } from '../browser/browser_recheck_scheduled.js';
import { collectUiUxGovernanceReport } from '../check/check_ui_ux_governance.js';
import { runTenantDriftWatch } from '../watch/watch_tenant_drift.js';
import { runDecisionDigest } from '../approval/approval_inbox.js';
import { createGhPrPort } from '../pr/pr_shadow.js';
import { observePullRequests, DEFAULT_IGNORED_CHECKS } from '@agent/core/governance/pr-shadow';
import { runApprovalStoreHygieneSweeps } from '../approval/approval_store_hygiene.js';
import { runAutoCheckpoint } from '../auto_checkpoint.js';
import { createBackup, listBackups, runRestoreDrill } from '../backup.js';
import { writeBackupDrillReceipt } from '@agent/core/ops-health-state';
import type { BackupDrillReceipt } from '@agent/core/ops-health';
import { logger } from '@agent/core/core';
import { generateSoftwareQualityArtifacts } from '../software/software_quality_report.js';
import { runSoakEnduranceHarness } from '../soak/soak_endurance.js';
import { runSoakRestartE2E } from '../soak/soak_restart_e2e.js';
import { runMarketingVideoDryRun } from '../marketing/marketing_video_dry_run.js';
import { runComplianceScan } from '../compliance_checker.js';
import { main as promoteProcedure } from '../promote/promote_procedure.js';
import { checkI18nHardcoding } from '../check/check_i18n_hardcoding.js';
import { runCatalogIntegrityCheck } from '../check/check_catalog_integrity.js';
import {
  computeTranslationCoverageReport,
  runAlertOnRegression,
} from '../report/report_i18n_translation_coverage.js';
import { runDocExamplesCheck } from '../check/check_doc_examples.js';
import { main as manageRegistry } from '../registry_manager.js';
import { main as missionController } from '../mission_controller.js';
import { withExecutionContextAsync } from '@agent/core/authority';
import { currentExecutionScope } from '@agent/core/foundation';
import { runCapturePhoto } from '../capture/capture_photo.js';
import { runGenerateAvatar } from '../generate/generate_avatar.js';
import { runRegisterAvatar } from '../register/register_avatar.js';
import { runOAuthSetupForService } from '../setup/setup_oauth.js';
import { runOrganizationDigest } from '@agent/core/organization/organization-digest';
import { persistOrganizationDigest } from '@agent/core/organization/organization-digest-artifacts';
import {
  authorizeOrganizationCadence,
  cadenceOrganizations,
  listOrganizationScopes,
  runOrganizationOperationTick,
  type OrganizationCadenceScope,
} from '@agent/core/organization/organization-cadence';
import type { OrganizationScopeRef } from '@agent/core/organization/organization-operation-tick';
import { measureOrganizationKeyResults } from '@agent/core/dot/dot-key-results';
import type {
  KrMeasurementRow,
  ObjectiveProgressScope,
} from '@agent/core/organization/organization-objective-progress';
import {
  runOrganizationStandup,
  type CadencePersistence,
} from '@agent/core/organization/organization-standup';
import { runOrganizationRetro } from '@agent/core/organization/organization-retro';
import type { OrganizationTier } from '@agent/core/organization/organization-operating-model';
import { runAccountabilityDigest } from '@agent/core/governance/accountability-digest';
import { normalizeLocale } from '@agent/core/foundation/locale-normalize';
import {
  parseOrganizationRecordRunParams,
  recordOrganizationOperationRunWithDefaults,
} from '@agent/core/organization/organization-operation-run-recording';
import { sha256Hex } from '@agent/core/foundation/hash';

function sourceValue(params: Record<string, unknown>, ctx: Record<string, unknown>): unknown {
  const source = typeof params.source === 'string' ? params.source : '';
  return source ? ctx[source] : resolveVars(params.input ?? ctx, ctx);
}

function exportValue(
  params: Record<string, unknown>,
  step: PipelineAdfStep,
  value: unknown,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const key =
    typeof params.export_as === 'string' && params.export_as
      ? params.export_as
      : typeof step.produces === 'string'
        ? step.produces
        : step.produces?.channel || 'last_transform';
  return { ...ctx, [key]: value };
}

function parseJsonPayload(raw: unknown, label: string): Record<string, unknown> {
  if (!raw) throw new Error(`${label} is missing from context`);
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const externalTag = ['untrusted', 'external'].join('-');
  const wrapped = text.match(
    new RegExp(`<${externalTag}[^>]*>\\s*([\\s\\S]*?)\\s*</${externalTag}>`, 'i')
  );
  const unwrapped = wrapped ? wrapped[1] : text;
  const fenced = unwrapped.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const parsed = parseSafeJsonInput((fenced ? fenced[1] : unwrapped).trim(), label);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must decode to an object`);
  }
  return parsed as Record<string, unknown>;
}

export function runInlineProposalBriefParse(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const parsed = parseJsonPayload(sourceValue(params, ctx), 'deck_brief_raw');
  return exportValue(
    params,
    step,
    {
      ...parsed,
      kind: 'proposal-brief',
      tenant_id: ctx.tenant_slug || parsed.tenant_slug,
    },
    ctx
  );
}

export function runInlineProductivityDryRunValidation(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const plan = parseJsonPayload(sourceValue(params, ctx), 'task_plan_raw');
  if (plan.kind !== 'productivity-task-plan') {
    throw new Error('invalid productivity task plan kind');
  }
  let validatedPlan;
  try {
    validatedPlan = validateProductivityTaskPlan(plan);
  } catch (error) {
    throw new Error(
      `invalid productivity task plan shape: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  return exportValue(
    params,
    step,
    {
      kind: 'productivity-review-package',
      mission_id: ctx.mission_id,
      status: validatedPlan.approval.required ? 'approval_required' : 'ready_for_local_draft',
      request: validatedPlan.request,
      domains: validatedPlan.domains,
      steps: validatedPlan.steps,
      approval: validatedPlan.approval,
      missing_inputs: validatedPlan.missing_inputs,
      evidence_plan: validatedPlan.evidence_plan,
      external_effects_executed: false,
    },
    ctx
  );
}

/** Compute the deterministic productivity score without a child shell. */
export function runInlineProductivityScore(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const metric = (key: string): number => {
    const raw = resolveVars(params[key] ?? ctx[key], ctx);
    const candidate =
      raw && typeof raw === 'object'
        ? ((raw as Record<string, unknown>).stdout ??
          (raw as Record<string, unknown>).output ??
          (raw as Record<string, unknown>).value ??
          (raw as Record<string, unknown>).result ??
          raw)
        : raw;
    const match = String(candidate ?? '')
      .trim()
      .match(/-?\d+/u);
    const value = match ? Number.parseInt(match[0], 10) : Number.NaN;
    if (!Number.isFinite(value)) {
      throw new Error(
        `productivity metric ${key} must be an integer (received ${JSON.stringify(raw)})`
      );
    }
    return value;
  };
  const tsFiles = metric('ts_file_count');
  const testFiles = metric('test_file_count');
  const fixmeCount = metric('fixme_count');
  const score = tsFiles > 0 ? Math.round((testFiles / tsFiles) * 100 - fixmeCount) : 0;
  return exportValue(params, step, score, ctx);
}

export function runInlineVoiceConsentGrant(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const missionId = String(resolveVars(params.mission_id ?? ctx.mission_id, ctx) || '').trim();
  const operator = String(
    resolveVars(params.operator ?? ctx.operator_handle ?? 'operator', ctx)
  ).trim();
  if (!missionId) throw new Error('voice consent grant requires mission_id');
  if (!operator) throw new Error('voice consent grant requires operator');
  const record = grantVoiceConsent({
    missionId,
    operator,
    scope: String(resolveVars(params.scope ?? '', ctx)).trim() || undefined,
    note: String(resolveVars(params.note ?? '', ctx)).trim() || undefined,
    force: Boolean(resolveVars(params.force ?? false, ctx)),
    expiresAt: String(resolveVars(params.expires_at ?? '', ctx)).trim() || undefined,
  });
  return exportValue(params, step, { status: 'succeeded', ...record }, ctx);
}

/** Run an explicitly enumerated Vitest suite without a pipeline shell wrapper. */
export function runInlineVitest(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const rawFiles = resolveVars(params.files ?? [], ctx);
  if (
    !Array.isArray(rawFiles) ||
    rawFiles.length === 0 ||
    rawFiles.some((file) => typeof file !== 'string' || !file.trim())
  ) {
    throw new Error('core:run_vitest requires a non-empty params.files string array');
  }
  const files = rawFiles.map((file) => String(file).trim());
  const workingDir = pathResolver.rootResolve(String(resolveVars(params.working_dir ?? '.', ctx)));
  const timeoutMs = Math.max(
    1_000,
    Number(resolveVars(params.timeout_ms ?? 120_000, ctx)) || 120_000
  );
  const testTimeoutMs = Number(resolveVars(params.test_timeout_ms ?? 0, ctx));
  const args = ['exec', 'vitest', 'run', ...files];
  if (Number.isFinite(testTimeoutMs) && testTimeoutMs > 0)
    args.push(`--testTimeout=${Math.floor(testTimeoutMs)}`);
  const result = safeExecResult('pnpm', args, {
    cwd: workingDir,
    timeoutMs,
    maxOutputMB: 20,
  });
  const envelope = {
    status: result.status === 0 ? 'succeeded' : 'failed',
    command: 'pnpm',
    args,
    working_dir: workingDir,
    exit_code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
  if (result.status !== 0) {
    throw new Error(
      `core:run_vitest failed (exit=${String(result.status)}): ${result.stderr || result.stdout}`
    );
  }
  return exportValue(params, step, envelope, ctx);
}

export async function runInlineOnboardingApply(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const raw = resolveVars(params.input ?? ctx.onboarding_input ?? ctx, ctx);
  const input = parseInlineOnboardingInput(raw);
  const result = await applyOnboardingInput(input as any);
  return exportValue(params, step, result, ctx);
}

export function parseInlineOnboardingInput(raw: unknown): Record<string, unknown> {
  return typeof raw === 'string'
    ? parseSafeJsonObjectInput(raw, 'onboarding input') || {}
    : parseSafeJsonObjectValue(raw, 'onboarding input');
}

export function runInlineCampaignSuite(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const briefPath = String(resolveVars(params.brief_path ?? ctx.brief_path ?? '', ctx)).trim();
  if (!briefPath) throw new Error('core:run_campaign_suite requires brief_path');
  const outputRoot =
    String(resolveVars(params.output_root ?? ctx.output_root ?? '', ctx)).trim() || undefined;
  const dryRunValue = resolveVars(params.dry_run ?? ctx.dry_run ?? false, ctx);
  const manifest = runCampaignSuite({
    briefPath,
    ...(outputRoot ? { outputRoot } : {}),
    dryRun: dryRunValue === true || String(dryRunValue).toLowerCase() === 'true',
  });
  return exportValue(params, step, manifest, ctx);
}

export async function runInlineAiAudit(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const result = await runAiAudit({
    ...(params.invariants_dir
      ? { invariantsDir: String(resolveVars(params.invariants_dir, ctx)) }
      : {}),
    ...(params.output_dir ? { outputDir: String(resolveVars(params.output_dir, ctx)) } : {}),
    ...(params.concurrency ? { concurrency: Number(resolveVars(params.concurrency, ctx)) } : {}),
    ...(params.include_self_test_fixtures
      ? { includeSelfTestFixtures: Boolean(resolveVars(params.include_self_test_fixtures, ctx)) }
      : {}),
  });
  if (result.exitCode !== 0) {
    throw new Error(aiAuditFailureMessage(result));
  }
  return exportValue(params, step, result.report, ctx);
}

/**
 * The run_ai_audit failure line: status, failing cases with their reasons and
 * the report path, so an operator (or the org agent) can act without opening
 * the report. Capped so a mass failure stays one readable line.
 */
export function aiAuditFailureMessage(result: {
  exitCode: number;
  reportPath?: string;
  report: {
    status?: string;
    skip_reason?: string;
    summary?: { total_cases?: number; failed_cases?: number };
    results?: Array<{ file?: string; cases?: Array<{ pass?: boolean; reason?: string }> }>;
  };
}): string {
  const { report } = result;
  const failing = (report.results ?? []).flatMap((entry) =>
    (entry.cases ?? [])
      .filter((c) => c.pass === false)
      .map((c) => `${entry.file ?? '?'}: ${(c.reason ?? '').replace(/\s+/g, ' ').slice(0, 160)}`)
  );
  const shown = failing.slice(0, 3);
  const more = failing.length > shown.length ? ` (+${failing.length - shown.length} more)` : '';
  const counts = report.summary
    ? ` ${report.summary.failed_cases ?? '?'}/${report.summary.total_cases ?? '?'} case(s) failed`
    : '';
  const skip = report.skip_reason ? ` skipped: ${report.skip_reason}` : '';
  return (
    `core:run_ai_audit ${report.status ?? 'failed'} (exit=${result.exitCode})${counts}${skip}` +
    (shown.length ? ` — ${shown.join(' | ')}${more}` : '') +
    (result.reportPath ? ` | report: ${result.reportPath}` : '')
  );
}

export function runInlineFirstWinLifecycle(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const report = runFirstWinLifecycle(['--dry-run']);
  if (report.status !== 'passed') throw new Error('core:run_first_win_lifecycle failed');
  return exportValue(params, step, report, ctx);
}

export async function runInlineDependencyVulnerabilityScan(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const report = await runDependencyVulnerabilityScanOnce();
  if (report.scan_status === 'zero_packages') {
    throw new Error(report.diagnostic ?? '[vuln-scan] dependency audit examined no packages');
  }
  return exportValue(params, step, report, ctx);
}

/**
 * Weekly usage report over the audit chain (scripts/report/report_usage_weekly.ts).
 * `week` (Monday, JST) is optional — default is the previous full week.
 */
export function runInlineUsageWeeklyReport(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const week = String(resolveVars(params.week ?? '', ctx) ?? '').trim() || undefined;
  const result = runUsageWeeklyReportOnce({ week });
  return exportValue(
    params,
    step,
    {
      week: result.report.window.week,
      markdown_path: result.markdown_path,
      json_path: result.json_path,
      total_events: result.report.current.total_events,
      prompts: result.report.current.prompts,
      sessions: result.report.current.sessions.count,
      long_sessions: result.report.current.sessions.long_sessions,
      trigger_failed: result.report.current.trigger.failed,
      host_suspended: result.report.current.trigger.host_suspended,
      improvement_candidates: result.report.improvement_candidates.length,
    },
    ctx
  );
}

export function runInlineHealthDegradationWatch(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const result = runHealthDegradationWatch();
  return exportValue(params, step, { ...result.report, alert_id: result.alert?.id ?? null }, ctx);
}

export async function runInlineMeetingReadinessCheck(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const value = (key: string): unknown => resolveVars(params[key], ctx);
  const text = (key: string): string | undefined => {
    const resolved = value(key);
    return typeof resolved === 'string' && resolved.trim() ? resolved.trim() : undefined;
  };
  const minutes = (key: string): number | undefined => {
    const resolved = value(key);
    if (resolved === undefined || resolved === '') return undefined;
    const parsed = Number(resolved);
    if (!Number.isFinite(parsed)) throw new Error(`[meeting-readiness] ${key} must be a number`);
    return parsed;
  };
  const stage = text('stage');
  if (stage && stage !== 'next_day' && stage !== 'soon') {
    throw new Error('[meeting-readiness] stage must be next_day or soon');
  }
  const calendars = value('calendar_names');
  const fromMin = minutes('from_min');
  const toMin = minutes('to_min');
  const profile = text('profile');
  const tenant = text('tenant_slug');
  const report = await runMeetingReadinessCheck({
    ...(stage ? { stage: stage as MeetingReadinessStage } : {}),
    ...(fromMin !== undefined ? { from_min: fromMin } : {}),
    ...(toMin !== undefined ? { to_min: toMin } : {}),
    ...(profile ? { profile } : {}),
    ...(tenant ? { tenant_slug: tenant } : {}),
    ...(Array.isArray(calendars) && calendars.length
      ? { calendar_names: calendars.map(String) }
      : {}),
  });
  return exportValue(params, step, report, ctx);
}

/** BR-P5-09: scheduled wake path for `browser delegate recheck --automatic`. */
export async function runInlineBrowserOperatorRecheck(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const targets = resolveVars(params.targets, ctx);
  const tenant = resolveVars(params.tenant_slug, ctx);
  const report = await runScheduledBrowserRechecks({
    targets: targets ?? [],
    ...(typeof tenant === 'string' && tenant.trim() ? { tenant_slug: tenant.trim() } : {}),
  });
  return exportValue(params, step, report as unknown as Record<string, unknown>, ctx);
}

export function runInlineKnowledgeHygieneProbe(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const result = runKnowledgeHygieneProbe({
    fileWorkItems: params.file_work_items === true || params.file_work_items === 'true',
  });
  return exportValue(
    params,
    step,
    {
      findings: result.findings.length,
      work_items_filed: result.work_items_filed.length,
      items: result.findings.map((f) => `${f.severity}: ${f.summary}`),
    },
    ctx
  );
}

export function runInlineOpsHealthProbe(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const result = runOpsHealthProbe({
    fileWorkItems: params.file_work_items === true || params.file_work_items === 'true',
  });
  return exportValue(
    params,
    step,
    {
      findings: result.findings.length,
      findings_path: result.findings_path,
      work_items_filed: result.work_items_filed.length,
      items: result.findings.map((f) => `${f.severity}: ${f.summary}`),
    },
    ctx
  );
}

export function runInlineUiUxGovernanceAudit(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const report = collectUiUxGovernanceReport();
  if (report.status === 'fail')
    throw new Error(`core:run_ui_ux_governance failed (${report.violations.length} violations)`);
  return exportValue(params, step, report, ctx);
}

export function runInlineTenantDriftWatch(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const result = runTenantDriftWatch({ alert: true });
  if (result.status !== 0)
    throw new Error(
      `core:run_tenant_drift_watch failed (${result.report.findings.length} findings)`
    );
  return exportValue(params, step, { ...result.report, alert_id: result.alert?.id ?? null }, ctx);
}

export async function runInlineAutoCheckpoint(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const status = await runAutoCheckpoint();
  if (status !== 0) throw new Error(`core:run_auto_checkpoint failed (exit=${status})`);
  return exportValue(params, step, { status: 'succeeded' }, ctx);
}

export function runInlineBackupCreate(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const result = createBackup({
    command: 'create',
    scope: 'all',
    encrypt: true,
    prune: true,
    retainDaily: 7,
    retainWeekly: 4,
    passphraseEnv: 'KYBERION_BACKUP_PASSPHRASE',
  });
  return exportValue(
    params,
    step,
    { ok: true, archive: result.archive, entries: result.plan.entries },
    ctx
  );
}

/** Best effort: a receipt write failure must never mask the drill outcome. */
function recordBackupDrillReceipt(receipt: BackupDrillReceipt): void {
  try {
    writeBackupDrillReceipt(receipt);
  } catch (error) {
    logger.warn(
      `[backup-drill] receipt not written — ${error instanceof Error ? error.message : String(error)} | next: check write access to the shared runtime state floor | evidence: ok=${receipt.ok}`
    );
  }
}

export function runInlineBackupRestoreDrill(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const backupDir =
    String(resolveVars(params.backup_dir ?? ctx.backup_dir ?? '', ctx)) || undefined;
  // The receipt (active/shared/runtime/state/backup-drill-last.json) is the
  // ops-health evidence that backups are restorable — a schedule lastStatus
  // alone cannot tell "never drilled" from "drill skipped for lack of archive".
  if (listBackups(backupDir).length === 0) {
    recordBackupDrillReceipt({
      completed_at: nowIso(),
      archive: null,
      ok: false,
      reason: 'no_archive',
    });
    return exportValue(params, step, { ok: false, skipped: true, reason: 'no_archive' }, ctx);
  }
  let result: ReturnType<typeof runRestoreDrill>;
  try {
    result = runRestoreDrill({
      command: 'drill',
      scope: 'all',
      backupDir,
      target:
        String(resolveVars(params.restore_target ?? ctx.restore_target ?? '', ctx)) || undefined,
      prepareCheckout: true,
      force: true,
      passphraseEnv: 'KYBERION_BACKUP_PASSPHRASE',
      retainDaily: 7,
      retainWeekly: 4,
    });
  } catch (error) {
    recordBackupDrillReceipt({
      completed_at: nowIso(),
      archive: null,
      ok: false,
      reason: 'failed',
      error: (error instanceof Error ? error.message : String(error)).slice(0, 2048),
    });
    throw error;
  }
  recordBackupDrillReceipt({ completed_at: nowIso(), archive: result.archive, ok: true });
  return exportValue(params, step, { ok: true, ...result }, ctx);
}

export function runInlineSoftwareQualityReport(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const value = (key: string): string =>
    String(resolveVars(params[key] ?? ctx[key] ?? '', ctx)).trim();
  const result = generateSoftwareQualityArtifacts({
    contractPath: value('contract_path'),
    inventoryPath: value('inventory_path'),
    executionPath: value('execution_path'),
    outputPath: value('report_path'),
    defectsPath: value('defects_path') || undefined,
    publishSummaryPath: value('operator_summary_path') || undefined,
    requiredRiskRefs: value('required_risk_refs')
      ? value('required_risk_refs')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined,
  });
  return exportValue(params, step, result, ctx);
}

export async function runInlineSoakEndurance(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const mode =
    String(resolveVars(params.mode ?? 'compressed', ctx)) === 'live' ? 'live' : 'compressed';
  const report = await runSoakEnduranceHarness({
    cycles: Number(resolveVars(params.cycles ?? 8, ctx)),
    mode,
    failOnRegression: true,
    quiet: true,
  });
  const validation =
    report.resource_regressions.length === 0 && report.latency_regressions.length === 0;
  if (!validation) throw new Error('core:run_soak_endurance detected regression');
  return exportValue(params, step, report, ctx);
}

export async function runInlineSoakRestartE2E(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const report = await runSoakRestartE2E(String(resolveVars(params.root ?? '', ctx)) || undefined);
  if (!report.restored) throw new Error('core:run_soak_restart_e2e did not restore state');
  return exportValue(params, step, report, ctx);
}

export function runInlineMarketingVideoDryRun(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const value = (key: string): string =>
    String(resolveVars(params[key] ?? ctx[key] ?? '', ctx)).trim();
  const result = runMarketingVideoDryRun({
    campaignBriefPath: value('campaign_brief'),
    brandProfilePath: value('brand_profile'),
    outputRoot: value('output_root'),
    channel: value('channel'),
    riskLevel: Number(value('risk_level') || 0),
  });
  return exportValue(params, step, result, ctx);
}

export async function runInlineComplianceScan(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const dir = String(resolveVars(params.target_dir ?? ctx.target_dir ?? '', ctx));
  const tier = String(resolveVars(params.target_tier ?? ctx.target_tier ?? 'public', ctx));
  const result = await runComplianceScan(['--dir', dir, '--tier', tier]);
  return exportValue(params, step, result, ctx);
}

export function runInlinePromoteProcedure(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const value = (key: string): string =>
    String(resolveVars(params[key] ?? ctx[key] ?? '', ctx)).trim();
  promoteProcedure([
    '--recording',
    value('recording_ref'),
    '--procedure-id',
    value('procedure_id'),
    '--intent-phrases',
    value('intent_phrases'),
    '--status',
    value('status') || 'active',
  ]);
  return exportValue(params, step, { status: 'succeeded' }, ctx);
}

export function runInlineI18nHardcoding(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const report = checkI18nHardcoding({ updateBaseline: false });
  return exportValue(params, step, report, ctx);
}

export function runInlineCatalogIntegrity(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  try {
    return exportValue(params, step, runCatalogIntegrityCheck(), ctx);
  } catch (error) {
    return exportValue(
      params,
      step,
      { status: 'failed', error: error instanceof Error ? error.message : String(error) },
      ctx
    );
  }
}

export function runInlineTranslationCoverage(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const report = computeTranslationCoverageReport();
  const regressions = runAlertOnRegression(report);
  return exportValue(params, step, { ...report, regressions }, ctx);
}

export function runInlineDocExamplesCheck(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  return exportValue(params, step, runDocExamplesCheck(), ctx);
}

export async function runInlineRegistryManager(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const adapter = String(resolveVars(params.adapter ?? '', ctx)).trim();
  const tier = String(resolveVars(params.tier ?? 'public', ctx)).trim();
  const type = String(resolveVars(params.type ?? '', ctx)).trim();
  if (!adapter || !type) throw new Error('core:run_registry_manager requires adapter and type');
  await manageRegistry(['--adapter', adapter, '--tier', tier, '--type', type]);
  return exportValue(params, step, { status: 'succeeded', adapter, tier, type }, ctx);
}

function runPipelineMissionController(args: string[]): Promise<void> {
  const execution = currentExecutionScope();
  return withExecutionContextAsync(
    'mission_controller',
    () => missionController(args),
    undefined,
    execution?.tenantCleared ? '' : execution?.tenantSlug,
    execution?.organizationId
  );
}

export async function runInlineMissionCreate(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const value = (key: string): string =>
    valueOr(String(resolveVars(params[key] ?? ctx[key] ?? '', ctx)).trim(), '');
  const missionId = value('mission_id').toUpperCase();
  if (!missionId) throw new Error('core:run_mission_create requires mission_id');
  pathResolver.assertMissionIdArgument(missionId);
  const args = ['create', missionId];
  const tenant = value('tenant_slug');
  const legacyTenant = value('tenant_id');
  for (const [flag, selected] of [
    ['--tier', value('tier')],
    ['--tenant-slug', tenant],
    ['--tenant-id', legacyTenant === 'default' ? '' : legacyTenant],
    ['--organization-id', value('organization_id')],
    ['--project-id', value('project_id')],
    ['--mission-type', value('mission_type')],
    ['--vision-ref', value('vision_ref')],
    ['--org-role', value('org_role') || value('persona')],
  ]) {
    if (selected.startsWith('--')) throw new Error(`${flag} requires a value, not a CLI option`);
    if (selected) args.push(flag, selected);
  }
  if (params.prerequisites !== undefined) {
    const prerequisites = resolveVars(params.prerequisites, ctx);
    if (!Array.isArray(prerequisites) || !prerequisites.every((item) => typeof item === 'string')) {
      throw new Error('core:run_mission_create prerequisites must be an array of mission IDs');
    }
    args.push('--relationships', JSON.stringify({ prerequisites }));
  }
  await runPipelineMissionController(args);
  return exportValue(params, step, { status: 'succeeded', mission_id: missionId }, ctx);
}

/** Use issue identity, which remains stable across title and body edits. */
function githubIssueMissionInput(
  issue: unknown,
  repository: string
): { missionId: string; title: string } {
  const row = issue as { number?: unknown; title?: unknown; url?: unknown } | null;
  const number = row?.number;
  const title = typeof row?.title === 'string' ? row.title.trim() : '';
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || !title) {
    throw new Error('GitHub issue mission input requires a positive issue number and title');
  }
  const address =
    typeof row?.url === 'string' && row.url.trim()
      ? row.url.trim()
      : /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
        ? `https://github.com/${repository}/issues/${number}`
        : undefined;
  const url = address ? URL.parse(address) : null;
  const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(url?.pathname ?? '');
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !match ||
    Number(match[3]) !== number
  ) {
    throw new Error('GitHub issue mission input requires the issue URL or its repository');
  }
  const key = `${url.host.toLowerCase()}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`;
  const repositoryHash = sha256Hex(key).slice(0, 16).toUpperCase();
  return {
    missionId: `MSN-GH-${repositoryHash}-${number}`,
    title: `GitHub issue #${number}: ${title}`,
  };
}

export async function runInlineMissionStartFromIssues(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const raw = resolveVars(params.issues ?? ctx.raw_issues ?? ctx.parsed_issues ?? [], ctx);
  const candidate =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? ((raw as Record<string, unknown>).stdout ?? (raw as Record<string, unknown>).output ?? raw)
      : raw;
  const issues = parseSafeJsonInput(
    typeof candidate === 'string' ? candidate : JSON.stringify(candidate) || '',
    'mission start issues'
  );
  if (!Array.isArray(issues))
    throw new Error('core:run_mission_start_from_issues requires an array');
  const repository = String(resolveVars(params.repository ?? '', ctx)).trim();
  const missions = issues.map((issue) => githubIssueMissionInput(issue, repository));
  const started: string[] = [];
  for (const { missionId, title } of missions) {
    if (started.includes(missionId)) continue;
    await runPipelineMissionController(['start', missionId, '--tier', 'personal', '--goal', title]);
    started.push(missionId);
  }
  return exportValue(params, step, { status: 'succeeded', started }, ctx);
}

/**
 * PA-10 m3: where the create-my-avatar pipeline captures the photo by default
 * — a profile-root tmp (personal tier), never the shared tmp. The register
 * step moves it to `<profileRoot>/avatar.png` and deletes it either way.
 */
export function defaultAvatarCapturePath(profileRoot: string = resolveActiveProfileRoot()): string {
  return path.join(profileRoot, 'tmp', 'avatar-capture.jpg');
}

/** `value` unless empty or an unresolved `{{placeholder}}`, else `fallback`. */
function valueOr(value: string, fallback: string): string {
  return value && !value.startsWith('{{') ? value : fallback;
}

/**
 * Run a nested `defineScript` entry point without leaking its exit status:
 * the harness sets `process.exitCode` (and swallows the error) on failure, so
 * the previous status is restored and a failure is rethrown to the pipeline.
 */
async function runNestedScript<T>(
  name: string,
  run: () => Promise<T | undefined>,
  failed: (result: T | undefined) => boolean = () => false
): Promise<T | undefined> {
  const previousExitCode = process.exitCode;
  let result: T | undefined;
  let exitCode: typeof process.exitCode;
  try {
    result = await run();
  } finally {
    exitCode = process.exitCode;
    process.exitCode = previousExitCode;
  }
  if ((exitCode !== undefined && exitCode !== 0) || failed(result)) {
    const error = new Error(`${name} failed (exit ${exitCode ?? 1})`) as Error & {
      result?: T;
    };
    error.result = result;
    throw error;
  }
  return result;
}

export async function runInlineCaptureAvatarPhoto(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const output = valueOr(
    String(resolveVars(params.output_path ?? ctx.capture_output_path ?? '', ctx)).trim(),
    defaultAvatarCapturePath()
  );
  safeMkdir(path.dirname(pathResolver.resolve(output)), { recursive: true });
  try {
    await runNestedScript('core:capture_avatar_photo', () => runCapturePhoto([output]));
  } catch (error) {
    // No partial capture is left behind.
    safeRmSync(pathResolver.resolve(output), { force: true });
    throw error;
  }
  return exportValue(params, step, { status: 'succeeded', output_path: output }, ctx);
}

export async function runInlineGenerateAvatar(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const value = (key: string): string =>
    String(resolveVars(params[key] ?? ctx[key] ?? '', ctx)).trim();
  // An unresolved `{{placeholder}}` counts as absent (never passed as a value).
  const optional = (flag: string, key: string): string[] =>
    value(key) && !value(key).startsWith('{{') ? [flag, value(key)] : [];
  // PA-10: the set lands in output_dir (empty = the generator default,
  // `<profileRoot>/avatar/draft`); input_photo empty = the registered photo
  // `<profileRoot>/avatar.png`. Consent is per run (empty = none, so cloud /
  // host-bridge providers refuse the photo) and never baked into a pipeline.
  let result: Awaited<ReturnType<typeof runGenerateAvatar>>;
  try {
    result = await runNestedScript(
      'core:generate_avatar',
      () =>
        runGenerateAvatar([
          ...optional('--input-photo', 'input_photo'),
          ...optional('--output-path', 'output_path'),
          ...optional('--output-dir', 'output_dir'),
          ...optional('--style', 'style'),
          ...(value('style') ? [] : optional('--prompt', 'prompt')),
          '--bridge-preference',
          value('bridge_preference') || 'auto',
          ...optional('--consent-provider', 'consent_provider'),
          ...optional('--consent-granted-by', 'consent_granted_by'),
          ...(value('cleanup_input') === 'true' ? ['--cleanup-input'] : []),
        ]),
      (outcome) => !outcome || outcome.status !== 'succeeded'
    );
  } catch (error) {
    const outcome = (error as { result?: Awaited<ReturnType<typeof runGenerateAvatar>> }).result;
    throw new Error(
      `core:generate_avatar did not complete (${outcome?.status ?? 'failed'}): ${outcome?.message ?? 'see avatar:generate output'}`
    );
  }
  return exportValue(
    params,
    step,
    {
      status: 'succeeded',
      output_path: value('output_path'),
      output_dir: result!.output_dir,
      profile_path: result!.profile_path,
      provider_id: result!.provider_id,
    },
    ctx
  );
}

export async function runInlineRegisterAvatar(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const value = (key: string): string =>
    String(resolveVars(params[key] ?? ctx[key] ?? '', ctx)).trim();
  // Empty = the active profile root: the captured photo becomes the registered
  // reference photo `<profileRoot>/avatar.png` (identity `avatar_path`). The
  // generated expression set is kept apart under `avatar/` and adopted only
  // through the explicit "Use this avatar" step.
  const profileRoot = resolveActiveProfileRoot();
  const source = valueOr(value('src_avatar'), defaultAvatarCapturePath(profileRoot));
  const dest = valueOr(value('dest_avatar'), path.join(profileRoot, 'avatar.png'));
  try {
    await runNestedScript('core:register_avatar', () =>
      runRegisterAvatar([
        '--src-avatar',
        source,
        '--dest-avatar',
        dest,
        '--dest-avatar-dir',
        path.dirname(pathResolver.resolve(dest)),
        '--identity-path',
        valueOr(value('identity_path'), path.join(profileRoot, 'my-identity.json')),
        '--avatar-path',
        valueOr(value('avatar_path'), 'avatar.png'),
        '--profile-name',
        value('profile_name'),
        '--language',
        value('language'),
        '--interaction-style',
        value('interaction_style'),
      ])
    );
  } finally {
    // m3: the capture is deleted on every terminal status once registered.
    if (value('cleanup_source') === 'true') {
      safeRmSync(pathResolver.resolve(source), { force: true });
    }
  }
  return exportValue(
    params,
    step,
    { status: 'succeeded', avatar_path: pathResolver.toRepoRelative(pathResolver.resolve(dest)) },
    ctx
  );
}

export async function runInlineOAuthSetup(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const service = String(resolveVars(params.service_name ?? ctx.service_name ?? '', ctx)).trim();
  if (!service) throw new Error('core:run_oauth_setup requires service_name');
  await runOAuthSetupForService(service);
  return exportValue(params, step, { status: 'succeeded', service_id: service }, ctx);
}

/** core:organization_digest — sovereign-only cross-tenant organization digest. */
export function runInlineOrganizationDigest(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const timezone = String(resolveVars(params.timezone ?? '', ctx)).trim() || undefined;
  const rawLocale = String(resolveVars(params.locale ?? '', ctx)).trim();
  const locale = rawLocale ? normalizeLocale(rawLocale) : null;
  if (rawLocale && !locale) {
    throw new Error(`core:organization_digest: unsupported locale ${rawLocale}`);
  }
  const result = runOrganizationDigest({
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
  });
  // `persist: true` also files each organization's entry as a published
  // report in that organization's own scope (surfaces list it per tenant).
  const persisted =
    resolveVars(params.persist ?? false, ctx) === true
      ? { persisted: persistOrganizationDigest(result.digest) }
      : {};
  return exportValue(params, step, { ...result.digest, text: result.text, ...persisted }, ctx);
}

function cadenceLocale(
  op: string,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): ReturnType<typeof normalizeLocale> {
  const rawLocale = String(resolveVars(params.locale ?? '', ctx)).trim();
  const locale = rawLocale ? normalizeLocale(rawLocale) : null;
  if (rawLocale && !locale) throw new Error(`core:${op}: unsupported locale ${rawLocale}`);
  return locale;
}

/**
 * Pipeline-context view of a cross-tenant cadence run: counts and artifact
 * paths only. The rendered all-tenant text stays in the per-organization
 * artifacts and the operator inbox, never in the shared context or trace.
 */
function cadenceExport(
  entries: Array<{ persistence?: CadencePersistence }>
): Record<string, unknown> {
  const persisted = entries.flatMap((entry) => (entry.persistence ? [entry.persistence] : []));
  return {
    reported_count: entries.length,
    notified_count: persisted.filter((entry) => entry.notified).length,
    error_count: persisted.filter((entry) => entry.error).length,
    artifacts: persisted.flatMap((entry) =>
      entry.path
        ? [{ path: entry.path, ...(entry.artifact_id ? { artifact_id: entry.artifact_id } : {}) }]
        : []
    ),
  };
}

function cadenceNumber(value: unknown, ctx: Record<string, unknown>): number | undefined {
  const parsed = Number(resolveVars(value ?? '', ctx));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * When a pipeline carries organization identity (operation execute / scoped
 * cadence), pass it through so standup/retro list only that tenant path.
 * Cross-tenant discovery readdir's `active/organizations/<tier>/`, which the
 * tenant-scope guard rejects — scoped mode is the operable path under a bound
 * tenant.
 */
function cadenceScopeFromContext(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): OrganizationCadenceScope | undefined {
  const organizationId = String(
    resolveVars(params.organization_id ?? ctx.organization_id ?? '', ctx)
  ).trim();
  const tierRaw = String(resolveVars(params.tier ?? ctx.tier ?? '', ctx)).trim();
  const tenantSlug = String(resolveVars(params.tenant_slug ?? ctx.tenant_slug ?? '', ctx)).trim();
  if (!organizationId) return undefined;
  if (tierRaw !== 'public' && tierRaw !== 'confidential' && tierRaw !== 'personal') {
    return undefined;
  }
  const tier = tierRaw as OrganizationTier;
  if (tier !== 'public' && !tenantSlug) return undefined;
  return {
    organizationId,
    tier,
    ...(tenantSlug ? { tenantSlug } : {}),
  };
}

/**
 * core:organization_operation_tick — sovereign-only sweep that runs every due
 * scheduled organization operation (and recovers interrupted runs) across
 * tenants. `apply: false` reports what is due without running it.
 */
export async function runInlineOrganizationOperationTick(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const apply = resolveVars(params.apply ?? false, ctx) === true;
  const { executeScheduledOrganizationOperation } =
    await import('../organization/organization_operation_execute.js');
  const report = await runOrganizationOperationTick(
    { apply },
    { executeOperation: executeScheduledOrganizationOperation }
  );
  const result = exportValue(params, step, { ...report }, ctx);
  if (report.failures.length > 0) {
    throw new Error(
      `core:organization_operation_tick: ${report.failures.length} operation run(s) failed: ${report.failures.join('; ')}`
    );
  }
  return result;
}

/**
 * core:organization_kr_measure — measures every due organization objective key
 * result into the org-KR ledger. Scoped to one organization when the context
 * carries organization identity (an operation-bound run); otherwise a
 * sovereign-only cross-tenant sweep of every organization under the
 * confidential and public tiers. A measurement failure in one organization is
 * reported alongside the rest, then fails the step — same policy as the
 * operation tick.
 */
export async function runInlineOrganizationKrMeasure(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  deps: {
    measure?: (scope: ObjectiveProgressScope) => Promise<KrMeasurementRow[]>;
    list?: (tier: OrganizationTier) => OrganizationScopeRef[];
  } = {}
): Promise<Record<string, unknown>> {
  const scope = cadenceScopeFromContext(params, ctx);
  authorizeOrganizationCadence('key-result measure', scope);
  const force = resolveVars(params.force ?? false, ctx) === true;
  const measure =
    deps.measure ?? ((s: ObjectiveProgressScope) => measureOrganizationKeyResults(s, { force }));
  const list = deps.list ?? ((tier: OrganizationTier) => listOrganizationScopes({ tier }));
  const organizations: OrganizationScopeRef[] = scope
    ? cadenceOrganizations(scope.tier, scope, undefined, () => list(scope.tier))
    : (['confidential', 'public'] as const).flatMap((tier) => list(tier));
  const measured: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  for (const org of organizations) {
    const label = `${org.tier}/${org.tenantSlug ?? 'shared'}/${org.organizationId}`;
    try {
      const rows = await measure({
        organizationId: org.organizationId,
        tier: org.tier,
        ...(org.tenantSlug ? { tenantSlug: org.tenantSlug } : {}),
      });
      measured.push({ organization_id: label, measurements: rows.length });
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const result = exportValue(
    params,
    step,
    { organizations: organizations.length, measured, failures },
    ctx
  );
  if (failures.length) {
    throw new Error(
      `core:organization_kr_measure: ${failures.length} organization(s) failed: ${failures.join('; ')}`
    );
  }
  return result;
}

/** core:organization_standup — scoped when ctx has org identity; else sovereign cross-tenant. */
export function runInlineOrganizationStandup(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const timezone = String(resolveVars(params.timezone ?? '', ctx)).trim() || undefined;
  const locale = cadenceLocale('organization_standup', params, ctx);
  const scope = cadenceScopeFromContext(params, ctx);
  const result = runOrganizationStandup({
    ...(scope ? { scope } : {}),
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
    sinceHours: cadenceNumber(params.since_hours, ctx),
    persist: resolveVars(params.persist ?? true, ctx) !== false,
  });
  return exportValue(
    params,
    step,
    {
      ...cadenceExport(result.standups),
      organization_count: result.organization_count,
    },
    ctx
  );
}

/** core:organization_retro — scoped when ctx has org identity; else sovereign cross-tenant. */
export function runInlineOrganizationRetro(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const timezone = String(resolveVars(params.timezone ?? '', ctx)).trim() || undefined;
  const locale = cadenceLocale('organization_retro', params, ctx);
  const scope = cadenceScopeFromContext(params, ctx);
  const result = runOrganizationRetro({
    ...(scope ? { scope } : {}),
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
    sinceDays: cadenceNumber(params.since_days, ctx),
    persist: resolveVars(params.persist ?? true, ctx) !== false,
  });
  return exportValue(
    params,
    step,
    {
      ...cadenceExport(result.retros),
      organization_count: result.organization_count,
    },
    ctx
  );
}

/**
 * core:accountability_report — the accountable human's report for every charter
 * in force (what ran, what was held, budget use, standing tripwires, expiry).
 * `send: true` delivers it through operator notifications; with no charter in
 * force it does nothing and reports an empty list.
 */
export function runInlineAccountabilityReport(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const rawLocale = String(resolveVars(params.locale ?? '', ctx)).trim();
  const locale = rawLocale ? normalizeLocale(rawLocale) : null;
  if (rawLocale && !locale) {
    throw new Error(`core:accountability_report: unsupported locale ${rawLocale}`);
  }
  const hoursRaw = Number(resolveVars(params.hours ?? 24, ctx));
  const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 24;
  const send = resolveVars(params.send ?? false, ctx) === true;
  const entries = runAccountabilityDigest({
    now: new Date(),
    hours,
    locale: locale?.startsWith('en') ? 'en' : 'ja',
    send,
  });
  return exportValue(
    params,
    step,
    {
      charters: entries.length,
      sent: entries.filter((entry) => entry.sent).length,
      text: entries.map((entry) => entry.text).join('\n\n'),
    },
    ctx
  );
}

/**
 * core:customer_decision_reminders (CD-11) — the daily reminder sweep of the
 * tenant the run is bound to (a tenant pipeline installed with
 * `customer-decision reminders --install`): runs `customer-decision remind
 * --tenant <t>` as a facade child without SYSTEM_ROLE (reminder-op.ts).
 * `params.tenant`, when given, must be the bound tenant; `dry_run: true`
 * writes nothing. Returns ids and counts.
 */
export async function runInlineCustomerDecisionReminders(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const requested = String(resolveVars(params.tenant ?? '', ctx)).trim();
  const { runCustomerDecisionReminderOp } = await import('../customer-decision/reminder-op.js');
  const result = await runCustomerDecisionReminderOp({
    ...(requested ? { tenant: requested } : {}),
    dryRun: resolveVars(params.dry_run ?? false, ctx) === true,
    now: nowIso(),
  });
  return exportValue(params, step, result, ctx);
}

/**
 * core:customer_decision_learning (CD-12) — the weekly learning run of the
 * tenant the run is bound to (installed with `customer-decision learning
 * --install`): runs `customer-decision learning --tenant <t> --since <now -
 * window_days>` as a facade child without SYSTEM_ROLE (learning-op.ts;
 * `window_days` defaults to 90). `params.tenant`, when given, must be the
 * bound tenant; `dry_run: true` writes nothing. Returns ids and counts.
 */
export async function runInlineCustomerDecisionLearning(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const requested = String(resolveVars(params.tenant ?? '', ctx)).trim();
  const { runCustomerDecisionLearningOp } = await import('../customer-decision/learning-op.js');
  const windowDays = Number(resolveVars(params.window_days ?? 0, ctx));
  const result = await runCustomerDecisionLearningOp({
    ...(requested ? { tenant: requested } : {}),
    ...(windowDays > 0 ? { windowDays } : {}),
    dryRun: resolveVars(params.dry_run ?? false, ctx) === true,
    now: nowIso(),
  });
  return exportValue(params, step, { ...result }, ctx);
}

/**
 * core:pr_shadow_observe — one shadow-mode pass over the open pull requests:
 * record what the autonomy gate would do with each and settle the ones that
 * were merged or closed. Read-only toward GitHub (`gh pr list|view|checks`);
 * it never merges, comments or edits a PR.
 */
export async function runInlinePrShadowObserve(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const extra = resolveVars(params.ignored_checks ?? [], ctx);
  const ignoredChecks = [
    ...DEFAULT_IGNORED_CHECKS,
    ...(Array.isArray(extra) ? extra.map((name) => String(name)) : []),
  ];
  const result = await observePullRequests(createGhPrPort(), { ignoredChecks });
  return exportValue(params, step, { ...result }, ctx);
}

/**
 * core:decision_digest — the operator's "what needs me?" digest (decisions
 * waiting, veto windows about to proceed, what agents did on their own, quiet
 * waits). `send: true` pushes it through the `decision_digest` route.
 */
export function runInlineDecisionDigest(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const rawLocale = String(resolveVars(params.locale ?? '', ctx)).trim();
  const locale = rawLocale ? normalizeLocale(rawLocale) : null;
  if (rawLocale && !locale) {
    throw new Error(`core:decision_digest: unsupported locale ${rawLocale}`);
  }
  const hoursRaw = Number(resolveVars(params.hours ?? 12, ctx));
  const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 12;
  const send = resolveVars(params.send ?? false, ctx) === true;
  const result = runDecisionDigest({
    now: Date.now(),
    hours,
    locale: locale?.startsWith('en') ? 'en' : 'ja',
    send,
  });
  return exportValue(
    params,
    step,
    {
      needs_decision: result.digest.counts.decide,
      veto_pending: result.digest.counts.veto,
      stale: result.digest.counts.stale,
      sent: result.sent,
      text: result.text,
    },
    ctx
  );
}

/**
 * core:approval_store_hygiene — expire pending approvals nobody will act on.
 * Fixture trashing needs the sovereign persona, so it is opt-in
 * (`purge_fixtures: true`) and off for the scheduled run.
 */
export function runInlineApprovalStoreHygiene(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const staleRaw = Number(resolveVars(params.stale_days ?? 14, ctx));
  const staleAfterDays = Number.isInteger(staleRaw) && staleRaw >= 1 ? staleRaw : 14;
  const apply = resolveVars(params.apply ?? false, ctx) === true;
  const purgeFixtures = resolveVars(params.purge_fixtures ?? false, ctx) === true;
  const report = runApprovalStoreHygieneSweeps({
    dryRun: !apply,
    staleAfterDays,
    purgeFixtures,
  });
  return exportValue(
    params,
    step,
    {
      dry_run: report.dryRun,
      expired: report.pendingExpiry.applied.length,
      expirable: report.pendingExpiry.candidates.length,
      fixtures_trashed: report.fixturePurge.applied.length,
      // Moved only by `approval_store_hygiene.js --migrate-tenant-partitions --apply`.
      tenant_records_in_system_tree: report.tenantPartitionMigration?.candidates.length ?? 0,
      errors: [...report.pendingExpiry.errors, ...report.fixturePurge.errors],
    },
    ctx
  );
}

/**
 * core:credential_usage_monthly — month-to-date usage of lent reasoning
 * credentials per borrower tenant, with 80% / 100% budget alerts
 * (libs/core/secret/credential-usage-report.ts, design §6).
 */
export async function runInlineCredentialUsageMonthly(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { withStoreGrant } = await import('@agent/core/authority');
  const { listTenantProfileSlugs } = await import('@agent/core/organization/tenant-registry');
  const { listCredentialAllocations, runCredentialUsageMonthly } =
    await import('@agent/core/secret/credential-allocations');
  const month = resolveVars(params.month ?? '', ctx);
  const tenants = withStoreGrant('workspace_tenant_registry_index_reader', () =>
    listTenantProfileSlugs()
  );
  const report = runCredentialUsageMonthly({
    tenants,
    listAllocations: listCredentialAllocations,
    ...(typeof month === 'string' && /^\d{4}-\d{2}$/u.test(month) ? { month } : {}),
  });
  return exportValue(
    params,
    step,
    {
      month: report.month,
      summaries: report.summaries,
      alerts: report.alerts.map((alert) => ({
        tenant: alert.tenant,
        grant_id: alert.grant_id,
        credential_ref: alert.credential_ref,
        level: alert.level,
        spent_usd: alert.assessment.spent_usd,
        budget_usd: alert.assessment.budget_usd,
      })),
    },
    ctx
  );
}

/** core:organization_record_run — record one completed organization operation run. */
export function runInlineOrganizationRecordRun(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const resolved = Object.fromEntries(
    Object.entries(params).map(([key, value]) => [
      key,
      Array.isArray(value)
        ? value.map((entry) => resolveVars(entry, ctx))
        : resolveVars(value, ctx),
    ])
  );
  const result = recordOrganizationOperationRunWithDefaults(
    parseOrganizationRecordRunParams(resolved)
  );
  return exportValue(params, step, result, ctx);
}
