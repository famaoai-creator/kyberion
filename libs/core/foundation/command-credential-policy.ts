/**
 * Declarative per-verb credential requirements for command bootstrap.
 *
 * The bootstrap gate must key on `verb requirement × binding presence`, not
 * `tenant scope × bootstrap`: a persisted tenant scope is ambient context, not
 * a demand for credentials. Verbs declare how they relate to tenant
 * credentials and model backends:
 *
 * - `'none'`: never consumes tenant credentials or a model. Bootstrap is
 *   skipped entirely (also keeps per-spawn probes cheap).
 * - `'degrading'`: may use a model/backend when one is bound, but must complete
 *   without one. Under `binding_required` the bootstrap leaves the
 *   deterministic stub chain in place instead of throwing; point-of-use
 *   credential checks remain fail-closed.
 * - `'required'`: consumes tenant credentials or a real model backend. Under
 *   `binding_required` the bootstrap fails closed at install time.
 *
 * Unclassified verbs default to `'required'`: unknown actions fail safe toward
 * binding — delegation must never silently fall back to the stub.
 */
import {
  setSubjectAxisBridge,
  type AuthorizationDetail,
  type SubjectAxisEntry,
} from './authorization-registry.js';

export type CredentialRequirement = 'none' | 'degrading' | 'required';

/**
 * mission_controller action → requirement. Journal/state/view verbs that never
 * invoke a model are 'none'. `memory-promote`/`memory-promote-pending` reach a
 * reasoning backend only for the optional contradiction check and already
 * degrade on the stub backend, so they are 'degrading'. Dispatch verbs are not
 * listed: their bootstrap variant (`prepareReasoningExecutionHost`) binds
 * credentials only after a WorkItem claim and is handled separately.
 */
const MISSION_ACTION_REQUIREMENTS: Readonly<Record<string, CredentialRequirement>> = {
  help: 'none',
  // Persist/activate agreed intent; execution and delegation occur later.
  create: 'none',
  start: 'none',
  kickoff: 'none',
  'record-task': 'none',
  'record-evidence': 'none',
  // Offline source checkout for a private task — deterministic git work only.
  'prepare-source-workspace': 'none',
  // Registers an already performed review; it does not run model inference.
  'review-task': 'none',
  // Publishes an existing evidence file as a scoped artifact; no model call.
  'publish-artifact': 'none',
  // Project link / ledger reconciliation: deterministic state writes. Left
  // unlisted they fell through to 'required' and could not run under a tenant
  // scope without a task binding (the link step of a project-bound delivery).
  'reassign-project': 'none',
  'sync-project-ledger': 'none',
  // Reassignment needs the mission paused first, so its pause/resume bracket
  // must run under the same tenant scope: state moves only, no model call.
  pause: 'none',
  resume: 'none',
  // Journal/state-only verbs: they never delegate to a reasoning backend.
  triage: 'none',
  'scope-approve': 'none',
  // Owner lifecycle verbs: deterministic gates + governed audit writes. The
  // distill LLM path shells out to egress-attested provider profiles, never the
  // in-process backend chain. None of them consume tenant task credentials.
  verify: 'none',
  distill: 'none',
  finish: 'none',
  // Terminal lifecycle moves (status → failed, tree → active/archive/): governed
  // state/file operations with no model call. Left unlisted they fell through to
  // 'required' and could not be run under a tenant scope without a task binding.
  cancel: 'none',
  archive: 'none',
  // Thin alias of verify for operator review flows — same code path.
  'review-worker-output': 'none',
  'reconcile-revert': 'none',
  // Read-only views over mission/organization/outbox/memory state.
  list: 'none',
  status: 'none',
  outbox: 'none',
  suggestions: 'none',
  hygiene: 'none',
  'organization-catalogs': 'none',
  'organization-profiles': 'none',
  'organization-profile': 'none',
  'organization-discovery': 'none',
  'memory-queue': 'none',
  'memory-review': 'none',
  // Deterministic queue/audit mutations; they never invoke a model.
  'memory-approve': 'none',
  'memory-reject': 'none',
  // Optional LLM contradiction check over similar knowledge; the workflow
  // already completes on the stub backend when no model is bound.
  'memory-promote': 'degrading',
  'memory-promote-pending': 'degrading',
};

export function missionActionCredentialRequirement(
  action: string | undefined
): CredentialRequirement {
  return (action && MISSION_ACTION_REQUIREMENTS[action]) || 'required';
}

/**
 * kyberion CLI readiness observations never need the reasoning bootstrap: their
 * probes only observe host binaries/state. `list` (including `--check`) and the
 * pure status subcommands stay 'none'; a noun with no subcommand or `help` is
 * also 'none' (discovery view). Real connection verbs keep 'required'.
 */
const CLI_READINESS_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  calendar: new Set(['status']),
  email: new Set(['status', 'latest-draft']),
  // `system ops` is a vocabulary listing; real ops run in the actuator
  // subprocess with its own bootstrap, so `system <op>` stays 'required'.
  system: new Set(['ops']),
};

const CLI_NONE_COMMANDS: ReadonlySet<string> = new Set(['list', 'ops']);

export function cliCommandCredentialRequirement(input: {
  command: string;
  subcommand?: string;
}): CredentialRequirement {
  const { command, subcommand } = input;
  if (CLI_NONE_COMMANDS.has(command)) return 'none';
  if (command === 'task' && subcommand === 'scenario') return 'none';
  const readiness = CLI_READINESS_SUBCOMMANDS[command];
  if (
    readiness &&
    (subcommand === undefined || subcommand === 'help' || readiness.has(subcommand))
  ) {
    return 'none';
  }
  return 'required';
}

// ─── Unified authorization surface (verb axis) ───────────────────────────────
// Registers the verb axis of authorization-registry.ts so `verb:mission:<a>`
// and `verb:cli:<cmd>[:<sub>]` resolve through the same subjectAuthorization
// lookup as operation/intent/capability subjects. `'none'` verbs are local
// and free; `degrading`/`required` need a task credential binding — the
// requirement itself stays available in `detail`.

function verbAxisEntry(requirement: CredentialRequirement): SubjectAxisEntry {
  const detail: AuthorizationDetail = { kind: 'credential-requirement', requirement };
  return requirement === 'none'
    ? { effectClass: 'local_only', authority: { kind: 'free' }, detail }
    : {
        effectClass: 'credential_use',
        authority: { kind: 'binding', scope: 'task' },
        detail,
      };
}

setSubjectAxisBridge('verb', {
  source: 'code',
  resolve(id) {
    if (id.startsWith('mission:')) {
      const requirement = MISSION_ACTION_REQUIREMENTS[id.slice('mission:'.length)];
      return requirement ? verbAxisEntry(requirement) : undefined;
    }
    if (id.startsWith('cli:')) {
      const [command, subcommand] = id.slice('cli:'.length).split(':');
      if (!command) return undefined;
      // The resolver's 'required' default is itself the reviewed posture, so
      // every cli subject resolves declared.
      return verbAxisEntry(cliCommandCredentialRequirement({ command, subcommand }));
    }
    return undefined;
  },
  keys() {
    return [
      ...Object.keys(MISSION_ACTION_REQUIREMENTS).map((a) => `mission:${a}`),
      ...[...CLI_NONE_COMMANDS].map((c) => `cli:${c}`),
      ...Object.entries(CLI_READINESS_SUBCOMMANDS).flatMap(([command, subs]) => [
        `cli:${command}`,
        ...[...subs].map((sub) => `cli:${command}:${sub}`),
      ]),
      'cli:task:scenario',
    ];
  },
});
