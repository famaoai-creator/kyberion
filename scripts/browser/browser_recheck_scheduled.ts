/**
 * browser_recheck_scheduled.ts — BR-P5-09: the scheduled wake path for
 * observe-only rechecks.
 *
 * For each declared target (a DONE browser-operator job and a live BCS session)
 * this runs `browser delegate recheck <job> --session <BCS> --automatic`. It is
 * the one place a scheduler (the `browser-operator-recheck-scheduled` pipeline,
 * a Dot wake, cron) reaches the automatic recheck — so the authority rules stay
 * in the delegation contract, not here:
 *
 * - the call is always unattended (`isInteractive: false`): a scheduled wake can
 *   never claim an attended operator, so it needs a live
 *   `browser.control.observe` standing grant for the tenant (BR-P5-05);
 * - a recheck that would only pile a pause on a person who has not answered is
 *   skipped (BR-P5-06 suspension, BR-P5-07 backoff) — a skip is not a failure;
 * - a recheck that reaches `awaiting_human_actuation` is a pause, not a failure
 *   (the Side Panel notice and needs-you gate carry it);
 * - anything else (a refused source, an unreadable job, a driver error) is
 *   reported as `failed` for that target only — one bad target never stops the
 *   rest.
 *
 * The session is an input: minting a BCS session is a human-leased step, so a
 * schedule names the sessions it may use; it never creates one.
 */
import { resolveIdentityContext } from '@agent/core/authority';
import { defineScript, isDirectScript } from '../lib/harness.js';
import { runBrowserDelegateCommand } from '../cli/cli-browser-delegate.js';

export interface ScheduledRecheckTarget {
  job_id: string;
  session_id: string;
}

export type ScheduledRecheckOutcome = 'ran' | 'paused' | 'skipped' | 'failed';

/** Why a skipped target was skipped; `refused` covers hard refusals of the source job. */
export type ScheduledRecheckSkipReason = 'grant_required' | 'suspended' | 'backoff' | 'refused';

export interface ScheduledRecheckResult {
  job_id: string;
  outcome: ScheduledRecheckOutcome;
  /** The new recheck job, when one was created. */
  recheck_job_id?: string;
  /** Job status after the drive (`done`, `awaiting_human_actuation`, …). */
  status?: string;
  /** Whether the observed page differs from the source job (when comparable). */
  changed?: boolean;
  skip_reason?: ScheduledRecheckSkipReason;
  /** Error tag + message for `skipped` / `failed` (never a value). */
  detail?: string;
}

export interface ScheduledRecheckReport {
  ok: boolean;
  trigger: 'automatic';
  tenant_slug?: string;
  total: number;
  ran: number;
  paused: number;
  skipped: number;
  failed: number;
  results: ScheduledRecheckResult[];
}

export interface ScheduledRecheckDeps {
  /** Delegate command seam; defaults to the real `browser delegate` command. */
  runCommand?: typeof runBrowserDelegateCommand;
  /** Tenant for the standing grant; defaults to the identity context. */
  tenantSlug?: () => string | undefined;
}

const SKIP_TAGS: ReadonlyArray<[tag: string, reason: ScheduledRecheckSkipReason]> = [
  ['[BROWSER_OPERATOR_RECHECK_GRANT_REQUIRED]', 'grant_required'],
  ['[BROWSER_OPERATOR_RECHECK_SUSPENDED]', 'suspended'],
  ['[BROWSER_OPERATOR_RECHECK_BACKOFF]', 'backoff'],
  ['[BROWSER_OPERATOR_RECHECK_REFUSED]', 'refused'],
];

function firstLine(message: string): string {
  return message.split('\n')[0]!.slice(0, 400);
}

function normalizeTargets(raw: unknown): ScheduledRecheckTarget[] {
  if (!Array.isArray(raw)) {
    throw new Error('[BROWSER_RECHECK_SCHEDULE] targets must be an array of {job_id, session_id}');
  }
  return raw.map((entry, index) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const job_id = typeof record.job_id === 'string' ? record.job_id.trim() : '';
    const session_id = typeof record.session_id === 'string' ? record.session_id.trim() : '';
    if (!/^BOD-[0-9a-f-]{36}$/u.test(job_id)) {
      throw new Error(`[BROWSER_RECHECK_SCHEDULE] targets[${index}].job_id must be a BOD-… id`);
    }
    if (!/^BCS-[0-9a-f-]{36}$/u.test(session_id)) {
      throw new Error(`[BROWSER_RECHECK_SCHEDULE] targets[${index}].session_id must be a BCS-… id`);
    }
    return { job_id, session_id };
  });
}

function parseCommandOutput(chunks: string[]): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(chunks.join(''));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Run one automatic recheck per target; one target's outcome never affects another's. */
export async function runScheduledBrowserRechecks(
  input: { targets: unknown; tenant_slug?: string },
  deps: ScheduledRecheckDeps = {}
): Promise<ScheduledRecheckReport> {
  const targets = normalizeTargets(input.targets);
  const runCommand = deps.runCommand ?? runBrowserDelegateCommand;
  const tenant =
    input.tenant_slug?.trim() ||
    (deps.tenantSlug ?? (() => resolveIdentityContext().tenantSlug || undefined))();
  const results: ScheduledRecheckResult[] = [];

  for (const target of targets) {
    const output: string[] = [];
    try {
      await runCommand(
        ['recheck', target.job_id, '--session', target.session_id, '--automatic', '--json'],
        (text) => output.push(text),
        {
          // A scheduled wake is never an attended operator: it needs the standing grant.
          isInteractive: () => false,
          tenantSlug: () => tenant,
        }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const skip = SKIP_TAGS.find(([tag]) => message.includes(tag));
      results.push({
        job_id: target.job_id,
        outcome: skip ? 'skipped' : 'failed',
        ...(skip ? { skip_reason: skip[1] } : {}),
        detail: firstLine(message),
      });
      continue;
    }
    const body = parseCommandOutput(output);
    const status = typeof body.status === 'string' ? body.status : undefined;
    const recheckJobId = typeof body.job_id === 'string' ? body.job_id : undefined;
    const change = body.recheck_change as { comparable?: boolean; changed?: boolean } | undefined;
    results.push({
      job_id: target.job_id,
      outcome: status === 'awaiting_human_actuation' ? 'paused' : 'ran',
      ...(recheckJobId ? { recheck_job_id: recheckJobId } : {}),
      ...(status ? { status } : {}),
      ...(change?.comparable && typeof change.changed === 'boolean'
        ? { changed: change.changed }
        : {}),
    });
  }

  const count = (outcome: ScheduledRecheckOutcome) =>
    results.filter((result) => result.outcome === outcome).length;
  return {
    ok: count('failed') === 0,
    trigger: 'automatic',
    ...(tenant ? { tenant_slug: tenant } : {}),
    total: results.length,
    ran: count('ran'),
    paused: count('paused'),
    skipped: count('skipped'),
    failed: count('failed'),
    results,
  };
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

/** `--targets-json '[{"job_id":"BOD-…","session_id":"BCS-…"}]' [--tenant <slug>]`. */
export function parseScheduledRecheckArgs(argv: string[]): {
  targets: unknown;
  tenant_slug?: string;
} {
  const raw = flag(argv, '--targets-json');
  if (!raw) throw new Error('--targets-json <json array of {job_id, session_id}> is required');
  let targets: unknown;
  try {
    targets = JSON.parse(raw);
  } catch {
    throw new Error('--targets-json must be valid JSON');
  }
  const tenant = flag(argv, '--tenant');
  return { targets, ...(tenant ? { tenant_slug: tenant } : {}) };
}

if (
  isDirectScript(import.meta.url, 'browser_recheck_scheduled.ts') ||
  isDirectScript(import.meta.url, 'browser_recheck_scheduled.js')
) {
  void defineScript({
    name: 'browser:recheck-scheduled',
    flags: [],
    async run(context) {
      const report = await runScheduledBrowserRechecks(parseScheduledRecheckArgs(context.argv));
      context.print(JSON.stringify(report, null, 2));
      return report;
    },
  })();
}
