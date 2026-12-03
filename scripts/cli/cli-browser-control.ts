/**
 * `pnpm kyberion browser control` — interactive, session-leased browser
 * control over the Chrome extension bridge (Claude-for-Chrome style).
 *
 *   open <url> [--label <t>] [--ceiling low|observe] [--no-wait] [--approval <id>]
 *                       Ask the operator for a session on the URL's origin,
 *                       then open a bound tab (waits for the approval by default).
 *                       `--approval <id>` resumes an existing session approval
 *                       — minting stays bound to the approved origin+ceiling
 *   sessions            List sessions and their status
 *   close <session>     Revoke a session
 *   tabs|tab <tab_id>|navigate <url>|snapshot|screenshot|click <ref>|
 *   fill <ref> <value>|select <ref> (--text <t>|--checked)|press <ref>|
 *   wait <ref>|extract <ref> [--secret <name>]|download <ref>|
 *   upload <ref> --file <path>|submit|delete|purchase|
 *   settings-change|credential-submit <ref>
 *                       Run one step in the active (or --session) session
 *   resume <approval_id>
 *                       Run the step its per-step approval was granted for
 *   doctor [--json]     Diagnose native-host / extension poll readiness for
 *                       THIS checkout (no long-running Kyberion daemon needed)
 *   host-retarget --extension-id <id>
 *                       Reinstall the native host so KYBERION_ROOT points at
 *                       this checkout (fixes the common dogfood root mismatch)
 *
 *     common: [--session <BCS-…>] [--mission <id>] [--timeout-sec N] [--json]
 *
 * Consent model: the session approval IS the consent for low-risk steps;
 * high-risk ops escalate to a per-step approval (resume after
 * `pnpm kyberion approvals --approve <id>`). Steps never carry arbitrary
 * JavaScript — the op vocabulary is fixed by the mailbox schema.
 */
import {
  approvalStatus,
  awaitStepResult,
  completeStepApproval,
  drainStepSecrets,
  endBrowserControlSession,
  enqueueSessionStep,
  loadPendingStep,
  mintSessionIfApproved,
  requestBrowserControlSession,
} from '@agent/shared-vision/browser-control-service';
import { listBrowserControlSessions } from '@agent/shared-vision/browser-control-sessions';
import {
  exportBrowserControlRecording,
  listExportedRecordings,
  loadExportedRecording,
  reviewExportedRecording,
} from '@agent/shared-vision/browser-control-recording';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import { safeExec, safeReadFile } from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import { runtimeStatePath } from '@agent/core/foundation/runtime-state-roots';
import path from 'node:path';
import {
  canonicalHttpOrigin,
  type BrowserBridgeControlStep,
} from '@agent/shared-vision/browser-bridge-mailbox';
import { ScriptExitError } from '../lib/harness.js';
import {
  diagnoseBrowserBridgeReadiness,
  formatBrowserBridgeReadinessHint,
} from '@agent/shared-vision/browser-bridge-readiness';
import { resolveBrowserBridgeActor } from './cli-browser-bridge.js';

export const BROWSER_CONTROL_USAGE = `Usage: pnpm kyberion browser control <verb> [options]

  open <url> [--label <text>] [--ceiling low|observe] [--no-wait] [--approval <id>]
  sessions | close <session>
  tabs | tab <tab_id> | navigate <url> | snapshot
                        tabs flags same-origin popups from this session;
                        tab explicitly selects a tab without extending the lease.
  click <ref> | fill <ref> <value> | select <ref> (--text <t>|--checked)
  press <ref> [--key <key>] | wait <ref> | extract <ref> [--secret <name>]
  screenshot | download <ref> | upload <ref> --file <path>
  submit <ref> | delete <ref> | purchase <ref>
  settings-change <ref> | credential-submit <ref>
  resume <approval_id>
  export <session> [--title <t>]
                        Compile completed session steps into a
                        browser-recording.v1 (review: pending) under the
                        recordings store
  recordings | recordings show <BCR-…>
                        List exported recordings / inspect one for review
  review <BCR-…> (--approve-all|--approve <ids>|--reject <ids>)
                        Record review decisions (operator judgment)
  promote <session>|promote --recording <BCR-…> [--id <procedure_id>]
          [--intent <csv>] [--approve-all]
                        Export (if session) then run the governed
                        promote-procedure path; needs an approved review
  doctor [--json]       Diagnose host/extension readiness for this checkout
  host-retarget --extension-id <chrome-extension-id>
                        Point the native host at this checkout's host.js
    common: [--session <BCS-…>] [--mission <id>] [--timeout-sec N] [--json]

  Page-touching ops (snapshot/screenshot/click/fill/extract/download/upload)
  need the per-origin grant once: Side Panel "connect this tab" on a tab of
  that origin. tabs|tab|navigate work without it.
  There is no Kyberion "bridge server" to start — Chrome launches the native
  host on demand; if steps stay pending, run \`doctor\` (root mismatch or a
  sleeping extension service worker are the usual causes).
  Decisions that need a human: from an agent CLI append --new-window to the
  printed approvals command — the OS opens a terminal for the person.`;

const STEP_OPS = new Set([
  'snapshot',
  'screenshot',
  'extract_text_ref',
  'list_tabs',
  'open_tab',
  'select_tab',
  'navigate',
  'click_ref',
  'click_if_present',
  'fill_ref',
  'select_ref',
  'press_ref',
  'wait_for_ref',
  'submit_form',
  'upload_file',
  'download_file',
  'delete',
  'purchase',
  'credential_submit',
  'settings_change',
]);

function fail(message: string): never {
  throw new ScriptExitError(1, `${message}\n\n${BROWSER_CONTROL_USAGE}`);
}

let stepCounter = 0;
function nextStepId(): string {
  stepCounter += 1;
  return `cli-${Date.now()}-${stepCounter}`;
}

interface ParsedArgs {
  positionals: string[];
  options: Record<string, string | boolean>;
}

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (['json', 'no-wait', 'checked', 'verbose', 'approve-all', 'help'].includes(name)) {
      options[name] = true;
    } else {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`--${name} needs a value`);
      options[name] = value;
      i += 1;
    }
  }
  return { positionals, options };
}

function str(options: Record<string, string | boolean>, key: string): string | undefined {
  const value = options[key];
  return typeof value === 'string' ? value : undefined;
}

function resolveSessionId(parsed: ParsedArgs): string {
  const explicit = str(parsed.options, 'session');
  if (explicit) return explicit;
  const active = listBrowserControlSessions()
    .filter((session) => session.status === 'active')
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (active.length === 0) {
    fail('no active browser-control session — run `browser control open <url>` first');
  }
  return active[0].session_id;
}

function actorOf(parsed: ParsedArgs): { actor_id: string; mission_id?: string } {
  return {
    actor_id: resolveBrowserBridgeActor(),
    ...(str(parsed.options, 'mission') ? { mission_id: str(parsed.options, 'mission') } : {}),
  };
}

function timeoutMs(parsed: ParsedArgs): number {
  const raw = str(parsed.options, 'timeout-sec');
  const seconds = Number(raw ?? '120');
  if (raw !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) {
    fail('--timeout-sec must be a positive number');
  }
  return Math.max(5_000, Math.min(300_000, Math.round(seconds * 1000)));
}

function buildStep(parsed: ParsedArgs): BrowserBridgeControlStep {
  const [verb, ...rest] = parsed.positionals;
  const step: BrowserBridgeControlStep = { step_id: nextStepId(), op: 'snapshot' };
  const need = (index: number, what: string): string => {
    const value = rest[index];
    if (!value) fail(`${verb} needs ${what}`);
    return value;
  };
  switch (verb) {
    case 'tabs':
      step.op = 'list_tabs';
      break;
    case 'tab':
      step.op = 'select_tab';
      step.tab_id = Number(need(0, '<tab_id>'));
      if (!Number.isInteger(step.tab_id)) fail('tab_id must be an integer (see `tabs`)');
      break;
    case 'navigate':
      step.op = 'navigate';
      step.url = need(0, '<url>');
      break;
    case 'snapshot':
      step.op = 'snapshot';
      break;
    case 'screenshot':
      step.op = 'screenshot';
      break;
    case 'click':
      step.op = 'click_ref';
      step.ref = need(0, '<ref>');
      break;
    case 'click-if-present':
      step.op = 'click_if_present';
      step.ref = need(0, '<ref>');
      break;
    case 'fill':
      step.op = 'fill_ref';
      step.ref = need(0, '<ref>');
      step.value = need(1, '<value>');
      break;
    case 'select':
      step.op = 'select_ref';
      step.ref = need(0, '<ref>');
      if (parsed.options.checked === true) step.checked = true;
      else step.text = str(parsed.options, 'text') ?? need(1, '--text <label> or --checked');
      break;
    case 'press':
      step.op = 'press_ref';
      step.ref = need(0, '<ref>');
      step.key = str(parsed.options, 'key') ?? 'Enter';
      break;
    case 'wait':
      step.op = 'wait_for_ref';
      step.ref = need(0, '<ref>');
      break;
    case 'extract':
      step.op = 'extract_text_ref';
      step.ref = need(0, '<ref>');
      step.secret_name = str(parsed.options, 'secret');
      break;
    case 'submit':
      step.op = 'submit_form';
      step.ref = need(0, '<ref>');
      break;
    case 'settings-change':
      step.op = 'settings_change';
      step.ref = need(0, '<ref>');
      break;
    case 'credential-submit':
      step.op = 'credential_submit';
      step.ref = need(0, '<ref>');
      break;
    case 'delete':
      step.op = 'delete';
      step.ref = need(0, '<ref>');
      break;
    case 'purchase':
      step.op = 'purchase';
      step.ref = need(0, '<ref>');
      break;
    case 'download':
      step.op = 'download_file';
      step.ref = need(0, '<ref>');
      break;
    case 'upload': {
      step.op = 'upload_file';
      step.ref = need(0, '<ref>');
      const filePath = str(parsed.options, 'file') ?? need(1, '--file <path>');
      const buffer = safeReadFile(filePath, { encoding: null, maxSizeMB: 1, label: 'upload' });
      const name = path.basename(filePath) || 'upload.bin';
      step.file = {
        name: name.slice(0, 120),
        mime: str(parsed.options, 'mime') ?? 'application/octet-stream',
        data_b64: Buffer.isBuffer(buffer) ? buffer.toString('base64') : buffer,
      };
      break;
    }
    default:
      fail(`unknown verb: ${verb}`);
  }
  if (!STEP_OPS.has(step.op)) fail(`unsupported op: ${step.op}`);
  const label = str(parsed.options, 'label');
  if (label) step.label = label;
  const role = str(parsed.options, 'role');
  if (role) step.role = role;
  const name = str(parsed.options, 'name');
  if (name) step.name = name;
  return step;
}

function printResult(out: unknown, json: boolean, print: (line: string) => void): void {
  if (json) {
    print(JSON.stringify(out, null, 2));
  } else {
    print(typeof out === 'string' ? out : JSON.stringify(out));
  }
}

/** Single unambiguous next-action shape for human approval gates. */
function approvalPendingPayload(input: {
  status?: 'approval_pending' | 'approval_required';
  approval_request_id: string;
  origin?: string;
  agent_resume: string;
}): Record<string, string> {
  const human_action = `pnpm kyberion approvals --approve ${input.approval_request_id} --new-window`;
  return {
    status: input.status ?? 'approval_pending',
    approval_request_id: input.approval_request_id,
    ...(input.origin ? { origin: input.origin } : {}),
    human_action,
    agent_resume: input.agent_resume,
    // Back-compat aliases (deprecated — prefer human_action / agent_resume)
    approve: human_action,
    then: input.agent_resume,
  };
}

function printApprovalPending(
  payload: Record<string, string>,
  json: boolean,
  print: (line: string) => void
): void {
  if (json) {
    printResult(payload, true, print);
    return;
  }
  print(`Human: ${payload.human_action}`);
  print(`Agent: ${payload.agent_resume}`);
}

async function waitForApproval(approvalRequestId: string, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const { status } = approvalStatus(approvalRequestId);
    if (status === 'approved') return;
    if (status !== 'pending') {
      fail(`approval ${approvalRequestId} is ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  fail(`timed out waiting for approval ${approvalRequestId}`);
}

async function deliverResult(
  sessionId: string,
  requestId: string,
  parsed: ParsedArgs,
  print: (line: string) => void
): Promise<void> {
  const record = await withExecutionContextAsync(
    'sovereign_concierge',
    () => awaitStepResult(sessionId, requestId, { timeoutMs: timeoutMs(parsed) }),
    'sovereign'
  );
  const json = parsed.options.json === true;
  if (record.status !== 'completed') {
    const readiness =
      record.status === 'pending' || record.status === 'delivered'
        ? diagnoseBrowserBridgeReadiness()
        : null;
    printResult(
      {
        status: record.status,
        error: record.response?.error,
        ...(readiness ? { readiness } : {}),
      },
      json,
      print
    );
    const hint = readiness ? `\n${formatBrowserBridgeReadinessHint(readiness)}` : '';
    throw new ScriptExitError(
      1,
      `step ${record.status}: ${record.response?.error ?? ''}${hint}`.trim()
    );
  }
  const secrets = drainStepSecrets(requestId);
  printResult(
    {
      status: 'completed',
      request_id: requestId,
      result: record.response?.result,
      ...(secrets ? { secrets } : {}),
    },
    json,
    print
  );
}

function runDoctor(parsed: ParsedArgs, print: (line: string) => void): void {
  // Heartbeat lives under the personal mailbox partition; read it with the same
  // sovereign concierge context used by control steps, or doctor always false-fails.
  const report = withExecutionContext(
    'sovereign_concierge',
    () => diagnoseBrowserBridgeReadiness(),
    'sovereign'
  );
  printResult(report, parsed.options.json === true, print);
  if (parsed.options.json !== true) {
    print(formatBrowserBridgeReadinessHint(report));
  }
  if (report.status === 'fail') {
    throw new ScriptExitError(1, `browser bridge not ready (${report.status})`);
  }
}

function runHostRetarget(parsed: ParsedArgs, print: (line: string) => void): void {
  const extensionId = str(parsed.options, 'extension-id');
  if (!extensionId || !/^[a-p]{32}$/u.test(extensionId)) {
    fail('host-retarget needs --extension-id <32-char id from chrome://extensions>');
  }
  const script = pathResolver.rootResolve('tools/adf-replay-extension/native-host/install.sh');
  const output = safeExec('bash', [script, extensionId], {
    cwd: pathResolver.rootDir(),
    timeoutMs: 60_000,
  });
  printResult(
    {
      status: 'retargeted',
      extension_id: extensionId,
      checkout_root: pathResolver.rootDir(),
      install_output: String(output).trim(),
      next: [
        'If the Native Messaging host manifest path/allowed_origins changed, fully quit and reopen Chrome.',
        'Open the Kyberion Side Panel so the service worker starts polling this checkout.',
        'Run `pnpm kyberion browser control doctor` — heartbeat should appear within ~1 minute.',
      ],
    },
    parsed.options.json === true,
    print
  );
}

export async function runBrowserControlCommand(
  args: string[],
  print: (line: string) => void
): Promise<void> {
  const parsed = parseArgs(args);
  const [verb] = parsed.positionals;
  if (!verb || parsed.options.help === true) fail('missing verb');
  const json = parsed.options.json === true;

  if (verb === 'open') {
    const url = parsed.positionals[1];
    const ceiling = str(parsed.options, 'ceiling') ?? 'low';
    if (ceiling !== 'low' && ceiling !== 'observe') fail('--ceiling must be low|observe');
    const actor = actorOf(parsed);

    let approval_request_id: string;
    let origin: string;
    let mintCeiling: 'observe' | 'low' = ceiling;
    const resumeApprovalId = str(parsed.options, 'approval');
    if (resumeApprovalId) {
      // Resume: the request already exists — recover the origin AND ceiling it
      // was granted for and verify the URL stays on it. Minting against a
      // different origin or a wider ceiling than approved is a consent bypass.
      const { status, record } = approvalStatus(resumeApprovalId);
      if (!record) fail(`approval ${resumeApprovalId} is ${status}`);
      const effects = record.justification?.requestedEffects ?? [];
      const effect = effects.find((entry) => entry.startsWith('browser-control:'));
      if (!effect) fail(`approval ${resumeApprovalId} is not a browser-control session request`);
      origin = effect.slice('browser-control:'.length);
      if (url && canonicalHttpOrigin(url) !== origin) {
        fail(`url origin does not match approval ${resumeApprovalId} (${origin})`);
      }
      // Ceiling marker is encoded for new requests; older records carry it in
      // the draft details text the approver saw. Unresolvable → refuse, never
      // guess-wider.
      const approvedCeiling =
        (effects
          .find((entry) => entry.startsWith('browser-control-ceiling:'))
          ?.slice('browser-control-ceiling:'.length) as 'observe' | 'low' | undefined) ??
        ((/Risk ceiling:\s*(observe|low)/.exec(record.details ?? '')?.[1] ?? null) as
          'observe' | 'low' | null);
      const RANK: Record<'observe' | 'low', number> = { observe: 0, low: 1 };
      if (!approvedCeiling || !(approvedCeiling in RANK)) {
        fail(
          `approval ${resumeApprovalId} does not record a valid ceiling — ` +
            `re-request with \`browser control open <url>\``
        );
      }
      if (str(parsed.options, 'ceiling') && RANK[ceiling] > RANK[approvedCeiling]) {
        fail(
          `--ceiling ${ceiling} exceeds the approved ceiling ${approvedCeiling} ` +
            `— re-request approval for a wider lease`
        );
      }
      // Narrower-than-approved is a legitimate self-restriction; default to the
      // approved ceiling so resuming never widens the granted lease.
      mintCeiling = RANK[ceiling] < RANK[approvedCeiling] ? ceiling : approvedCeiling;
      approval_request_id = resumeApprovalId;
      if (parsed.options['no-wait'] === true) {
        printApprovalPending(
          approvalPendingPayload({
            approval_request_id,
            origin,
            agent_resume: `pnpm kyberion browser control open ${url ?? origin} --approval ${approval_request_id}`,
          }),
          json,
          print
        );
        return;
      }
    } else {
      if (!url) fail('open needs <url>');
      const requested = requestBrowserControlSession({
        origin: url,
        risk_ceiling: ceiling,
        label: str(parsed.options, 'label'),
        actor,
      });
      approval_request_id = requested.approval_request_id;
      origin = requested.origin;
      if (parsed.options['no-wait'] === true) {
        printApprovalPending(
          approvalPendingPayload({
            approval_request_id,
            origin,
            agent_resume: `pnpm kyberion browser control open ${url} --approval ${approval_request_id}`,
          }),
          json,
          print
        );
        return;
      }
    }
    printApprovalPending(
      approvalPendingPayload({
        approval_request_id,
        origin,
        agent_resume: `pnpm kyberion browser control open ${url ?? origin} --approval ${approval_request_id}`,
      }),
      json,
      print
    );
    await waitForApproval(approval_request_id, timeoutMs(parsed));
    const minted = mintSessionIfApproved(approval_request_id, {
      origin,
      risk_ceiling: mintCeiling,
      label: str(parsed.options, 'label'),
      actor,
    });
    if (!minted.session) fail(`session not minted (approval ${minted.status})`);
    print(`session ${minted.session.session_id} active on ${minted.session.origin}`);
    const queued = withExecutionContext(
      'sovereign_concierge',
      () =>
        enqueueSessionStep({
          session_id: minted.session.session_id,
          step: { step_id: nextStepId(), op: 'open_tab', url: url ?? origin },
          actor,
        }),
      'sovereign'
    );
    if (queued.status !== 'queued') fail(`open_tab denied: ${JSON.stringify(queued)}`);
    await deliverResult(minted.session.session_id, queued.request_id, parsed, print);
    return;
  }

  if (verb === 'sessions') {
    printResult(
      listBrowserControlSessions().map(({ approved_step_hashes: _h, ...session }) => session),
      true,
      print
    );
    return;
  }

  if (verb === 'close') {
    const sessionId = parsed.positionals[1] ?? str(parsed.options, 'session');
    if (!sessionId) fail('close needs <session>');
    let session: ReturnType<typeof endBrowserControlSession> = null;
    try {
      session = endBrowserControlSession(sessionId);
    } catch {
      session = null;
    }
    if (!session) fail(`session ${sessionId} not found`);
    printResult({ status: 'revoked', session_id: session.session_id }, json, print);
    return;
  }

  if (verb === 'doctor') {
    runDoctor(parsed, print);
    return;
  }

  if (verb === 'host-retarget') {
    runHostRetarget(parsed, print);
    return;
  }

  if (verb === 'resume') {
    const approvalId = parsed.positionals[1];
    if (!approvalId) fail('resume needs <approval_id>');
    let pending: ReturnType<typeof loadPendingStep> = null;
    try {
      pending = loadPendingStep(approvalId);
    } catch {
      pending = null;
    }
    if (!pending) fail(`no pending step for approval ${approvalId}`);
    const actor = actorOf(parsed);
    const queued = withExecutionContext(
      'sovereign_concierge',
      () =>
        completeStepApproval({
          session_id: pending.session_id,
          step: pending.step as BrowserBridgeControlStep,
          approval_request_id: approvalId,
          actor,
        }),
      'sovereign'
    );
    if (queued.status !== 'queued') fail(`resume denied: ${JSON.stringify(queued)}`);
    await deliverResult(pending.session_id, queued.request_id, parsed, print);
    return;
  }

  if (verb === 'export') {
    const sessionId = parsed.positionals[1] ?? str(parsed.options, 'session');
    if (!sessionId) fail('export needs <session>');
    const out = exportBrowserControlRecording({
      session_id: sessionId,
      title: str(parsed.options, 'title'),
    });
    if (out.status === 'error') fail(out.reason);
    printResult(
      {
        ...out,
        next:
          `review the actions (browser control recordings show ${out.recording_id}), ` +
          `then: browser control review ${out.recording_id} --approve-all | --approve <ids>`,
      },
      json,
      print
    );
    return;
  }

  if (verb === 'recordings') {
    const sub = parsed.positionals[1];
    if (sub === 'show') {
      const id = parsed.positionals[2];
      if (!id) fail('recordings show needs <BCR-…>');
      const recording = loadExportedRecording(id);
      if (!recording) fail(`recording ${id} not found in the recordings store`);
      printResult(
        {
          recording_id: recording.recording_id,
          origin: recording.tab.origin,
          title: recording.tab.title,
          review: recording.review,
          actions: recording.actions,
        },
        true,
        print
      );
      return;
    }
    printResult(listExportedRecordings(), true, print);
    return;
  }

  if (verb === 'review') {
    const id = parsed.positionals[1];
    if (!id) fail('review needs <BCR-…>');
    const csv = (key: string): string[] | undefined =>
      str(parsed.options, key)
        ?.split(',')
        .map((value) => value.trim())
        .filter(Boolean);
    if (
      parsed.options['approve-all'] !== true &&
      !csv('approve')?.length &&
      !csv('reject')?.length
    ) {
      fail('review needs --approve-all, --approve <ids>, or --reject <ids>');
    }
    const out = reviewExportedRecording({
      recording_id: id,
      approve_all: parsed.options['approve-all'] === true,
      approve: csv('approve'),
      reject: csv('reject'),
    });
    if (out.status === 'error') fail(out.reason);
    printResult(
      {
        ...out,
        recording_id: id,
        ...(out.review_status === 'approved'
          ? { next: `browser control promote --recording ${id}` }
          : {}),
      },
      json,
      print
    );
    return;
  }

  if (verb === 'promote') {
    let recordingId = str(parsed.options, 'recording');
    let recording = recordingId ? loadExportedRecording(recordingId) : null;
    if (recordingId && !recording) {
      fail(`recording ${recordingId} not found in the recordings store`);
    }
    const sessionId = parsed.positionals[1] ?? str(parsed.options, 'session');
    if (!recording) {
      if (!sessionId) fail('promote needs <session> or --recording <BCR-…>');
      const exported = exportBrowserControlRecording({
        session_id: sessionId,
        title: str(parsed.options, 'title'),
      });
      if (exported.status === 'error') fail(exported.reason);
      recordingId = exported.recording_id;
      recording = loadExportedRecording(recordingId);
      print(`exported ${recordingId} (${exported.action_count} actions) from ${sessionId}`);
    }
    if (parsed.options['approve-all'] === true) {
      const reviewed = reviewExportedRecording({ recording_id: recordingId!, approve_all: true });
      if (reviewed.status === 'error') fail(reviewed.reason);
      recording = loadExportedRecording(recordingId!);
    }
    if (recording?.review?.status !== 'approved') {
      fail(
        `recording ${recordingId} review is "${recording?.review?.status ?? 'none'}" — ` +
          `run \`browser control review ${recordingId} --approve-all\` (or --approve <ids>) first`
      );
    }
    let host: string;
    try {
      host = new URL(recording.tab.origin).hostname;
    } catch {
      fail(`recording ${recordingId} origin is not a valid URL`);
    }
    const procedureId =
      str(parsed.options, 'id') ??
      host
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
    const intents = str(parsed.options, 'intent')
      ?.split(',')
      .map((value) => value.trim())
      .filter(Boolean) ?? [recording.tab.title];
    const args = [
      '--import',
      './scripts/ts-loader.mjs',
      'scripts/promote/promote_procedure.ts',
      '--recording',
      `${runtimeStatePath('browser.recordingsStore').physicalPath}/${recordingId}.json`,
      '--procedure-id',
      procedureId,
      '--intent-phrases',
      JSON.stringify(intents),
    ];
    // promote_procedure reads MISSION_ID itself — only forward an explicit flag.
    const missionId = str(parsed.options, 'mission');
    if (missionId) args.push('--mission-id', missionId);
    const output = safeExec('node', args, { cwd: pathResolver.rootDir(), timeoutMs: 120_000 });
    if (output.trim()) print(output.trim());
    printResult(
      { status: 'promoted', procedure_id: procedureId, recording_id: recordingId },
      json,
      print
    );
    return;
  }

  // Step verbs — need a live session.
  const sessionId = resolveSessionId(parsed);
  const step = buildStep(parsed);
  const actor = actorOf(parsed);
  const outcome = withExecutionContext(
    'sovereign_concierge',
    () => enqueueSessionStep({ session_id: sessionId, step, actor }),
    'sovereign'
  );
  if (outcome.status === 'approval_required') {
    printApprovalPending(
      approvalPendingPayload({
        status: 'approval_required',
        approval_request_id: outcome.approval_request_id!,
        agent_resume: `pnpm kyberion browser control resume ${outcome.approval_request_id}`,
      }),
      json,
      print
    );
    return;
  }
  if (outcome.status === 'denied') {
    fail(`step denied: ${outcome.reason}`);
  }
  await deliverResult(sessionId, outcome.request_id, parsed, print);
}
