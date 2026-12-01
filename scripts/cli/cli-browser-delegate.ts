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
  bindBrowserOperatorSession,
  cancelBrowserOperatorJob,
  createLoginAwareDrivePolicy,
  createObserveDrivePolicy,
  listBrowserOperatorJobs,
  loadBrowserOperatorJob,
  projectBrowserOperatorStatus,
  proposeBrowserOperatorConfirm,
  releaseBrowserOperatorRole,
  reportBrowserOperatorJob,
  requestBrowserOperatorHumanActuation,
  resumeBrowserOperatorHumanActuation,
  buildBrowserOperatorHandoffResumeCommand,
  BROWSER_OPERATOR_MFA_RESUME_CHECK,
  runBrowserOperatorDrive,
  spawnBrowserOperatorRole,
  submitBrowserOperatorJob,
  useBrowserOperatorLoginCredential,
} from '@agent/shared-vision/browser-operator-delegation';
import { registerBrowserSiteCredential } from '@agent/shared-vision/browser-site-credentials';
import {
  awaitBrowserBridgeResponse,
  requestBrowserBridgeCredentialCapture,
  requestBrowserBridgeHandoffNotify,
} from '@agent/shared-vision/browser-bridge-mailbox';
import { awaitStepResult, enqueueSessionStep } from '@agent/shared-vision/browser-control-service';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';

export const BROWSER_DELEGATE_USAGE = `Usage: pnpm kyberion browser delegate <verb> [options]

  submit --brief <file.json> [--mission <id>] [--json]
  status [<job_id>|--list] [--json]
  bind <job_id> --session <BCS-...> [--json]
  role spawn <job_id> --as login|checkout [--json]
  role release <job_id> [--json]
  question <job_id> --text <text> [--json]
  answer <job_id> --question <BOQ-...> --text <text> [--json]
  confirm propose <job_id> --content-json <json> [--summary <text>] [--json]
  confirm apply <job_id> --approval <APR-...> [--json]
  handoff request <job_id> --reason <text> --resume-check <text> [--json]
  handoff resume <job_id> --observation <text> [--json]
  credential register --origin <url> --username <u> --password-env <ENV> [--json]
  credential capture --origin <url> [--purpose <text>] [--username-hint <u>]
         [--job <BOD-...>] [--wait] [--request-id <BBR-...>] [--timeout-sec N] [--json]
         Muse-style Side Panel dialog → sealed BCRD (password never in chat).
  credential use <job_id> --handle <BCRD-...>
         --username-ref <ref> --password-ref <ref> [--timeout-sec N] [--json]
         Login-role sealed fill via fill-secret side-channel (not mailbox JSON).
  report <job_id> --status done|blocked --summary <text>
         [--fields-json <json>] [--blocked-reason <text>] [--json]
  run <job_id> [--session BCS-...] [--max-steps N] [--timeout-sec N]
         [--policy login-aware|observe] [--json]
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
      `confirm: hash=${confirm.content_hash} approval=${confirm.approval_request_id} applied=${confirm.applied}`
    );
  }
  if (record.human_actuation && typeof record.human_actuation === 'object') {
    const handoff = record.human_actuation as Record<string, unknown>;
    lines.push(
      `handoff: ${handoff.reason} (resume_check=${handoff.resume_check}, resumed=${handoff.resumed})`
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
  if (record.filled === true) {
    lines.push(
      `credential_fill: username=${record.username} origin=${record.origin} (password not shown)`
    );
  }
  if (record.content_hash) {
    lines.push(`content_hash: ${record.content_hash}`);
    lines.push(`approval_request_id: ${record.approval_request_id}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runBrowserDelegateCommand(
  args: string[],
  printText: (text: string) => void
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
    const maxStepsRaw = flagValue(rest, '--max-steps');
    const maxSteps = maxStepsRaw ? Number(maxStepsRaw) : undefined;
    if (maxStepsRaw && (!Number.isFinite(maxSteps) || (maxSteps as number) <= 0)) {
      fail('--max-steps must be a positive number');
    }
    const timeoutRaw = flagValue(rest, '--timeout-sec');
    const timeoutSec = timeoutRaw ? Number(timeoutRaw) : 120;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      fail('--timeout-sec must be a positive number');
    }
    const policyName = flagValue(rest, '--policy') ?? 'login-aware';
    if (policyName !== 'login-aware' && policyName !== 'observe') {
      fail('--policy must be login-aware|observe');
    }
    const decideNext =
      policyName === 'observe'
        ? createObserveDrivePolicy({ max_steps: maxSteps })
        : createLoginAwareDrivePolicy({ max_steps: maxSteps });
    const actor = { actor_id: resolveBrowserBridgeActor() };
    const drive = await runBrowserOperatorDrive({
      job_id: jobId,
      max_steps: maxSteps,
      adapters: {
        decideNext,
        enqueueStep: async ({ session_id, step }) =>
          withExecutionContext(
            'sovereign_concierge',
            () => enqueueSessionStep({ session_id, step, actor }),
            'sovereign'
          ),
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
    const agentResume =
      drive.paused?.agent_resume ??
      (resumeObservation
        ? buildBrowserOperatorHandoffResumeCommand(jobId, resumeObservation)
        : buildBrowserOperatorHandoffResumeCommand(jobId, '<resume_check evidence>'));
    if (
      drive.status === 'awaiting_human_actuation' &&
      (drive.paused?.pause_kind === 'mfa_in_progress' ||
        drive.paused?.pause_kind === 'need_host_permission')
    ) {
      try {
        withExecutionContext(
          'sovereign_concierge',
          () =>
            requestBrowserBridgeHandoffNotify({
              title:
                drive.paused?.pause_kind === 'mfa_in_progress'
                  ? 'パスキー／MFA の完了待ち'
                  : 'サイト接続の許可待ち',
              body:
                drive.paused?.detail_ja ??
                drive.paused?.detail ??
                'Human actuation required before drive can continue.',
              resume_command: agentResume,
              requested_by: actor,
            }),
          'sovereign'
        );
      } catch {
        // Side Panel notify is best-effort; CLI still returns agent_resume.
      }
    }
    const payload = {
      ...projectBrowserOperatorStatus(drive.job),
      drive: {
        steps_run: drive.steps_run,
        summary: drive.summary,
        paused: drive.paused,
        last_result_status: drive.last_result?.status,
        ...(drive.paused
          ? {
              human_action: drive.paused.detail_ja ?? drive.paused.detail,
              agent_resume: agentResume,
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
      const proposed = proposeBrowserOperatorConfirm({
        job_id: jobId,
        content: parseJsonObject(flagValue(rest, '--content-json'), '--content-json'),
        summary: flagValue(rest, '--summary'),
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
      emit(
        printText,
        projectBrowserOperatorStatus(
          applyBrowserOperatorConfirm({ job_id: jobId, approval_request_id: approval })
        ),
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
      emit(
        printText,
        projectBrowserOperatorStatus(
          requestBrowserOperatorHumanActuation({
            job_id: jobId,
            reason,
            resume_check: resumeCheck,
          })
        ),
        asJson
      );
      return;
    }
    if (action === 'resume') {
      const observation = flagValue(rest, '--observation');
      if (!observation) fail('handoff resume requires --observation');
      const resumed = resumeBrowserOperatorHumanActuation({ job_id: jobId, observation });
      emit(
        printText,
        {
          ...projectBrowserOperatorStatus(resumed),
          next_action: `pnpm kyberion browser delegate run ${jobId} --json`,
          human_action: 'Human gate cleared; re-run drive to continue',
        },
        asJson
      );
      return;
    }
    fail(`unknown handoff action '${action ?? ''}'`);
  }

  if (verb === 'credential') {
    const action = rest[0];
    if (action === 'register') {
      const origin = flagValue(rest, '--origin');
      const username = flagValue(rest, '--username');
      const passwordEnv = flagValue(rest, '--password-env');
      if (!origin || !username || !passwordEnv) {
        fail('credential register requires --origin --username --password-env');
      }
      const password = process.env[passwordEnv];
      if (!password) fail(`environment variable ${passwordEnv} is empty or unset`);
      const card = registerBrowserSiteCredential({
        origin,
        username,
        password,
        created_by: resolveBrowserBridgeActor(),
      });
      emit(printText, card, asJson);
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
      const actor = { actor_id: resolveBrowserBridgeActor() };
      const jobBefore = loadBrowserOperatorJob(jobId);
      if (!jobBefore?.session_id) fail(`job ${jobId} must be bound to a BCS session`);
      const sessionId = jobBefore.session_id;
      const used = await useBrowserOperatorLoginCredential({
        job_id: jobId,
        handle_id: handle,
        onMaterial: async (material) => {
          const fills: Array<{ ref: string; value: string; label: string }> = [
            { ref: usernameRef, value: material.username, label: 'username' },
            { ref: passwordRef, value: material.password, label: 'password' },
          ];
          for (const [index, fill] of fills.entries()) {
            const queued = withExecutionContext(
              'sovereign_concierge',
              () =>
                enqueueSessionStep({
                  session_id: sessionId,
                  step: {
                    step_id: `cred-fill-${fill.label}-${index + 1}`,
                    op: 'fill_ref',
                    ref: fill.ref,
                    label: fill.label,
                    value_secret: true,
                  },
                  // Password/username never enter mailbox JSON — fill-secret side-channel only.
                  fill_secret: fill.value,
                  actor,
                }),
              'sovereign'
            );
            if (queued.status === 'approval_required') {
              throw new ScriptExitError(
                1,
                `credential fill ${fill.label} needs approval ${queued.approval_request_id}`
              );
            }
            if (queued.status !== 'queued') {
              const detail = queued.status === 'denied' ? queued.reason : 'enqueue rejected';
              throw new ScriptExitError(
                1,
                `credential fill ${fill.label} enqueue failed: ${detail}`
              );
            }
            const record = await withExecutionContextAsync(
              'sovereign_concierge',
              () => awaitStepResult(sessionId, queued.request_id, { timeoutMs }),
              'sovereign'
            );
            if (record.status !== 'completed') {
              throw new ScriptExitError(
                1,
                `credential fill ${fill.label} ended ${record.status}: ${record.response?.error ?? ''}`
              );
            }
          }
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
