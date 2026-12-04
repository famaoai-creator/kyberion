import {
  archiveManagedProject,
  bootstrapManagedProject,
  previewManagedProjectCreation,
  createManagedProject,
  createManagedProjectTrack,
  ensureProjectOsScaffold,
  getProjectManagementView,
  listManagedProjects,
  projectStatusAfterRestore,
  reconcileProjectOperationalState,
  restoreManagedProject,
  submitProjectDeliverable,
  updateManagedProjectTrack,
  updateManagedProject,
} from '@agent/core/project/project-management';
import {
  loadProjectTrackRecord,
  type ProjectTrackRecord,
} from '@agent/core/project/project-track-registry';
import { currentScope } from '@agent/core/scope-context';
import {
  loadProjectRecord,
  parseProjectDeliverableCommitments,
  type ProjectRecord,
} from '@agent/core/project/project-registry';
import { completedGuidanceFeedback } from './setup/setup-ask-preferences.js';
import { formatCompletedGuidanceFeedback } from './setup/setup-ask-output.js';
import { parseSafeJsonInput, parseSafeJsonObjectInput } from '@agent/core/foundation/safe-json';
import { resolveTaskDeliverable } from './mission-alignment-gate/task-deliverable.js';
import { assessAlignmentDecision } from './mission/mission_alignment_decision.js';
import { defineScript, isDirectScript, ScriptExitError } from './lib/harness.js';

type ProjectTier = 'personal' | 'confidential' | 'public';
type ProjectStatus = 'draft' | 'active' | 'paused' | 'archived';
type Print = (value: unknown) => void;

let activePrint: Print = () => undefined;

function printOutput(value: unknown): void {
  activePrint(value);
}

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

function validateOptions(argv: string[], options: string[], flags = ['--json']): void {
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    if (flags.includes(token)) continue;
    if (!options.includes(token)) throw usageError(`Unknown option: ${token}`);
    if (!argv[index + 1] || argv[index + 1].startsWith('--'))
      throw usageError(`${token} requires a value`);
    index++;
  }
}

/** Option hints for required flags whose value shape is not obvious from the name. */
const REQUIRED_OPTION_HINTS: Record<string, string> = {
  '--project-id': 'managed project ids use PRJ-<UPPER_SNAKE_OR_DASH_ID>, e.g. PRJ-ORDER-PORTAL',
  '--plan':
    'a JSON object, e.g. \'{"start_date":"2026-12-04","end_date":"2026-12-31","milestones":[],"budget":{"currency":"JPY","amount_minor":0},"resources":{"member_ids":[],"nhi_ids":[],"max_parallel":1}}\'',
};

/** A caller mistake: invalid_input, not an internal error. */
function usageError(message: string): ScriptExitError {
  return new ScriptExitError(1, message, false, undefined, {
    code: 'INVALID_INPUT',
    category: 'invalid_input',
    retryable: false,
  });
}

function requiredOption(argv: string[], name: string): string {
  const value = optionValue(argv, name);
  if (!value) {
    const hint = REQUIRED_OPTION_HINTS[name];
    throw usageError(`${name} is required${hint ? ` — ${hint}` : ''}`);
  }
  return value;
}

function csvOption(argv: string[], name: string): string[] | undefined {
  const value = optionValue(argv, name);
  if (!value) return undefined;
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function parseProjectMetadata(raw: string | undefined): Record<string, unknown> | undefined {
  return raw ? parseSafeJsonObjectInput(raw, '--metadata') : undefined;
}

function parseProjectPlan(raw: string | undefined): ProjectRecord['plan'] {
  if (raw === undefined) return undefined;
  const plan = parseSafeJsonObjectInput(raw, '--plan');
  if (!plan) throw new Error('--plan must be a JSON object');
  return plan as unknown as ProjectRecord['plan'];
}

function jsonOutput(value: unknown): void {
  printOutput(JSON.stringify(value, null, 2));
}

function printProjectList(): void {
  for (const view of listManagedProjects()) {
    const { project } = view;
    printOutput(
      `${project.project_id}\t${project.status}\t${project.tier}\t${project.name}\ttasks=${view.lineage.tasks.length}\tmissions=${view.missions.length}\ttask_sessions=${view.task_sessions.length}`
    );
  }
}

function printHelp(): void {
  printOutput(
    [
      'Project controller',
      '  delivery-budget <project-id> --tenant-slug <tenant> --organization-id <organization>',
      '  settle-delivery-budget <project-id> --tenant-slug <tenant> --organization-id <organization> --file <receipt.json> --apply',
      '',
      'Commands:',
      '  list [--json]',
      '  show <PROJECT_ID> [--json]',
      '  create --project-id <ID> --name <NAME> --summary <TEXT> --tier <personal|confidential|public> [--organization-id <ID>] [--tenant-slug <SLUG>] [--project-path <PATH>] [--pipeline-refs <CSV>] [--objective-ids <CSV>] --plan <JSON> [--deliverables <JSON array>] [--status <STATUS>] [--primary-locale <LOCALE>] [--metadata <JSON>] [--dry-run] [--json]',
      '  scaffold <PROJECT_ID> [--json]',
      '  outer-loop <PROJECT_ID> [--file] [--json]  Preview scoped improvement candidates; --file files them as backlog work items assigned to the responsible party (never starts them)',
      '  track create --track-id <ID> --project-id <ID> --name <NAME> --summary <TEXT> [--track-type <TYPE>] [--lifecycle-model <MODEL>] [--status <STATUS>] [--release-id <ID>] [--change-scope <TEXT>] [--gate-profile-id <ID>] [--primary-locale <LOCALE>] [--required-artifacts <CSV>] [--required-deliverable-ids <CSV>] [--metadata <JSON>] [--json]',
      '  track update <TRACK_ID> [--name <TEXT>] [--summary <TEXT>] [--status <planned|active|paused|completed|archived>] [--tenant-slug <SLUG>] [--track-type <TYPE>] [--lifecycle-model <MODEL>] [--primary-locale <LOCALE>] [--release-id <ID>] [--change-scope <TEXT>] [--gate-profile-id <ID>] [--required-artifacts <CSV>] [--required-deliverable-ids <CSV>] [--metadata <JSON>] [--json]',
      '  track pause|resume|complete|archive <TRACK_ID> [--reason <TEXT>] [--json]',
      '  update|update-status <PROJECT_ID> [--name <NAME>] [--summary <TEXT>] [--status <STATUS>] [--primary-locale <LOCALE>] [--responsible-party user:<MEMBER_ID> | --clear-responsible-party] [--pipeline-refs <CSV>] [--objective-ids <CSV>] [--deliverables <JSON array>] [--plan <JSON>] [--metadata <JSON>] [--json]',
      '  submit-deliverable <PROJECT_ID> --deliverable-id <ID> --artifacts <CSV> [--evidence <JSON object>] [--phase-id <ID>] [--mission-id <ID>] [--task-id <ID>] [--json]',
      '  archive <PROJECT_ID> [--reason <TEXT>] [--dry-run] [--json]',
      '  restore <PROJECT_ID> [--reason <TEXT>] [--dry-run] [--json]',
      '  reconcile [PROJECT_ID] [--dry-run|--apply] [--cross-scope] [--json]',
      '  bootstrap --project-id <ID> --name <NAME> --summary <TEXT> --tier <personal|confidential|public> --plan <JSON> [--organization-id <ID>] [--tenant-slug <SLUG>] [--utterance <TEXT>] [--track-id <ID>] [--track-name <NAME>] [--pipeline-refs <CSV>] [--service-bindings <CSV>] [--json]',
      '',
      "Reconcile defaults to dry-run; pass --apply to repair registry and operational state. Pass --cross-scope as sovereign to audit state records outside the project's tenant/tier.",
    ].join('\n')
  );
}

function parseTier(value: string | undefined): ProjectTier {
  if (value === 'personal' || value === 'confidential' || value === 'public') return value;
  throw new Error(`Invalid --tier: ${value || '(missing)'}`);
}

function parseStatus(value: string | undefined): ProjectStatus {
  if (value === 'draft' || value === 'active' || value === 'paused' || value === 'archived')
    return value;
  throw new Error(`Invalid project status: ${value || '(missing)'}`);
}

function parseTrackType(value: string | undefined): ProjectTrackRecord['track_type'] {
  const values: ProjectTrackRecord['track_type'][] = [
    'delivery',
    'change',
    'release',
    'incident',
    'compliance',
    'operations',
    'research',
  ];
  if (value && values.includes(value as ProjectTrackRecord['track_type'])) {
    return value as ProjectTrackRecord['track_type'];
  }
  throw new Error(`Invalid --track-type: ${value || '(missing)'}`);
}

function parseLifecycleModel(value: string | undefined): ProjectTrackRecord['lifecycle_model'] {
  const values: ProjectTrackRecord['lifecycle_model'][] = [
    'sdlc',
    'continuous_delivery',
    'incident_response',
    'continuous_operations',
    'research_cycle',
  ];
  if (value && values.includes(value as ProjectTrackRecord['lifecycle_model'])) {
    return value as ProjectTrackRecord['lifecycle_model'];
  }
  throw new Error(`Invalid --lifecycle-model: ${value || '(missing)'}`);
}

function parseTrackStatus(value: string | undefined): ProjectTrackRecord['status'] {
  const values: ProjectTrackRecord['status'][] = [
    'planned',
    'active',
    'paused',
    'completed',
    'archived',
  ];
  if (value && values.includes(value as ProjectTrackRecord['status'])) {
    return value as ProjectTrackRecord['status'];
  }
  throw new Error(`Invalid track status: ${value || '(missing)'}`);
}

/**
 * `--responsible-party` sets the project's override; it must be a human principal that resolves to
 * an active member of the project's tenant. `--clear-responsible-party` removes the override so the
 * organization's accountable human applies again.
 */
export async function responsiblePartyPatch(
  argv: string[],
  projectId: string
): Promise<Pick<ProjectRecord, 'responsible_party_id'> | Record<string, never>> {
  const value = optionValue(argv, '--responsible-party')?.trim();
  const clear = hasFlag(argv, '--clear-responsible-party');
  if (value && clear)
    throw usageError('Use either --responsible-party or --clear-responsible-party, not both');
  if (clear) return { responsible_party_id: undefined };
  if (!value) return {};
  const { isHumanPrincipal, responsiblePartyProblem } =
    await import('./project/project_outer_loop_preview.js');
  if (!isHumanPrincipal(value))
    throw usageError('--responsible-party must be a human principal: user:<member_id>');
  const project = loadProjectRecord(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  if (responsiblePartyProblem(value, project))
    throw usageError(
      `--responsible-party ${value} is not an active member of this project's tenant`
    );
  return { responsible_party_id: value };
}

async function mainImpl(args: string[] = []): Promise<void> {
  const [command, ...argv] = args;
  const positional = argv[0] && !argv[0].startsWith('--') ? argv[0] : undefined;
  const json = hasFlag(argv, '--json');

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  switch (command) {
    case 'outer-loop': {
      validateOptions(argv, ['--project-id'], ['--json', '--file']);
      const projectId = positional || requiredOption(argv, '--project-id');
      if (hasFlag(argv, '--file')) {
        const { fileProjectOuterLoop } = await import('./project/project_outer_loop_filing.js');
        jsonOutput(fileProjectOuterLoop(projectId));
        return;
      }
      const { previewProjectOuterLoop } = await import('./project/project_outer_loop_preview.js');
      jsonOutput(previewProjectOuterLoop(projectId));
      return;
    }
    case 'list': {
      validateOptions(argv, []);
      const projects = listManagedProjects();
      if (json) jsonOutput(projects);
      else printProjectList();
      return;
    }
    case 'show': {
      validateOptions(argv, ['--project-id']);
      const projectId = positional || requiredOption(argv, '--project-id');
      const view = getProjectManagementView(projectId);
      if (json) jsonOutput(view);
      else {
        printOutput(`${view.project.project_id}: ${view.project.name}`);
        printOutput(`status=${view.project.status} tier=${view.project.tier}`);
        printOutput(
          `tracks=${view.tracks.length} tasks=${view.lineage.tasks.length} missions=${view.missions.length} task_sessions=${view.task_sessions.length} pipelines=${view.lineage.pipelines.length}`
        );
        printOutput(
          `archived_missions=${view.archived_missions.length} artifacts=${view.artifacts.length} operational_states=${view.operational_states.length}`
        );
        const waitLabels = {
          predecessor_incomplete: 'Predecessor has not completed',
          predecessor_unavailable: 'Predecessor is unavailable in this project',
          acceptance_missing: 'Acceptance receipt or evidence is missing',
          convergence_missing: 'Main convergence receipt is missing',
          convergence_reverted: 'The preceding change was reverted on main',
          evidence_unverified: 'The recorded receipts could not be verified',
        };
        for (const wait of view.dependency_waits ?? [])
          printOutput(
            `${wait.item_id} waits for ${wait.predecessor_item_id} — ${waitLabels[wait.reason]}`
          );
        printOutput(
          'Project work can run directly or within a Phase or Mission. Task Session is a resumable execution context.'
        );
      }
      return;
    }
    case 'scaffold': {
      validateOptions(argv, ['--project-id']);
      const projectId = positional || requiredOption(argv, '--project-id');
      const view = getProjectManagementView(projectId);
      const projectPath = ensureProjectOsScaffold(
        view.project.project_id,
        view.project.name,
        view.project.tier,
        view.project.tenant_slug || 'shared'
      );
      const result = { project_id: projectId, project_path: projectPath };
      if (json) jsonOutput(result);
      else printOutput(`Scaffolded project ${projectId}: ${projectPath}`);
      return;
    }
    case 'track': {
      const [trackCommand, ...trackArgv] = argv;
      if (trackCommand === 'result') {
        validateOptions(trackArgv, ['--outcome']);
        const trackId = trackArgv[0];
        const track = trackId && !trackId.startsWith('--') ? loadProjectTrackRecord(trackId) : null;
        const project = track ? loadProjectRecord(track.project_id) : null;
        if (
          !track ||
          !project ||
          project.tier !== track.tier ||
          project.tenant_slug !== track.tenant_slug
        )
          throw new Error('[TRACK_RESULT_NOT_FOUND]');
        const { scopedCompletionFeedback } = await import('./lib/scoped-completion-feedback.js');
        const evaluation = scopedCompletionFeedback({
          terminal: track.status === 'completed',
          kind: 'track',
          id: track.track_id,
          outcome: optionValue(trackArgv, '--outcome'),
          argv: ['pnpm', 'project', 'track', 'result', track.track_id],
          scope: {
            tier: project.tier,
            tenant_slug: project.tenant_slug,
            organization_id: project.organization_id,
            project_id: project.project_id,
          },
        });
        const current = currentScope();
        if (
          current.tier !== project.tier ||
          current.tenant_slug !== project.tenant_slug ||
          current.tier === 'personal' ||
          current.organization_id !== project.organization_id ||
          current.project_id !== project.project_id
        )
          throw new Error('[TRACK_RESULT_NOT_FOUND]');
        jsonOutput({ track_id: track.track_id, status: track.status, ...evaluation });
        return;
      }
      if (['update', 'pause', 'resume', 'complete', 'archive'].includes(trackCommand)) {
        validateOptions(trackArgv, [
          '--track-id',
          '--tenant-slug',
          '--name',
          '--summary',
          '--status',
          '--track-type',
          '--lifecycle-model',
          '--primary-locale',
          '--release-id',
          '--change-scope',
          '--gate-profile-id',
          '--required-artifacts',
          '--required-deliverable-ids',
          '--metadata',
          '--reason',
          ...(trackCommand === 'resume' ? ['--guidance-id'] : []),
        ]);
        const patch: Parameters<typeof updateManagedProjectTrack>[1] = {};
        const textFields = [
          'tenant_slug',
          'name',
          'summary',
          'primary_locale',
          'release_id',
          'change_scope',
          'gate_profile_id',
        ] as const;
        for (const field of textFields) {
          const value = optionValue(trackArgv, `--${field.replaceAll('_', '-')}`);
          if (value !== undefined) patch[field] = value;
        }
        if (optionValue(trackArgv, '--track-type'))
          patch.track_type = parseTrackType(optionValue(trackArgv, '--track-type'));
        if (optionValue(trackArgv, '--lifecycle-model'))
          patch.lifecycle_model = parseLifecycleModel(optionValue(trackArgv, '--lifecycle-model'));
        if (optionValue(trackArgv, '--status'))
          patch.status = parseTrackStatus(optionValue(trackArgv, '--status'));
        if (hasFlag(trackArgv, '--required-artifacts'))
          patch.required_artifacts = csvOption(trackArgv, '--required-artifacts') || [];
        if (hasFlag(trackArgv, '--required-deliverable-ids'))
          patch.required_deliverable_ids = csvOption(trackArgv, '--required-deliverable-ids') || [];
        const metadata = parseProjectMetadata(optionValue(trackArgv, '--metadata'));
        if (metadata) patch.metadata = metadata;
        const lifecycleStatus: Record<string, ProjectTrackRecord['status']> = {
          pause: 'paused',
          resume: 'active',
          complete: 'completed',
          archive: 'archived',
        };
        if (trackCommand !== 'update') {
          if (patch.status !== undefined)
            throw new Error('--status cannot be combined with a track lifecycle command');
          patch.status = lifecycleStatus[trackCommand];
          const reason = optionValue(trackArgv, '--reason');
          if (reason) patch.metadata = { ...patch.metadata, lifecycle_reason: reason };
        } else if (hasFlag(trackArgv, '--reason'))
          throw new Error('--reason requires a track lifecycle command');
        if (!Object.keys(patch).length) throw new Error('Track update requires at least one field');
        const trackId =
          trackArgv[0] && !trackArgv[0].startsWith('--')
            ? trackArgv[0]
            : requiredOption(trackArgv, '--track-id');
        const guidanceId = optionValue(trackArgv, '--guidance-id');
        const wasPaused = guidanceId && loadProjectTrackRecord(trackId)?.status === 'paused';
        const record = updateManagedProjectTrack(trackId, patch);
        const scope = wasPaused ? currentScope() : undefined;
        const feedbackActions =
          scope &&
          !scope.mission_id &&
          !scope.task_id &&
          scope.tier !== 'personal' &&
          record.status === 'active' &&
          record.tier === scope.tier &&
          record.tenant_slug === scope.tenant_slug &&
          (!scope.project_id || scope.project_id === record.project_id) &&
          (!scope.organization_id ||
            loadProjectRecord(record.project_id)?.organization_id === scope.organization_id)
            ? completedGuidanceFeedback('recovery', 'track', guidanceId)
            : undefined;
        if (hasFlag(trackArgv, '--json'))
          jsonOutput({ ...record, feedback_actions: feedbackActions });
        else {
          printOutput(`Updated project track ${record.track_id} status=${record.status}`);
          if (feedbackActions) printOutput(formatCompletedGuidanceFeedback(feedbackActions, 'en'));
        }
        return;
      }
      if (trackCommand !== 'create')
        throw new Error(`Unknown track command: ${trackCommand || '(missing)'}`);
      validateOptions(trackArgv, [
        '--track-id',
        '--project-id',
        '--name',
        '--summary',
        '--track-type',
        '--lifecycle-model',
        '--status',
        '--release-id',
        '--change-scope',
        '--gate-profile-id',
        '--primary-locale',
        '--required-artifacts',
        '--required-deliverable-ids',
        '--metadata',
      ]);
      const record = createManagedProjectTrack({
        track_id: requiredOption(trackArgv, '--track-id'),
        project_id: requiredOption(trackArgv, '--project-id'),
        name: requiredOption(trackArgv, '--name'),
        summary: requiredOption(trackArgv, '--summary'),
        ...(optionValue(trackArgv, '--track-type')
          ? { track_type: parseTrackType(optionValue(trackArgv, '--track-type')) }
          : {}),
        ...(optionValue(trackArgv, '--lifecycle-model')
          ? { lifecycle_model: parseLifecycleModel(optionValue(trackArgv, '--lifecycle-model')) }
          : {}),
        ...(optionValue(trackArgv, '--status')
          ? { status: parseTrackStatus(optionValue(trackArgv, '--status')) }
          : {}),
        ...(optionValue(trackArgv, '--release-id')
          ? { release_id: optionValue(trackArgv, '--release-id') }
          : {}),
        ...(optionValue(trackArgv, '--change-scope')
          ? { change_scope: optionValue(trackArgv, '--change-scope') }
          : {}),
        ...(optionValue(trackArgv, '--gate-profile-id')
          ? { gate_profile_id: optionValue(trackArgv, '--gate-profile-id') }
          : {}),
        ...(optionValue(trackArgv, '--primary-locale')
          ? { primary_locale: optionValue(trackArgv, '--primary-locale') }
          : {}),
        ...(parseProjectMetadata(optionValue(trackArgv, '--metadata'))
          ? { metadata: parseProjectMetadata(optionValue(trackArgv, '--metadata')) }
          : {}),
        ...(csvOption(trackArgv, '--required-artifacts')
          ? { required_artifacts: csvOption(trackArgv, '--required-artifacts') }
          : {}),
        ...(csvOption(trackArgv, '--required-deliverable-ids')
          ? { required_deliverable_ids: csvOption(trackArgv, '--required-deliverable-ids') }
          : {}),
      });
      if (hasFlag(trackArgv, '--json')) jsonOutput(record);
      else printOutput(`Created project track ${record.track_id}`);
      return;
    }
    case 'create': {
      validateOptions(
        argv,
        [
          '--project-id',
          '--name',
          '--summary',
          '--tier',
          '--organization-id',
          '--tenant-slug',
          '--status',
          '--primary-locale',
          '--project-path',
          '--pipeline-refs',
          '--objective-ids',
          '--metadata',
          '--plan',
          '--deliverables',
        ],
        ['--dry-run', '--json']
      );
      const deliverables = optionValue(argv, '--deliverables');
      const requestedProjectId = requiredOption(argv, '--project-id');
      if (!/^PRJ-[A-Z0-9][A-Z0-9._-]*$/.test(requestedProjectId))
        throw usageError(
          `Invalid --project-id '${requestedProjectId}' — ${REQUIRED_OPTION_HINTS['--project-id']}`
        );
      const input = {
        project_id: requestedProjectId,
        name: requiredOption(argv, '--name'),
        summary: requiredOption(argv, '--summary'),
        tier: parseTier(optionValue(argv, '--tier')),
        plan: parseProjectPlan(requiredOption(argv, '--plan')),
        ...(deliverables === undefined
          ? {}
          : {
              deliverables: parseProjectDeliverableCommitments(
                parseSafeJsonInput(deliverables, '--deliverables')
              ),
            }),
        ...(parseProjectMetadata(optionValue(argv, '--metadata'))
          ? { metadata: parseProjectMetadata(optionValue(argv, '--metadata')) }
          : {}),
        ...(optionValue(argv, '--organization-id')
          ? { organization_id: optionValue(argv, '--organization-id') }
          : {}),
        ...(optionValue(argv, '--tenant-slug')
          ? { tenant_slug: optionValue(argv, '--tenant-slug') }
          : {}),
        ...(optionValue(argv, '--status')
          ? { status: parseStatus(optionValue(argv, '--status')) }
          : {}),
        ...(optionValue(argv, '--primary-locale')
          ? { primary_locale: optionValue(argv, '--primary-locale') }
          : {}),
        ...(optionValue(argv, '--project-path')
          ? { project_path: optionValue(argv, '--project-path') }
          : {}),
        ...(csvOption(argv, '--pipeline-refs')
          ? { pipeline_refs: csvOption(argv, '--pipeline-refs') }
          : {}),
        ...(csvOption(argv, '--objective-ids')
          ? { objective_ids: csvOption(argv, '--objective-ids') }
          : {}),
      };
      const dryRun = hasFlag(argv, '--dry-run');
      const record = dryRun ? previewManagedProjectCreation(input) : createManagedProject(input);
      if (json) jsonOutput(record);
      else printOutput(`${dryRun ? 'Would create' : 'Created'} project ${record.project_id}`);
      return;
    }
    case 'submit-deliverable': {
      validateOptions(argv, [
        '--project-id',
        '--deliverable-id',
        '--artifacts',
        '--evidence',
        '--phase-id',
        '--mission-id',
        '--task-id',
      ]);
      const rawEvidence = parseSafeJsonObjectInput(optionValue(argv, '--evidence'), '--evidence');
      const evidence = Object.fromEntries(
        Object.entries(rawEvidence ?? {}).map(([criterion, ids]) => {
          if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
            throw new Error('--evidence must map criteria to arrays of artifact IDs');
          }
          return [criterion, ids as string[]];
        })
      );
      const projectId = positional || requiredOption(argv, '--project-id');
      const deliverableId = requiredOption(argv, '--deliverable-id');
      const mission = optionValue(argv, '--mission-id');
      const alignment = mission ? assessAlignmentDecision(mission) : undefined;
      if (
        alignment &&
        (!alignment.satisfied ||
          alignment.deliverableScope?.projectId !== projectId ||
          !alignment.deliverableScope.deliverableIds.includes(deliverableId))
      ) {
        throw new Error('The approved Mission Brief must include this project deliverable.');
      }
      const taskId = optionValue(argv, '--task-id');
      const task = taskId ? resolveTaskDeliverable(alignment, taskId, deliverableId) : undefined;
      const entry = submitProjectDeliverable({
        projectId,
        deliverableId,
        missionId: alignment?.missionId,
        phaseId: optionValue(argv, '--phase-id'),
        task,
        artifactIds: csvOption(argv, '--artifacts') ?? [],
        evidence,
      });
      if (json) jsonOutput(entry);
      else
        printOutput(`Submitted deliverable ${entry.deliverable_id} to inbox as ${entry.entry_id}`);
      return;
    }
    case 'update':
    case 'update-status': {
      validateOptions(
        argv,
        [
          '--project-id',
          '--name',
          '--summary',
          '--status',
          '--primary-locale',
          '--responsible-party',
          '--pipeline-refs',
          '--objective-ids',
          '--metadata',
          '--deliverables',
          '--plan',
        ],
        ['--json', '--clear-responsible-party']
      );
      const projectId = positional || requiredOption(argv, '--project-id');
      const responsibleParty = await responsiblePartyPatch(argv, projectId);
      const metadataRaw = optionValue(argv, '--metadata');
      const deliverablesRaw = optionValue(argv, '--deliverables');
      const deliverables =
        deliverablesRaw === undefined
          ? undefined
          : parseSafeJsonInput(deliverablesRaw, '--deliverables');
      if (deliverables !== undefined && !Array.isArray(deliverables)) {
        throw new Error('--deliverables must be a JSON array');
      }
      const plan = parseProjectPlan(optionValue(argv, '--plan'));
      const patch: Parameters<typeof updateManagedProject>[1] = {
        ...(plan ? { plan } : {}),
        ...(Array.isArray(deliverables) ? { deliverables } : {}),
        ...(optionValue(argv, '--name') ? { name: optionValue(argv, '--name') } : {}),
        ...(optionValue(argv, '--summary') ? { summary: optionValue(argv, '--summary') } : {}),
        ...(optionValue(argv, '--status')
          ? { status: parseStatus(optionValue(argv, '--status')) }
          : {}),
        ...(optionValue(argv, '--primary-locale')
          ? { primary_locale: optionValue(argv, '--primary-locale') }
          : {}),
        ...responsibleParty,
        ...(csvOption(argv, '--pipeline-refs')
          ? { pipeline_refs: csvOption(argv, '--pipeline-refs') }
          : {}),
        ...(csvOption(argv, '--objective-ids')
          ? { objective_ids: csvOption(argv, '--objective-ids') }
          : {}),
        ...(metadataRaw ? { metadata: parseProjectMetadata(metadataRaw) } : {}),
      };
      const record = updateManagedProject(projectId, patch);
      if (json) jsonOutput(record);
      else printOutput(`Updated project ${record.project_id}`);
      return;
    }
    case 'archive':
    case 'restore': {
      validateOptions(argv, ['--project-id', '--reason'], ['--dry-run', '--json']);
      const projectId = positional || requiredOption(argv, '--project-id');
      if (hasFlag(argv, '--dry-run')) {
        const { project } = getProjectManagementView(projectId);
        const { project_id, tenant_slug, organization_id, tier, status } = project;
        jsonOutput({
          mode: 'dry_run',
          operation: command,
          project_id,
          tenant_slug,
          organization_id,
          tier,
          current_status: status,
          expected_status: command === 'archive' ? 'archived' : projectStatusAfterRestore(project),
          eligibility: 'checked_on_apply',
        });
        return;
      }
      const update = command === 'archive' ? archiveManagedProject : restoreManagedProject;
      const record = update(projectId, optionValue(argv, '--reason'));
      if (json) jsonOutput(record);
      else
        printOutput(
          `${command === 'archive' ? 'Archived' : 'Restored'} project ${record.project_id} status=${record.status}`
        );
      return;
    }
    case 'delivery-budget': {
      validateOptions(argv, ['--project-id', '--tenant-slug', '--organization-id']);
      const { readManagedProjectDeliveryBudget } =
        await import('./project/project_delivery_settlement.js');
      jsonOutput(
        await readManagedProjectDeliveryBudget({
          project_id: positional || requiredOption(argv, '--project-id'),
          tenant_slug: requiredOption(argv, '--tenant-slug'),
          organization_id: requiredOption(argv, '--organization-id'),
        })
      );
      return;
    }
    case 'settle-delivery-budget': {
      validateOptions(
        argv,
        ['--project-id', '--tenant-slug', '--organization-id', '--file'],
        ['--json', '--apply']
      );
      if (!hasFlag(argv, '--apply'))
        throw new Error('--apply is required to settle Project delivery budget.');
      const { settleManagedProjectDelivery } =
        await import('./project/project_delivery_settlement.js');
      jsonOutput(
        await settleManagedProjectDelivery(
          {
            project_id: positional || requiredOption(argv, '--project-id'),
            tenant_slug: requiredOption(argv, '--tenant-slug'),
            organization_id: requiredOption(argv, '--organization-id'),
          },
          requiredOption(argv, '--file')
        )
      );
      return;
    }
    case 'reconcile': {
      validateOptions(argv, [], ['--dry-run', '--apply', '--cross-scope', '--json']);
      const projectIds = positional
        ? [positional]
        : listManagedProjects().map((view) => view.project.project_id);
      const apply = hasFlag(argv, '--apply');
      const includeCrossScopeDiagnostics = hasFlag(argv, '--cross-scope');
      const reports = projectIds.map((projectId) =>
        reconcileProjectOperationalState(projectId, { apply, includeCrossScopeDiagnostics })
      );
      if (json) jsonOutput(positional ? reports[0] : reports);
      else
        for (const report of reports)
          printOutput(`${report.project_id}\t${report.status}\tissues=${report.issues.length}`);
      return;
    }
    case 'bootstrap': {
      validateOptions(argv, [
        '--project-id',
        '--name',
        '--summary',
        '--tier',
        '--organization-id',
        '--tenant-slug',
        '--status',
        '--primary-locale',
        '--project-path',
        '--utterance',
        '--track-id',
        '--track-name',
        '--pipeline-refs',
        '--service-bindings',
        '--plan',
      ]);
      const result = bootstrapManagedProject({
        project_id: requiredOption(argv, '--project-id'),
        name: requiredOption(argv, '--name'),
        summary: requiredOption(argv, '--summary'),
        tier: parseTier(optionValue(argv, '--tier')),
        plan: parseProjectPlan(requiredOption(argv, '--plan')),
        ...(optionValue(argv, '--organization-id')
          ? { organization_id: optionValue(argv, '--organization-id') }
          : {}),
        ...(optionValue(argv, '--tenant-slug')
          ? { tenant_slug: optionValue(argv, '--tenant-slug') }
          : {}),
        ...(optionValue(argv, '--status')
          ? { status: parseStatus(optionValue(argv, '--status')) }
          : {}),
        ...(optionValue(argv, '--primary-locale')
          ? { primary_locale: optionValue(argv, '--primary-locale') }
          : {}),
        ...(optionValue(argv, '--project-path')
          ? { project_path: optionValue(argv, '--project-path') }
          : {}),
        ...(optionValue(argv, '--utterance')
          ? { utterance: optionValue(argv, '--utterance') }
          : {}),
        ...(optionValue(argv, '--track-id') ? { track_id: optionValue(argv, '--track-id') } : {}),
        ...(optionValue(argv, '--track-name')
          ? { track_name: optionValue(argv, '--track-name') }
          : {}),
        ...(csvOption(argv, '--pipeline-refs')
          ? { pipeline_refs: csvOption(argv, '--pipeline-refs') }
          : {}),
        ...(csvOption(argv, '--service-bindings')
          ? { service_bindings: csvOption(argv, '--service-bindings') }
          : {}),
      });
      if (json) jsonOutput(result);
      else
        printOutput(
          `Bootstrapped project ${result.project.project_id} with ${result.mission_seed_ids.length} mission seeds and kickoff ${result.kickoff_task_session.session_id}`
        );
      return;
    }
    default:
      throw new Error(`Unknown project command: ${command}`);
  }
}

export async function main(args: string[] = [], print: Print = () => undefined): Promise<void> {
  const previousPrint = activePrint;
  activePrint = print;
  try {
    await mainImpl(args);
  } finally {
    activePrint = previousPrint;
  }
}

if (
  isDirectScript(import.meta.url, 'project_controller.ts') ||
  isDirectScript(import.meta.url, 'project_controller.js')
)
  void defineScript({
    name: 'project',
    flags: ['json'],
    run: ({ argv, print }) => main(argv, print),
  })();
