/**
 * `pnpm kyberion browser delegate` — Muse-style planner/executor handoff over
 * existing browser-control sessions, with nested login/checkout roles,
 * content-hash confirm, sealed site credentials, and human actuation.
 */
import { ScriptExitError } from '../lib/harness.js';
import { resolveBrowserBridgeActor } from './cli-browser-bridge.js';
import { readJson } from '@agent/core/foundation/json';
import {
  answerBrowserOperatorQuestion,
  askBrowserOperatorQuestion,
  applyBrowserOperatorConfirm,
  assertBrowserOperatorRecheckStep,
  bindBrowserOperatorSession,
  buildBrowserOperatorHandoffNotify,
  compareBrowserOperatorRecheck,
  cancelBrowserOperatorJob,
  createLoginAwareDrivePolicy,
  createObserveDrivePolicy,
  listBrowserOperatorJobs,
  loadBrowserOperatorJob,
  projectBrowserOperatorStatus,
  proposeBrowserOperatorConfirm,
  readDriveSnapshot,
  releaseBrowserOperatorRole,
  reportBrowserOperatorJob,
  resolveBrowserOperatorMaxSteps,
  requestBrowserOperatorHumanActuation,
  resumeBrowserOperatorHumanActuation,
  buildBrowserOperatorHandoffResumeCommand,
  BROWSER_OPERATOR_MFA_RESUME_CHECK,
  runBrowserOperatorDrive,
  runBrowserOperatorLogin,
  spawnBrowserOperatorRole,
  submitBrowserOperatorJob,
  submitBrowserOperatorRecheck,
  useBrowserOperatorLoginCredential,
  validateBrowserOperatorBrief,
  verifyBrowserOperatorConfirmSnapshot,
  verifyBrowserOperatorResumeSnapshot,
  waitForBrowserOperatorJob,
  withdrawBrowserOperatorConfirm,
  type BrowserOperatorJob,
  type BrowserOperatorLoginAdapters,
} from '@agent/shared-vision/browser-operator-delegation';
import {
  allowBrowserSiteCredentialForJob,
  listBrowserSiteCredentials,
  registerBrowserSiteCredential,
  revokeBrowserSiteCredential,
} from '@agent/shared-vision/browser-site-credentials';
import {
  awaitBrowserBridgeResponse,
  requestBrowserBridgeCredentialCapture,
  requestBrowserBridgeHandoffNotify,
} from '@agent/shared-vision/browser-bridge-mailbox';
import { awaitStepResult, enqueueSessionStep } from '@agent/shared-vision/browser-control-service';
import {
  resolveIdentityContext,
  withExecutionContext,
  withExecutionContextAsync,
} from '@agent/core/authority';

export const BROWSER_DELEGATE_USAGE = `Usage: pnpm kyberion browser delegate <verb> [options]

  brief validate <file.json> [--json]
         Validate a brief without submitting. Example:
         knowledge/product/orchestration/browser-operator-brief.example.json
  submit --brief <file.json> [--mission <id>] [--json]
  status [<job_id>|--list] [--json]
  bind <job_id> --session <BCS-...> [--json]
  role spawn <job_id> --as login|checkout [--json]
  role release <job_id> [--json]
  question <job_id> --text <text> [--json]
  answer <job_id> --question <BOQ-...> --text <text> [--json]
  confirm propose <job_id> --content-json <json> [--step-json <json>]
         [--ttl-sec N] [--summary <text>] [--json]
         Checkout role. --step-json binds the confirm to one gated step (its hash
         enters the approved content); a confirm expires (default 15 min).
  confirm apply <job_id> --approval <APR-...> [--verify-snapshot] [--timeout-sec N] [--json]
         --verify-snapshot re-reads the page first and refuses the apply when the
         approved content (its scalar fields, or content.snapshot_fields) is no
         longer on it; the confirm stays pending (withdraw and propose afresh).
  confirm withdraw <job_id> [--json]
         Withdraw a proposed or applied confirm before a step spends it.
         A gated step run by \`run\` is denied without a covering, unexpired,
         unspent confirm for that exact step — it never falls back to a
         per-step approval, and a confirm authorizes exactly one step.
  handoff request <job_id> --reason <text> --resume-check <text>
         [--kind captcha|mfa|host_permission|approval|external_app|platform_sign_in|other]
         [--ttl-sec N] [--json]
         Every awaiting_human_actuation also queues a Side Panel handoff notice.
  handoff resume <job_id> --observation <text> [--verify] [--json]
         --verify takes a fresh page snapshot first and refuses the resume while a
         CAPTCHA / passkey-MFA prompt is still on screen (captcha | mfa gates).
  handoff await <job_id> --until-text <a,b> [--until-url <substring>]
         [--timeout-sec N=600] [--poll-sec N=5] [--json]
         Observes the bound page until ALL conditions match, without clearing
         the pause or performing any action. Use handoff resume separately.
         MFA and CAPTCHA gates stay on the existing explicit handoff path.
  credential list [--tenant <slug>] [--json]
         --tenant narrows to that tenant's cards plus shared ones.
  credential revoke <BCRD-...> [--json]
         Remove a site-login card and its sealed password.
  credential register --origin <url> --username <u> --password-env <ENV>
         [--job <BOD-...>] [--tenant <slug>] [--json]
         --job binds the card to one job; another job is refused unless allowed.
         --tenant (default: the identity tenant) seals the password in that
         tenant's partition; only a caller acting for the same tenant may use it.
  credential allow <BCRD-...> --job <BOD-...> [--tenant <slug>] [--json]
         Explicitly allow one more job to use a job-bound card (audited). Needs a
         live \`browser.credential.cross_job\` standing grant for the tenant (a human
         approves it: \`pnpm kyberion grants grant --capability
         browser.credential.cross_job --tenant <slug> --purpose ... --request-approval\`);
         refused without it, and re-checked on every cross-job use.
  credential capture --origin <url> [--purpose <text>] [--username-hint <u>]
         [--job <BOD-...>] [--wait] [--request-id <BBR-...>] [--timeout-sec N] [--json]
         Muse-style Side Panel dialog → sealed BCRD (password never in chat).
  credential use <job_id> --handle <BCRD-...>
         --username-ref <ref> --password-ref <ref> [--timeout-sec N] [--json]
         Login-role sealed fill via fill-secret side-channel (not mailbox JSON).
         Every use is audited (handle / job / origin / role — never a value).
  login run <job_id> --handle <BCRD-...> --username-ref <ref> --password-ref <ref>
         --submit-ref <ref> [--timeout-sec N] [--json]
         Login role end to end: sealed fill, submit, snapshot check. logged_in is
         claimed only when a logout affordance shows; a CAPTCHA / MFA prompt is
         reported as a human gate (use \`handoff request\`), not a failure.
  report <job_id> --status done|blocked --summary <text>
         [--fields-json <json>] [--blocked-reason <text>] [--json]
  wait <job_id> --until paused|done [--timeout-sec N] [--poll-sec N] [--json]
         paused = question / confirm / human actuation opened (or job ended);
         done = job reached done|blocked|cancelled. Exit 1 on timeout.
  recheck <job_id> --session <BCS-...> [--max-steps N] [--timeout-sec N]
         [--pause-ttl-sec N] [--automatic] [--json]
         Observe-only re-run of a DONE job's brief as a new job (recheck_of).
         Hard-refuses sources that used login / credentials / confirm; only
         snapshot / screenshot / extract_text_ref / list_tabs are enqueued.
         --automatic (scheduler callers): refused while an earlier recheck of
         this job waits on a human, and backs off after 3 consecutive
         awaiting_human_actuation runs within 6h; a manual recheck is never
         blocked. Without a TTY it also needs a live \`browser.control.observe\`
         standing grant for the tenant (\`pnpm kyberion grants grant --capability
         browser.control.observe --tenant <slug> --purpose ... --request-approval\`).
  run <job_id> [--session BCS-...] [--max-steps N] [--timeout-sec N]
         (a brief's own max_steps / timeout_sec cap these — lower only)
         [--policy login-aware|observe] [--pause-ttl-sec N] [--json]
         Default login-aware: snapshot → follow login link once → re-snapshot →
         stop on stop_conditions / login form. observe = single snapshot only.
         Pauses on approval / host-permission / MFA (mfa_in_progress) / question
         gates (no fill/submit). Side Panel shows a copyable handoff resume cmd.
  cancel <job_id> [--json]

  Prefer \`run\` for the first explore pass; keep \`browser control\` for ad-hoc
  steps. Login role alone may use sealed credentials. Checkout role alone may
  propose content-hash confirms. CAPTCHA / passkey MFA use handoff
  (awaiting_human_actuation), not failure — MFA aliases: done / パスキー完了.`;

function fail(message: string): never {
  throw new ScriptExitError(1, `${message}\n\n${BROWSER_DELEGATE_USAGE}`);
}

function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} requires a value`);
  return value;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function parseJsonObject(raw: string | undefined, flag: string): Record<string, unknown> {
  if (!raw) fail(`${flag} is required`);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail(`${flag} must be a JSON object`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    fail(`${flag} is not valid JSON: ${(error as Error).message}`);
  }
}

function emit(printText: (text: string) => void, payload: unknown, asJson: boolean): void {
  printText(asJson ? `${JSON.stringify(payload, null, 2)}\n` : formatHuman(payload));
}

function formatHuman(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return `${String(payload)}\n`;
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.jobs)) {
    const jobs = record.jobs as Array<Record<string, unknown>>;
    if (jobs.length === 0) return 'no browser-operator jobs\n';
    return (
      jobs
        .map(
          (job) =>
            `${job.job_id}\t${job.status}\t${job.active_role ?? 'browser'}\t${job.goal}` +
            (job.session_bound ? '\t(session bound)' : '')
        )
        .join('\n') + '\n'
    );
  }
  if (Array.isArray(record.credentials)) {
    const cards = record.credentials as Array<Record<string, unknown>>;
    if (cards.length === 0) return 'no site credentials\n';
    return (
      cards
        .map((card) => `${card.handle_id}\torigin=${card.origin}\tuser=${card.username}`)
        .join('\n') + '\n'
    );
  }
  if (record.revoked === true && record.handle_id) {
    return `credential revoked: ${record.handle_id}\n`;
  }
  if (record.handle_id) {
    return `credential: ${record.handle_id}\torigin=${record.origin}\tuser=${record.username}\n`;
  }
  const lines = [
    `job: ${record.job_id}`,
    `status: ${record.status}`,
    `role: ${record.active_role ?? 'browser'}`,
    `goal: ${record.goal}`,
    `origins: ${Array.isArray(record.allowed_origins) ? record.allowed_origins.join(', ') : ''}`,
    `session_bound: ${record.session_bound ? 'yes' : 'no'}`,
    `credential_uses: ${record.credential_use_count ?? 0}`,
  ];
  if (record.pending_confirm && typeof record.pending_confirm === 'object') {
    const confirm = record.pending_confirm as Record<string, unknown>;
    lines.push(
      `confirm: hash=${confirm.content_hash} approval=${confirm.approval_request_id} applied=${confirm.applied}` +
        `${confirm.expires_at ? ` expires=${confirm.expires_at}` : ''}` +
        `${confirm.expired ? ' EXPIRED' : ''}${confirm.consumed ? ' CONSUMED' : ''}${confirm.withdrawn ? ' WITHDRAWN' : ''}`
    );
  }
  if (record.human_actuation && typeof record.human_actuation === 'object') {
    const handoff = record.human_actuation as Record<string, unknown>;
    lines.push(
      `handoff: ${handoff.reason} (kind=${handoff.kind ?? 'other'}, resume_check=${handoff.resume_check}, resumed=${handoff.resumed}` +
        `${handoff.stale ? ', STALE — pause expired' : ''})`
    );
  }
  if (record.await && typeof record.await === 'object') {
    const observation = record.await as { matched?: boolean; polls?: number };
    lines.push(
      observation.matched
        ? 'handoff await: page condition matched; job is still paused'
        : 'handoff await: timed out; job is still paused'
    );
  }
  const open = record.open_questions as Array<{ question_id: string; text: string }> | undefined;
  if (open?.length) {
    lines.push('open_questions:');
    for (const question of open) lines.push(`  - ${question.question_id}: ${question.text}`);
  }
  if (record.final_report && typeof record.final_report === 'object') {
    const report = record.final_report as Record<string, unknown>;
    lines.push(`final: ${report.status} — ${report.summary}`);
  }
  if (record.recheck_change && typeof record.recheck_change === 'object') {
    const change = record.recheck_change as {
      comparable: boolean;
      changed: boolean;
      reason?: string;
      changes: Array<{ field: string; before: unknown; after: unknown }>;
    };
    if (!change.comparable) lines.push(`recheck_change: not comparable — ${change.reason}`);
    else if (!change.changed) lines.push('recheck_change: none since the last report');
    else {
      lines.push('recheck_change:');
      for (const c of change.changes) {
        lines.push(`  - ${c.field}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`);
      }
    }
  }
  if (record.filled === true) {
    lines.push(
      `credential_fill: username=${record.username} origin=${record.origin} (password not shown)`
    );
  }
  if (typeof record.logged_in === 'boolean') {
    lines.push(`login: ${record.outcome} (logged_in=${record.logged_in}) — ${record.detail}`);
  }
  if (record.content_hash) {
    lines.push(`content_hash: ${record.content_hash}`);
    lines.push(`approval_request_id: ${record.approval_request_id}`);
  }
  return `${lines.join('\n')}\n`;
}

const HANDOFF_KINDS = [
  'captcha',
  'mfa',
  'host_permission',
  'approval',
  'external_app',
  'platform_sign_in',
  'other',
] as const;
type HandoffKind = (typeof HANDOFF_KINDS)[number];

function positiveNumberFlag(args: string[], name: string): number | undefined {
  const raw = flagValue(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) fail(`${name} must be a positive number`);
  return value;
}

/**
 * BR-P4-04: every awaiting_human_actuation job gets a Side Panel handoff notice
 * (copyable resume command). Best-effort — the CLI result still carries the
 * resume command when the mailbox is unavailable.
 */
function notifyHandoffBestEffort(job: BrowserOperatorJob, actor: { actor_id: string }): boolean {
  const notice = buildBrowserOperatorHandoffNotify(job);
  if (!notice) return false;
  try {
    withExecutionContext(
      'sovereign_concierge',
      () => requestBrowserBridgeHandoffNotify({ ...notice, requested_by: actor }),
      'sovereign'
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * `handoff resume --verify` (BR-P4-06): take one observe-only snapshot of the
 * bound session and ask whether the gate kind it was paused for is really
 * cleared. Gate kinds a snapshot cannot speak to come back `checked: false`.
 */
async function verifyResumeSnapshot(
  jobId: string,
  timeoutSec = 30
): Promise<{ ok: boolean; checked: boolean; detail: string }> {
  const job = loadBrowserOperatorJob(jobId);
  if (!job?.human_actuation) fail(`job ${jobId} has no handoff to verify`);
  const kind = job.human_actuation.kind ?? 'other';
  if (kind !== 'captcha' && kind !== 'mfa') {
    return verifyBrowserOperatorResumeSnapshot(kind, undefined);
  }
  const fresh = await takeFreshSnapshot(jobId, 'resume-verify', timeoutSec);
  if ('failure' in fresh) return fresh.failure;
  return verifyBrowserOperatorResumeSnapshot(kind, fresh.snapshot);
}

/** A page condition is evidence only, never authority to clear a handoff. */
function requireObservableHandoff(jobId: string) {
  const job = loadBrowserOperatorJob(jobId);
  if (!job) fail('job ' + jobId + ' not found');
  const pause = job.human_actuation;
  if (job.status !== 'awaiting_human_actuation' || !pause || pause.resumed_at) {
    fail('handoff await refused: job ' + jobId + ' is not awaiting a human actuation');
  }
  if (pause.expires_at) {
    const expiresAt = Date.parse(pause.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      fail('handoff await refused: the pause on ' + jobId + ' is stale');
    }
  }
  if (pause.kind === 'mfa' || pause.kind === 'captcha') {
    fail('handoff await refused: ' + pause.kind + ' requires the explicit human handoff');
  }
  return { job, binding: JSON.stringify([job.session_id, pause]) };
}

/** Case-insensitive: every text in title / text / element name+text (never values), and the url substring. */
function snapshotMatchesAwaitConditions(
  snapshot: ReturnType<typeof readDriveSnapshot>,
  texts: string[],
  url: string | undefined
): boolean {
  if (!snapshot) return false;
  if (
    url &&
    !String(snapshot.url ?? '')
      .toLowerCase()
      .includes(url.toLowerCase())
  )
    return false;
  const blob = [
    snapshot.title,
    snapshot.text,
    ...(Array.isArray(snapshot.elements)
      ? snapshot.elements.flatMap((el) => [el.name, el.text])
      : []),
  ]
    .filter((part): part is string => typeof part === 'string')
    .join('\n')
    .toLowerCase();
  return texts.every((text) => blob.includes(text.toLowerCase()));
}

/**
 * BR-P2-03: re-read the page at confirm time and require the confirmed content
 * (price, item, … — scalar fields of the approved content) to still be on it.
 */
async function verifyConfirmSnapshot(
  jobId: string,
  timeoutSec = 30
): Promise<{ ok: boolean; checked: boolean; detail: string }> {
  const content = loadBrowserOperatorJob(jobId)?.pending_confirm?.content;
  if (!content) fail(`job ${jobId} has no pending confirm to verify`);
  const fresh = await takeFreshSnapshot(jobId, 'confirm-verify', timeoutSec);
  if ('failure' in fresh) return fresh.failure;
  return verifyBrowserOperatorConfirmSnapshot(content, fresh.snapshot);
}

/** Queue one `snapshot` step on the job's bound session and read the page back. */
async function takeFreshSnapshot(
  jobId: string,
  stepPrefix: string,
  timeoutSec: number,
  minimumTimeoutMs = 5_000
): Promise<
  | { snapshot: ReturnType<typeof readDriveSnapshot> }
  | { failure: { ok: false; checked: true; detail: string } }
> {
  const job = loadBrowserOperatorJob(jobId);
  if (!job?.session_id) fail(`job ${jobId} has no bound session to snapshot`);
  const actor = { actor_id: resolveBrowserBridgeActor() };
  const queued = await withExecutionContextAsync(
    'sovereign_concierge',
    async () =>
      enqueueSessionStep({
        session_id: job.session_id as string,
        step: { step_id: `${stepPrefix}-${Date.now().toString(36)}`, op: 'snapshot' },
        actor,
        job_id: jobId,
      }),
    'sovereign'
  );
  if (queued.status !== 'queued') {
    return {
      failure: {
        ok: false,
        checked: true,
        detail: `verify snapshot was not queued (${queued.status}${
          queued.status === 'denied' ? `: ${queued.reason}` : ''
        })`,
      },
    };
  }
  const record = await withExecutionContextAsync(
    'sovereign_concierge',
    () =>
      awaitStepResult(job.session_id as string, queued.request_id, {
        timeoutMs: Math.max(minimumTimeoutMs, Math.min(300_000, Math.round(timeoutSec * 1000))),
      }),
    'sovereign'
  );
  return {
    snapshot: readDriveSnapshot({
      status: record.status,
      request_id: queued.request_id,
      response: record.response
        ? { result: record.response.result, error: record.response.error }
        : undefined,
    }),
  };
}

/** BR-P0-04: the job's brief caps `--max-steps` (it can be lowered, never raised). */
function maxStepsForJob(jobId: string, requested: number | undefined): number | undefined {
  const brief = loadBrowserOperatorJob(jobId)?.brief;
  if (!brief || brief.max_steps === undefined) return requested;
  return resolveBrowserOperatorMaxSteps(brief, requested);
}

async function driveAndEmit(input: {
  jobId: string;
  decideNext: ReturnType<typeof createObserveDrivePolicy>;
  maxSteps?: number;
  timeoutSec: number;
  pauseTtlMs?: number;
  /** Throws to refuse a step; the refusal is reported as a denied enqueue. */
  guardStep?: (step: { op: string }) => void;
  asJson: boolean;
  printText: (text: string) => void;
  extra?: Record<string, unknown>;
}): Promise<void> {
  const { jobId, asJson, printText } = input;
  // BR-P0-04: the brief's wall-clock budget also caps each step await.
  const briefTimeoutSec = loadBrowserOperatorJob(jobId)?.brief?.timeout_sec;
  const timeoutSec =
    briefTimeoutSec !== undefined ? Math.min(input.timeoutSec, briefTimeoutSec) : input.timeoutSec;
  const actor = { actor_id: resolveBrowserBridgeActor() };
  const drive = await runBrowserOperatorDrive({
    job_id: jobId,
    max_steps: input.maxSteps,
    human_actuation_ttl_ms: input.pauseTtlMs,
    adapters: {
      decideNext: input.decideNext,
      enqueueStep: async ({ session_id, step }) => {
        if (input.guardStep) {
          try {
            input.guardStep(step);
          } catch (error) {
            return { status: 'denied', reason: (error as Error).message };
          }
        }
        return withExecutionContext(
          'sovereign_concierge',
          () => enqueueSessionStep({ session_id, step, actor, job_id: jobId }),
          'sovereign'
        );
      },
      awaitStep: async ({ session_id, request_id }) => {
        const record = await withExecutionContextAsync(
          'sovereign_concierge',
          () =>
            awaitStepResult(session_id, request_id, {
              timeoutMs: Math.max(5_000, Math.min(300_000, Math.round(timeoutSec * 1000))),
            }),
          'sovereign'
        );
        return {
          status: record.status,
          request_id,
          response: record.response
            ? { result: record.response.result, error: record.response.error }
            : undefined,
        };
      },
    },
  });
  const resumeObservation =
    drive.job.human_actuation?.resume_check ??
    (drive.paused?.pause_kind === 'mfa_in_progress'
      ? BROWSER_OPERATOR_MFA_RESUME_CHECK
      : undefined);
  const pauseKind = drive.paused?.pause_kind ?? drive.job.human_actuation?.kind;
  const verifyResume =
    pauseKind === 'mfa' || pauseKind === 'mfa_in_progress' || pauseKind === 'captcha';
  const agentResume =
    drive.paused?.agent_resume ??
    (resumeObservation
      ? buildBrowserOperatorHandoffResumeCommand(jobId, resumeObservation, {
          verify: verifyResume,
        })
      : buildBrowserOperatorHandoffResumeCommand(jobId, '<resume_check evidence>', {
          verify: verifyResume,
        }));
  const sidePanelNotified =
    drive.status === 'awaiting_human_actuation' ? notifyHandoffBestEffort(drive.job, actor) : false;
  const payload = {
    ...projectBrowserOperatorStatus(drive.job),
    ...(input.extra ?? {}),
    ...(drive.job.recheck_of ? { recheck_change: compareBrowserOperatorRecheck(drive.job) } : {}),
    drive: {
      steps_run: drive.steps_run,
      summary: drive.summary,
      paused: drive.paused,
      last_result_status: drive.last_result?.status,
      ...(drive.paused
        ? {
            human_action: drive.paused.detail_ja ?? drive.paused.detail,
            agent_resume: agentResume,
            side_panel_notified: sidePanelNotified,
          }
        : {}),
    },
  };
  emit(printText, payload, asJson);
  if (
    drive.status === 'awaiting_human_actuation' ||
    drive.status === 'question' ||
    drive.status === 'awaiting_confirm'
  ) {
    if (!asJson) {
      const detail =
        drive.paused?.detail_ja ?? drive.paused?.detail ?? drive.summary ?? drive.status;
      printText(`Human: resolve gate — ${detail}\n`);
      printText(`Agent: ${agentResume}\n`);
    }
    // Intentional pause — success exit so agents can branch on status JSON.
    return;
  }
  if (drive.status === 'blocked') {
    throw new ScriptExitError(
      1,
      `drive ended blocked: ${drive.summary ?? drive.paused?.detail ?? ''}`
    );
  }
}

/**
 * Login-role page effects over a bound control session. Fills travel the
 * fill-secret side channel (never mailbox JSON); every step is awaited and a
 * non-completed step stops the run.
 */
function controlSessionLoginAdapters(
  sessionId: string,
  jobId: string,
  timeoutMs: number
): BrowserOperatorLoginAdapters {
  const actor = { actor_id: resolveBrowserBridgeActor() };
  const runStep = async (
    step: Parameters<typeof enqueueSessionStep>[0]['step'],
    what: string,
    fillSecret?: string
  ): Promise<void> => {
    const queued = withExecutionContext(
      'sovereign_concierge',
      () =>
        enqueueSessionStep({
          session_id: sessionId,
          step,
          ...(fillSecret !== undefined ? { fill_secret: fillSecret } : {}),
          actor,
        }),
      'sovereign'
    );
    if (queued.status === 'approval_required') {
      throw new ScriptExitError(1, `${what} needs approval ${queued.approval_request_id}`);
    }
    if (queued.status !== 'queued') {
      const detail = queued.status === 'denied' ? queued.reason : 'enqueue rejected';
      throw new ScriptExitError(1, `${what} enqueue failed: ${detail}`);
    }
    const record = await withExecutionContextAsync(
      'sovereign_concierge',
      () => awaitStepResult(sessionId, queued.request_id, { timeoutMs }),
      'sovereign'
    );
    if (record.status !== 'completed') {
      throw new ScriptExitError(
        1,
        `${what} ended ${record.status}: ${record.response?.error ?? ''}`
      );
    }
  };
  let fills = 0;
  return {
    fill: async (field) => {
      fills += 1;
      await runStep(
        {
          step_id: `cred-fill-${field.label}-${fills}`,
          op: 'fill_ref',
          ref: field.ref,
          label: field.label,
          value_secret: true,
        },
        `credential fill ${field.label}`,
        field.value
      );
    },
    click: (ref) =>
      runStep(
        { step_id: `login-submit-${Date.now().toString(36)}`, op: 'click_ref', ref },
        'login submit'
      ),
    snapshot: async () => {
      const fresh = await takeFreshSnapshot(jobId, 'login-verify', timeoutMs / 1000);
      return 'failure' in fresh ? undefined : fresh.snapshot;
    },
  };
}

export interface BrowserDelegateCommandDeps {
  /** True when an operator is attached (TTY); unattended `--automatic` rechecks need a grant. */
  isInteractive?: () => boolean;
  /** Tenant the standing grant must belong to; defaults to the identity context. */
  tenantSlug?: () => string | undefined;
  /** Page effects for `credential use` / `login run`; defaults to the bound control session. */
  loginAdapters?: (jobId: string, timeoutMs: number) => BrowserOperatorLoginAdapters;
}

function defaultTenantSlug(): string | undefined {
  return resolveIdentityContext().tenantSlug || undefined;
}

function defaultIsInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function runBrowserDelegateCommand(
  args: string[],
  printText: (text: string) => void,
  deps: BrowserDelegateCommandDeps = {}
): Promise<void> {
  const verb = args[0];
  if (!verb || verb === '--help' || verb === '-h') {
    printText(`${BROWSER_DELEGATE_USAGE}\n`);
    return;
  }
  const rest = args.slice(1);
  const asJson = hasFlag(rest, '--json');

  if (verb === 'submit') {
    const briefPath = flagValue(rest, '--brief');
    const missionId = flagValue(rest, '--mission');
    if (!briefPath) fail('submit requires --brief <file.json>');
    let brief: unknown;
    try {
      brief = readJson(briefPath);
    } catch (error) {
      fail(`could not read brief: ${(error as Error).message}`);
    }
    const job = submitBrowserOperatorJob({
      brief,
      requested_by: {
        actor_id: resolveBrowserBridgeActor(),
        ...(missionId ? { mission_id: missionId } : {}),
      },
    });
    emit(printText, projectBrowserOperatorStatus(job), asJson);
    return;
  }

  if (verb === 'status') {
    if (hasFlag(rest, '--list') || rest[0] === undefined || rest[0]?.startsWith('--')) {
      emit(
        printText,
        { jobs: listBrowserOperatorJobs().map((job) => projectBrowserOperatorStatus(job)) },
        asJson
      );
      return;
    }
    const job = loadBrowserOperatorJob(rest[0]!);
    if (!job) fail(`job ${rest[0]} not found`);
    emit(printText, projectBrowserOperatorStatus(job), asJson);
    return;
  }

  if (verb === 'bind') {
    const jobId = rest[0];
    const sessionId = flagValue(rest, '--session');
    if (!jobId || jobId.startsWith('--')) fail('bind requires <job_id>');
    if (!sessionId) fail('bind requires --session <BCS-...>');
    emit(
      printText,
      projectBrowserOperatorStatus(
        bindBrowserOperatorSession({ job_id: jobId, session_id: sessionId })
      ),
      asJson
    );
    return;
  }

  if (verb === 'run') {
    const jobId = rest[0];
    if (!jobId || jobId.startsWith('--')) fail('run requires <job_id>');
    const sessionId = flagValue(rest, '--session');
    if (sessionId) {
      bindBrowserOperatorSession({ job_id: jobId, session_id: sessionId });
    }
    const maxSteps = maxStepsForJob(jobId, positiveNumberFlag(rest, '--max-steps'));
    const timeoutSec = positiveNumberFlag(rest, '--timeout-sec') ?? 120;
    const pauseTtlSec = positiveNumberFlag(rest, '--pause-ttl-sec');
    const policyName = flagValue(rest, '--policy') ?? 'login-aware';
    if (policyName !== 'login-aware' && policyName !== 'observe') {
      fail('--policy must be login-aware|observe');
    }
    const decideNext =
      policyName === 'observe'
        ? createObserveDrivePolicy({ max_steps: maxSteps })
        : createLoginAwareDrivePolicy({ max_steps: maxSteps });
    await driveAndEmit({
      jobId,
      decideNext,
      maxSteps,
      timeoutSec,
      pauseTtlMs: pauseTtlSec ? Math.round(pauseTtlSec * 1000) : undefined,
      asJson,
      printText,
    });
    return;
  }

  if (verb === 'recheck') {
    const sourceJobId = rest[0];
    if (!sourceJobId || sourceJobId.startsWith('--')) fail('recheck requires <job_id>');
    const sessionId = flagValue(rest, '--session');
    if (!sessionId) fail('recheck requires --session <BCS-...>');
    const requestedMaxSteps = positiveNumberFlag(rest, '--max-steps');
    const timeoutSec = positiveNumberFlag(rest, '--timeout-sec') ?? 120;
    const pauseTtlSec = positiveNumberFlag(rest, '--pause-ttl-sec');
    // Hard refusal (login / credentials / confirm / non-observe source) happens here,
    // before any job or session is touched.
    let recheck: BrowserOperatorJob;
    try {
      recheck = submitBrowserOperatorRecheck({
        source_job_id: sourceJobId,
        requested_by: { actor_id: resolveBrowserBridgeActor() },
        trigger: hasFlag(rest, '--automatic') ? 'automatic' : 'manual',
        ...(hasFlag(rest, '--automatic')
          ? {
              automatic_authority: {
                interactive: (deps.isInteractive ?? defaultIsInteractive)(),
                tenant_slug: (deps.tenantSlug ?? defaultTenantSlug)(),
              },
            }
          : {}),
      });
    } catch (error) {
      throw new ScriptExitError(1, `${(error as Error).message}`);
    }
    bindBrowserOperatorSession({ job_id: recheck.job_id, session_id: sessionId });
    const maxSteps = maxStepsForJob(recheck.job_id, requestedMaxSteps);
    await driveAndEmit({
      jobId: recheck.job_id,
      // Observe policy only — never login-aware (it clicks the login affordance).
      decideNext: createObserveDrivePolicy({ max_steps: maxSteps }),
      maxSteps,
      timeoutSec,
      pauseTtlMs: pauseTtlSec ? Math.round(pauseTtlSec * 1000) : undefined,
      guardStep: assertBrowserOperatorRecheckStep,
      asJson,
      printText,
      extra: { recheck_of: sourceJobId },
    });
    return;
  }

  if (verb === 'wait') {
    const jobId = rest[0];
    if (!jobId || jobId.startsWith('--')) fail('wait requires <job_id>');
    const until = flagValue(rest, '--until');
    if (until !== 'paused' && until !== 'done') fail('wait requires --until paused|done');
    const timeoutSec = positiveNumberFlag(rest, '--timeout-sec') ?? 120;
    const pollSec = positiveNumberFlag(rest, '--poll-sec') ?? 1;
    const waited = await waitForBrowserOperatorJob({
      job_id: jobId,
      until,
      timeout_ms: Math.round(timeoutSec * 1000),
      poll_ms: Math.round(pollSec * 1000),
    });
    emit(
      printText,
      {
        ...projectBrowserOperatorStatus(waited.job),
        wait: {
          until: waited.until,
          reached: waited.reached,
          timed_out: waited.timed_out,
          reason: waited.reason,
        },
      },
      asJson
    );
    if (waited.timed_out) {
      throw new ScriptExitError(
        1,
        `wait timed out after ${timeoutSec}s; job ${jobId} is still ${waited.job.status}`
      );
    }
    return;
  }

  if (verb === 'brief') {
    const action = rest[0];
    if (action !== 'validate') fail(`unknown brief action '${action ?? ''}'`);
    const file = flagValue(rest, '--brief') ?? (rest[1]?.startsWith('--') ? undefined : rest[1]);
    if (!file) fail('brief validate requires <file.json> (or --brief <file.json>)');
    let brief: unknown;
    try {
      brief = readJson(file);
    } catch (error) {
      fail(`could not read brief: ${(error as Error).message}`);
    }
    try {
      const validated = validateBrowserOperatorBrief(brief);
      emit(
        printText,
        asJson
          ? { valid: true, brief: validated }
          : {
              valid: true,
              job_id: '(not submitted)',
              status: 'valid',
              goal: validated.goal,
              allowed_origins: validated.allowed_origins,
              active_role: 'browser',
              session_bound: false,
              credential_use_count: 0,
            },
        asJson
      );
    } catch (error) {
      if (asJson) {
        printText(
          `${JSON.stringify({ valid: false, error: (error as Error).message }, null, 2)}\n`
        );
      }
      throw new ScriptExitError(1, `brief invalid: ${(error as Error).message}`);
    }
    return;
  }

  if (verb === 'role') {
    const action = rest[0];
    const jobId = rest[1];
    if (!jobId || jobId.startsWith('--')) fail('role requires <job_id>');
    if (action === 'spawn') {
      const role = flagValue(rest, '--as');
      if (role !== 'login' && role !== 'checkout') fail('--as must be login|checkout');
      emit(
        printText,
        projectBrowserOperatorStatus(spawnBrowserOperatorRole({ job_id: jobId, role })),
        asJson
      );
      return;
    }
    if (action === 'release') {
      emit(
        printText,
        projectBrowserOperatorStatus(releaseBrowserOperatorRole({ job_id: jobId })),
        asJson
      );
      return;
    }
    fail(`unknown role action '${action ?? ''}'`);
  }

  if (verb === 'question') {
    const jobId = rest[0];
    const text = flagValue(rest, '--text');
    if (!jobId || jobId.startsWith('--')) fail('question requires <job_id>');
    if (!text) fail('question requires --text');
    emit(
      printText,
      projectBrowserOperatorStatus(askBrowserOperatorQuestion({ job_id: jobId, text })),
      asJson
    );
    return;
  }

  if (verb === 'answer') {
    const jobId = rest[0];
    const questionId = flagValue(rest, '--question');
    const text = flagValue(rest, '--text');
    if (!jobId || jobId.startsWith('--')) fail('answer requires <job_id>');
    if (!questionId) fail('answer requires --question <BOQ-...>');
    if (!text) fail('answer requires --text');
    emit(
      printText,
      projectBrowserOperatorStatus(
        answerBrowserOperatorQuestion({ job_id: jobId, question_id: questionId, answer: text })
      ),
      asJson
    );
    return;
  }

  if (verb === 'confirm') {
    const action = rest[0];
    const jobId = rest[1];
    if (!jobId || jobId.startsWith('--')) fail('confirm requires <job_id>');
    if (action === 'propose') {
      const stepRaw = flagValue(rest, '--step-json');
      const ttlSec = positiveNumberFlag(rest, '--ttl-sec');
      const proposed = proposeBrowserOperatorConfirm({
        job_id: jobId,
        content: parseJsonObject(flagValue(rest, '--content-json'), '--content-json'),
        summary: flagValue(rest, '--summary'),
        ...(stepRaw
          ? {
              step: parseJsonObject(stepRaw, '--step-json') as {
                op: string;
                [key: string]: unknown;
              },
            }
          : {}),
        ...(ttlSec ? { ttl_ms: Math.round(ttlSec * 1000) } : {}),
      });
      emit(
        printText,
        {
          ...projectBrowserOperatorStatus(proposed.job),
          content_hash: proposed.content_hash,
          approval_request_id: proposed.approval_request_id,
        },
        asJson
      );
      return;
    }
    if (action === 'apply') {
      const approval = flagValue(rest, '--approval');
      if (!approval) fail('confirm apply requires --approval <APR-...>');
      // BR-P2-03: optionally re-read the page and refuse when the approved
      // content is no longer on it. The verdict is computed first (async) and
      // enforced inside apply, so a mismatch leaves the confirm pending.
      const verified = hasFlag(rest, '--verify-snapshot')
        ? await verifyConfirmSnapshot(jobId, positiveNumberFlag(rest, '--timeout-sec'))
        : undefined;
      let applied: BrowserOperatorJob;
      try {
        applied = applyBrowserOperatorConfirm({
          job_id: jobId,
          approval_request_id: approval,
          ...(verified ? { verifyConfirm: () => verified } : {}),
        });
      } catch (error) {
        throw new ScriptExitError(1, (error as Error).message);
      }
      emit(
        printText,
        {
          ...projectBrowserOperatorStatus(applied),
          ...(verified ? { verify: verified } : {}),
        },
        asJson
      );
      return;
    }
    if (action === 'withdraw') {
      emit(
        printText,
        projectBrowserOperatorStatus(withdrawBrowserOperatorConfirm({ job_id: jobId })),
        asJson
      );
      return;
    }
    fail(`unknown confirm action '${action ?? ''}'`);
  }

  if (verb === 'handoff') {
    const action = rest[0];
    const jobId = rest[1];
    if (!jobId || jobId.startsWith('--')) fail('handoff requires <job_id>');
    if (action === 'request') {
      const reason = flagValue(rest, '--reason');
      const resumeCheck = flagValue(rest, '--resume-check');
      if (!reason || !resumeCheck) fail('handoff request requires --reason and --resume-check');
      const kindRaw = flagValue(rest, '--kind') ?? 'other';
      if (!(HANDOFF_KINDS as readonly string[]).includes(kindRaw)) {
        fail(`--kind must be ${HANDOFF_KINDS.join('|')}`);
      }
      const ttlSec = positiveNumberFlag(rest, '--ttl-sec');
      const requested = requestBrowserOperatorHumanActuation({
        job_id: jobId,
        reason,
        resume_check: resumeCheck,
        kind: kindRaw as HandoffKind,
        ...(ttlSec ? { ttl_ms: Math.round(ttlSec * 1000) } : {}),
      });
      const notified = notifyHandoffBestEffort(requested, {
        actor_id: resolveBrowserBridgeActor(),
      });
      emit(
        printText,
        { ...projectBrowserOperatorStatus(requested), side_panel_notified: notified },
        asJson
      );
      return;
    }
    if (action === 'resume') {
      const observation = flagValue(rest, '--observation');
      if (!observation) fail('handoff resume requires --observation');
      let verified: { ok: boolean; checked: boolean; detail: string } | undefined;
      if (rest.includes('--verify')) {
        verified = await verifyResumeSnapshot(jobId, positiveNumberFlag(rest, '--timeout-sec'));
        if (!verified.ok) {
          fail(`handoff resume --verify refused: ${verified.detail}`);
        }
      }
      const resumed = resumeBrowserOperatorHumanActuation({ job_id: jobId, observation });
      emit(
        printText,
        {
          ...projectBrowserOperatorStatus(resumed),
          next_action: `pnpm kyberion browser delegate run ${jobId} --json`,
          human_action: 'Human gate cleared; re-run drive to continue',
          ...(verified ? { verify: verified } : {}),
        },
        asJson
      );
      return;
    }
    if (action === 'await') {
      const untilTexts = (flagValue(rest, '--until-text') ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      const untilUrl = flagValue(rest, '--until-url')?.trim() || undefined;
      if (untilTexts.length === 0 && !untilUrl) {
        fail('handoff await requires --until-text and/or --until-url');
      }
      const timeoutSec = positiveNumberFlag(rest, '--timeout-sec') ?? 600;
      const pollSec = positiveNumberFlag(rest, '--poll-sec') ?? 5;
      if (timeoutSec > 600 || pollSec > 30) {
        fail('handoff await supports at most 600 seconds and a 30-second polling interval');
      }
      if (hasFlag(rest, '--allow-mfa')) fail('handoff await does not support --allow-mfa');
      const expected = requireObservableHandoff(jobId).binding;
      const checkHandoff = () => {
        const current = requireObservableHandoff(jobId);
        if (current.binding !== expected) fail('handoff await refused: the pause changed');
        return current.job;
      };
      const deadline = Date.now() + timeoutSec * 1000;
      let polls = 0;
      for (;;) {
        checkHandoff();
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        polls += 1;
        const fresh = await takeFreshSnapshot(
          jobId,
          'handoff-await',
          Math.min(30, remainingMs / 1000),
          1
        );
        const job = checkHandoff();
        if (Date.now() >= deadline) break;
        if (
          !('failure' in fresh) &&
          snapshotMatchesAwaitConditions(fresh.snapshot, untilTexts, untilUrl)
        ) {
          emit(
            printText,
            {
              ...projectBrowserOperatorStatus(job),
              human_action:
                'Page condition observed; review it and resume explicitly if appropriate',
              await: { matched: true, polls, resumed: false },
            },
            asJson
          );
          return;
        }
        const nextPollMs = Math.min(pollSec * 1000, deadline - Date.now());
        if (nextPollMs > 0) await new Promise((resolve) => setTimeout(resolve, nextPollMs));
      }
      emit(
        printText,
        {
          ...projectBrowserOperatorStatus(checkHandoff()),
          await: { matched: false, timed_out: true, polls, resumed: false },
        },
        asJson
      );
      throw new ScriptExitError(1, 'handoff await timed out; the job was not resumed');
    }
    fail(`unknown handoff action '${action ?? ''}'`);
  }

  if (verb === 'credential') {
    const action = rest[0];
    if (action === 'list') {
      const listTenant = flagValue(rest, '--tenant');
      emit(
        printText,
        {
          credentials: listBrowserSiteCredentials(listTenant ? { tenant_slug: listTenant } : {}),
        },
        asJson
      );
      return;
    }
    if (action === 'revoke') {
      const handle = rest[1];
      if (!handle || handle.startsWith('--')) fail('credential revoke requires <BCRD-...>');
      const revoked = revokeBrowserSiteCredential(handle);
      if (!revoked) fail(`credential ${handle} not found`);
      emit(printText, { handle_id: handle, revoked: true }, asJson);
      return;
    }
    if (action === 'register') {
      const origin = flagValue(rest, '--origin');
      const username = flagValue(rest, '--username');
      const passwordEnv = flagValue(rest, '--password-env');
      if (!origin || !username || !passwordEnv) {
        fail('credential register requires --origin --username --password-env');
      }
      const password = process.env[passwordEnv];
      if (!password) fail(`environment variable ${passwordEnv} is empty or unset`);
      const boundJob = flagValue(rest, '--job');
      const registerTenant =
        flagValue(rest, '--tenant') ?? (deps.tenantSlug ?? defaultTenantSlug)();
      const card = registerBrowserSiteCredential({
        origin,
        username,
        password,
        created_by: resolveBrowserBridgeActor(),
        ...(boundJob ? { bound_job_id: boundJob } : {}),
        ...(registerTenant ? { tenant_slug: registerTenant } : {}),
      });
      emit(printText, card, asJson);
      return;
    }
    if (action === 'allow') {
      const handle = rest[1];
      const allowJob = flagValue(rest, '--job');
      if (!handle || handle.startsWith('--')) fail('credential allow requires <BCRD-...>');
      if (!allowJob) fail('credential allow requires --job <BOD-...>');
      const allowTenant = flagValue(rest, '--tenant') ?? (deps.tenantSlug ?? defaultTenantSlug)();
      emit(
        printText,
        allowBrowserSiteCredentialForJob(handle, allowJob, resolveBrowserBridgeActor(), {
          ...(allowTenant ? { tenant_slug: allowTenant } : {}),
        }),
        asJson
      );
      return;
    }
    if (action === 'capture') {
      const origin = flagValue(rest, '--origin');
      const purpose = flagValue(rest, '--purpose');
      const usernameHint = flagValue(rest, '--username-hint');
      const jobId = flagValue(rest, '--job');
      const existingRequestId = flagValue(rest, '--request-id');
      const wait = hasFlag(rest, '--wait') || Boolean(existingRequestId);
      const timeoutRaw = flagValue(rest, '--timeout-sec');
      const timeoutSec = timeoutRaw ? Number(timeoutRaw) : 180;
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        fail('--timeout-sec must be a positive number');
      }
      const actor = resolveBrowserBridgeActor();
      let queuedId = existingRequestId;
      let queuedOrigin = origin;
      if (existingRequestId) {
        // Resume an already-queued capture — never enqueue a second dialog.
        if (!/^BBR-[0-9a-f-]{36}$/u.test(existingRequestId)) {
          fail('--request-id must be a BBR-… id');
        }
      } else {
        if (!origin) fail('credential capture requires --origin <url> (or --request-id to await)');
        const queued = withExecutionContext(
          'sovereign_concierge',
          () =>
            requestBrowserBridgeCredentialCapture({
              origin,
              purpose,
              username_hint: usernameHint,
              job_id: jobId,
              requested_by: { actor_id: actor },
            }),
          'sovereign'
        );
        queuedId = queued.request_id;
        queuedOrigin = (queued.payload as { origin?: string }).origin ?? origin;
        if (!wait) {
          emit(
            printText,
            {
              status: 'capture_pending',
              request_id: queued.request_id,
              origin: queuedOrigin,
              human_action:
                'Open the Kyberion Side Panel → 受信 tab and enter username/password in the capture form',
              agent_resume: `pnpm kyberion browser delegate credential capture --request-id ${queued.request_id} --wait --json`,
            },
            asJson
          );
          return;
        }
      }
      const finished = await withExecutionContextAsync(
        'sovereign_concierge',
        () =>
          awaitBrowserBridgeResponse(String(queuedId), {
            timeoutMs: Math.max(5_000, Math.min(600_000, Math.round(timeoutSec * 1000))),
          }),
        'sovereign'
      );
      if (finished.status !== 'completed') {
        fail(
          `credential capture ended ${finished.status}${
            finished.response?.error ? `: ${finished.response.error}` : ''
          }`
        );
      }
      const result = (finished.response?.result ?? {}) as Record<string, unknown>;
      const handleId = String(result.handle_id ?? '');
      const capturedJobId = String(result.job_id ?? jobId ?? '');
      const nextAction = capturedJobId
        ? `pnpm kyberion browser delegate role spawn ${capturedJobId} --as login && pnpm kyberion browser delegate credential use ${capturedJobId} --handle ${handleId} --username-ref <ref> --password-ref <ref> --json`
        : `pnpm kyberion browser delegate credential use <BOD-...> --handle ${handleId} --username-ref <ref> --password-ref <ref> --json`;
      emit(
        printText,
        {
          status: 'captured',
          request_id: finished.request_id,
          handle_id: handleId,
          origin: result.origin,
          username: result.username,
          ...(capturedJobId ? { job_id: capturedJobId } : {}),
          next_action: nextAction,
          human_action: 'Password sealed; spawn login role then credential use with snapshot refs',
        },
        asJson
      );
      return;
    }
    if (action === 'use') {
      const jobId = rest[1];
      const handle = flagValue(rest, '--handle');
      const usernameRef = flagValue(rest, '--username-ref');
      const passwordRef = flagValue(rest, '--password-ref');
      if (!jobId || jobId.startsWith('--')) fail('credential use requires <job_id>');
      if (!handle) fail('credential use requires --handle <BCRD-...>');
      if (!usernameRef) fail('credential use requires --username-ref <ref>');
      if (!passwordRef) fail('credential use requires --password-ref <ref>');
      const timeoutRaw = flagValue(rest, '--timeout-sec');
      const timeoutSec = timeoutRaw ? Number(timeoutRaw) : 60;
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        fail('--timeout-sec must be a positive number');
      }
      const timeoutMs = Math.max(5_000, Math.min(300_000, Math.round(timeoutSec * 1000)));
      const jobBefore = loadBrowserOperatorJob(jobId);
      if (!jobBefore?.session_id) fail(`job ${jobId} must be bound to a BCS session`);
      const adapters = deps.loginAdapters
        ? deps.loginAdapters(jobId, timeoutMs)
        : controlSessionLoginAdapters(jobBefore.session_id, jobId, timeoutMs);
      const useTenant = flagValue(rest, '--tenant') ?? (deps.tenantSlug ?? defaultTenantSlug)();
      const used = await useBrowserOperatorLoginCredential({
        job_id: jobId,
        handle_id: handle,
        ...(useTenant ? { tenant_slug: useTenant } : {}),
        onMaterial: async (material) => {
          await adapters.fill({ ref: usernameRef, label: 'username', value: material.username });
          await adapters.fill({ ref: passwordRef, label: 'password', value: material.password });
        },
      });
      emit(
        printText,
        {
          ...projectBrowserOperatorStatus(used.job),
          username: used.username,
          origin: used.origin,
          filled: true,
          username_ref: usernameRef,
          password_ref: passwordRef,
        },
        asJson
      );
      return;
    }
    fail(`unknown credential action '${action ?? ''}'`);
  }

  if (verb === 'login') {
    const action = rest[0];
    if (action !== 'run') fail(`unknown login action '${action ?? ''}'`);
    const jobId = rest[1];
    const handle = flagValue(rest, '--handle');
    const usernameRef = flagValue(rest, '--username-ref');
    const passwordRef = flagValue(rest, '--password-ref');
    const submitRef = flagValue(rest, '--submit-ref');
    if (!jobId || jobId.startsWith('--')) fail('login run requires <job_id>');
    if (!handle) fail('login run requires --handle <BCRD-...>');
    if (!usernameRef) fail('login run requires --username-ref <ref>');
    if (!passwordRef) fail('login run requires --password-ref <ref>');
    if (!submitRef) fail('login run requires --submit-ref <ref>');
    const timeoutSec = positiveNumberFlag(rest, '--timeout-sec') ?? 60;
    const timeoutMs = Math.max(5_000, Math.min(300_000, Math.round(timeoutSec * 1000)));
    const job = loadBrowserOperatorJob(jobId);
    if (!job?.session_id) fail(`job ${jobId} must be bound to a BCS session`);
    const loginTenant = flagValue(rest, '--tenant') ?? (deps.tenantSlug ?? defaultTenantSlug)();
    const result = await runBrowserOperatorLogin({
      job_id: jobId,
      handle_id: handle,
      ...(loginTenant ? { tenant_slug: loginTenant } : {}),
      username_ref: usernameRef,
      password_ref: passwordRef,
      submit_ref: submitRef,
      adapters: deps.loginAdapters
        ? deps.loginAdapters(jobId, timeoutMs)
        : controlSessionLoginAdapters(job.session_id, jobId, timeoutMs),
    });
    emit(
      printText,
      {
        ...projectBrowserOperatorStatus(result.job),
        username: result.username,
        origin: result.origin,
        filled: true,
        submitted: true,
        logged_in: result.logged_in,
        outcome: result.outcome,
        detail: result.detail,
        ...(result.outcome === 'captcha' || result.outcome === 'mfa'
          ? {
              human_action: `${result.detail}`,
              next_action: `pnpm kyberion browser delegate handoff request ${jobId} --kind ${result.outcome} --reason "<what is on screen>" --resume-check "<what clears it>" --json`,
            }
          : {}),
      },
      asJson
    );
    return;
  }

  if (verb === 'report') {
    const jobId = rest[0];
    const status = flagValue(rest, '--status');
    const summary = flagValue(rest, '--summary');
    if (!jobId || jobId.startsWith('--')) fail('report requires <job_id>');
    if (status !== 'done' && status !== 'blocked') fail('--status must be done|blocked');
    if (!summary) fail('report requires --summary');
    const fieldsRaw = flagValue(rest, '--fields-json');
    emit(
      printText,
      projectBrowserOperatorStatus(
        reportBrowserOperatorJob({
          job_id: jobId,
          status,
          summary,
          fields: fieldsRaw ? parseJsonObject(fieldsRaw, '--fields-json') : undefined,
          blocked_reason: flagValue(rest, '--blocked-reason'),
        })
      ),
      asJson
    );
    return;
  }

  if (verb === 'cancel') {
    const jobId = rest[0];
    if (!jobId || jobId.startsWith('--')) fail('cancel requires <job_id>');
    emit(
      printText,
      projectBrowserOperatorStatus(cancelBrowserOperatorJob({ job_id: jobId })),
      asJson
    );
    return;
  }

  fail(`unknown browser delegate verb '${verb}'`);
}
