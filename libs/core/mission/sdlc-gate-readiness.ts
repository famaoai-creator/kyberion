import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { readGateProfileRegistry, selectGateProfile } from '../project/phase-gate-profile.js';
import { readTextFile } from '../foundation/text.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeWriteFile,
} from '../secure-io.js';
import { SPECIALIST_IDS } from '../contracts/specialist-ids.js';
import type { ArtifactRecord } from '../workforce/artifact-record.js';
import type { ProjectRecord } from '../project/project-registry.js';
import { loadProjectRecord } from '../project/project-registry.js';
import { recordTierOf } from '../project/project-mission-index.js';
import { readProjectDeliverableAcceptances } from '../task/deliverable-inbox.js';
import type { ProjectTrackRecord } from '../project/project-track-registry.js';
import type { OrganizationWorkLoopSummary } from '../workforce/work-design.js';

import { projectPhaseWorkItemId } from '../workforce/work-item-hierarchy.js';
import type { CreateWorkItemInput } from '../workforce/work-coordination-types.js';
import { sha256Hex } from '../foundation/hash.js';

export interface TrackGateReadinessGateSummary {
  gate_id: string;
  phase: string;
  purpose?: string;
  required_artifacts: string[];
  present_artifacts: string[];
  missing_artifacts: string[];
  missing_deliverable_ids?: string[];
  ready: boolean;
}

export interface TrackGateReadinessSummary {
  track_id: string;
  track_name?: string;
  ready_gate_count: number;
  total_gate_count: number;
  current_gate_id?: string;
  current_phase?: string;
  ready: boolean;
  missing_deliverable_ids?: string[];
  next_required_artifacts: Array<{
    artifact_id: string;
    template_ref?: string;
  }>;
  gates: TrackGateReadinessGateSummary[];
}

export interface TrackNextWorkProposal {
  artifact_id: string;
  deliverable_id?: string;
  template_ref?: string;
  target_path: string;
  seed_id: string;
  title: string;
  summary: string;
  specialist_id: string;
  mission_type_hint: string;
  work_loop: OrganizationWorkLoopSummary;
  proposed_work_item?: CreateWorkItemInput;
}

function buildArtifactEvidenceSet(input: {
  track: ProjectTrackRecord;
  artifacts: ArtifactRecord[];
  project: ProjectRecord | null;
}): Set<string> {
  const refs = new Set<string>();
  const { track, project } = input;
  const legacyPublic = !track.tenant_slug && !project?.organization_id && track.tier === 'public';
  if (project && (project.tier !== track.tier || project.tenant_slug !== track.tenant_slug))
    return refs;
  if (!project && !legacyPublic) return refs;
  for (const artifact of input.artifacts) {
    if (
      artifact.project_id !== track.project_id ||
      artifact.track_id !== track.track_id ||
      artifact.tenant_slug !== track.tenant_slug ||
      artifact.organization_id !== project?.organization_id ||
      artifact.storage_class === 'tmp' ||
      (recordTierOf(artifact) ?? (legacyPublic ? 'public' : undefined)) !== track.tier
    )
      continue;
    if (artifact.kind) refs.add(String(artifact.kind).toLowerCase());
    if (artifact.path) {
      const base = path.basename(artifact.path, path.extname(artifact.path)).toLowerCase();
      if (base) refs.add(base);
    }
  }
  return refs;
}

function resolveTemplateRef(artifactId: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9_-]*$/iu.test(artifactId)) return undefined;
  const logicalPath = `knowledge/public/templates/blueprints/${artifactId}.md`;
  const resolvedPath = assertSafeRepositoryPath(pathResolver.resolve(logicalPath), {
    allowMissingLeaf: true,
  });
  if (!safeExistsSync(resolvedPath)) return undefined;
  if (!safeLstat(resolvedPath).isFile()) {
    throw new Error(`[SDLC_TEMPLATE] template must be a regular file: ${logicalPath}`);
  }
  return logicalPath;
}

function sanitizeSeedFragment(value: string): string {
  return String(value)
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    .join('-');
}

function inferSpecialistForArtifact(artifactId: string): string {
  if (artifactId.includes('test') || artifactId.includes('validation')) return 'quality-engineer';
  if (artifactId.includes('security') || artifactId.includes('compliance'))
    return 'risk-compliance';
  if (
    artifactId.includes('runbook') ||
    artifactId.includes('deployment') ||
    artifactId.includes('rollback')
  )
    return SPECIALIST_IDS.serviceOperator;
  return 'ecosystem-architect';
}

function inferMissionTypeForArtifact(artifactId: string): string {
  if (artifactId.includes('test') || artifactId.includes('validation')) return 'verification';
  if (
    artifactId.includes('deployment') ||
    artifactId.includes('rollback') ||
    artifactId.includes('runbook')
  )
    return 'operations';
  if (artifactId.includes('security') || artifactId.includes('compliance')) return 'governance';
  return 'documentation';
}

function phaseDirectoryForPhase(phase?: string): string {
  if (phase === 'define') return '02_define';
  if (phase === 'design') return '03_design';
  if (phase === 'build') return '04_control';
  if (phase === 'validate') return '05_validate';
  if (phase === 'transfer_run' || phase === 'close') return '06_transfer_run';
  return '02_define';
}

export function buildTrackGateReadinessSummary(input: {
  track: ProjectTrackRecord;
  artifacts: ArtifactRecord[];
}): TrackGateReadinessSummary {
  return evaluateTrackGateReadiness(input, createGateReadContext());
}

function createGateReadContext() {
  const catalog = readGateProfileRegistry();
  const projects = new Map<string, ProjectRecord | null>();
  type Acceptances = ReturnType<typeof readProjectDeliverableAcceptances>;
  const accepted = new WeakMap<ProjectRecord, Acceptances>();
  return {
    catalog,
    project(id: string) {
      if (!projects.has(id)) projects.set(id, loadProjectRecord(id));
      return projects.get(id) ?? null;
    },
    accepted(project: ProjectRecord): Acceptances {
      const previous = accepted.get(project);
      if (previous) return previous;
      let receipts: Acceptances;
      try {
        receipts = readProjectDeliverableAcceptances({
          tier: project.tier,
          tenant_slug: project.tenant_slug,
          organization_id: project.organization_id,
          project_id: project.project_id,
        });
      } catch {
        // An unreadable receipt lane cannot complete a gate.
        receipts = new Map();
      }
      accepted.set(project, receipts);
      return receipts;
    },
  };
}

function evaluateTrackGateReadiness(
  input: { track: ProjectTrackRecord; artifacts: ArtifactRecord[] },
  reads: ReturnType<typeof createGateReadContext>
): TrackGateReadinessSummary {
  const profile = selectGateProfile(input.track, reads.catalog);
  const requiredDeliverables = input.track.required_deliverable_ids ?? [];
  const explicitArtifacts = input.track.required_artifacts ?? [];
  const project =
    input.artifacts.length || requiredDeliverables.length
      ? reads.project(input.track.project_id)
      : null;
  const artifactGates = [
    ...(profile?.gates ?? []).filter((gate) => gate.scope === 'track'),
    ...(explicitArtifacts.length
      ? [
          {
            gate_id: 'phase-required-artifacts',
            phase: 'close',
            purpose: undefined,
            required_artifacts: explicitArtifacts,
          },
        ]
      : []),
  ];
  const evidence = artifactGates.length
    ? buildArtifactEvidenceSet({ ...input, project })
    : new Set<string>();
  const gates: TrackGateReadinessGateSummary[] = artifactGates.map((gate) => {
    const required = gate.required_artifacts || [];
    const present = required.filter((artifactId) => evidence.has(String(artifactId).toLowerCase()));
    const missing = required.filter(
      (artifactId) => !evidence.has(String(artifactId).toLowerCase())
    );
    return {
      gate_id: gate.gate_id,
      phase: gate.phase,
      purpose: gate.purpose,
      required_artifacts: required,
      present_artifacts: present,
      missing_artifacts: missing,
      ready: missing.length === 0,
    } satisfies TrackGateReadinessGateSummary;
  });
  const acceptedDeliverables =
    requiredDeliverables.length &&
    project?.project_id === input.track.project_id &&
    project.tier === input.track.tier &&
    project.tenant_slug === input.track.tenant_slug
      ? reads.accepted(project)
      : undefined;
  const missingDeliverables = requiredDeliverables.length
    ? requiredDeliverables.filter(
        (id) =>
          !acceptedDeliverables?.get(undefined)?.has(id) &&
          !acceptedDeliverables?.get(input.track.track_id)?.has(id)
      )
    : undefined;
  if (missingDeliverables) {
    gates.push({
      gate_id: 'phase-deliverable-acceptance',
      phase: 'close',
      required_artifacts: [],
      present_artifacts: [],
      missing_artifacts: [],
      missing_deliverable_ids: missingDeliverables,
      ready: missingDeliverables.length === 0,
    });
  }
  const currentGate = gates.find((gate) => !gate.ready);
  return {
    track_id: input.track.track_id,
    track_name: input.track.name,
    ready_gate_count: gates.filter((gate) => gate.ready).length,
    total_gate_count: gates.length,
    current_gate_id: profile ? currentGate?.gate_id : 'gate-profile-unavailable',
    current_phase: currentGate?.phase,
    ready: Boolean(profile) && gates.length > 0 && gates.every((gate) => gate.ready),
    ...(missingDeliverables?.length ? { missing_deliverable_ids: missingDeliverables } : {}),
    next_required_artifacts: (profile ? (currentGate?.missing_artifacts ?? []) : [])
      .slice(0, 3)
      .map((artifactId) => ({
        artifact_id: artifactId,
        template_ref: resolveTemplateRef(artifactId),
      })),
    gates,
  };
}

export function buildTrackGateReadinessSummaries(input: {
  tracks: ProjectTrackRecord[];
  artifacts: ArtifactRecord[];
}): TrackGateReadinessSummary[] {
  if (!input.tracks.length) return [];
  const reads = createGateReadContext();
  const byTrack = new Map<string, ArtifactRecord[]>();
  for (const artifact of input.artifacts) {
    if (!artifact.track_id) continue;
    const items = byTrack.get(artifact.track_id);
    if (items) items.push(artifact);
    else byTrack.set(artifact.track_id, [artifact]);
  }
  return input.tracks.map((track) =>
    evaluateTrackGateReadiness({ track, artifacts: byTrack.get(track.track_id) ?? [] }, reads)
  );
}

export function buildTrackNextWorkProposal(input: {
  project: ProjectRecord;
  track: ProjectTrackRecord;
  readiness: TrackGateReadinessSummary;
  artifactId?: string;
}): TrackNextWorkProposal | null {
  const { project, track } = input;
  if (
    project.plan &&
    (track.project_id !== project.project_id ||
      track.tier !== project.tier ||
      track.tenant_slug !== project.tenant_slug)
  )
    return null;
  const pending = input.readiness.missing_deliverable_ids ?? [];
  const requestedId =
    input.artifactId ?? (input.readiness.next_required_artifacts.length ? undefined : pending[0]);
  const deliverableId =
    project.plan &&
    requestedId &&
    input.readiness.current_gate_id !== 'gate-profile-unavailable' &&
    pending.includes(requestedId) &&
    track.required_deliverable_ids?.includes(requestedId)
      ? requestedId
      : undefined;
  const deliverable = project.deliverables?.find((entry) => entry.deliverable_id === deliverableId);
  const target = deliverable
    ? { artifact_id: deliverable.deliverable_id, template_ref: undefined }
    : input.artifactId
      ? input.readiness.next_required_artifacts.find(
          (artifact) => artifact.artifact_id === input.artifactId
        )
      : input.readiness.next_required_artifacts[0];
  if (!target || !/^[a-z0-9][a-z0-9_-]*$/iu.test(target.artifact_id)) return null;
  const specialistId = inferSpecialistForArtifact(target.artifact_id);
  const missionTypeHint = inferMissionTypeForArtifact(target.artifact_id);
  const seedId = `MSD-${sanitizeSeedFragment(input.track.track_id)}-${sanitizeSeedFragment(target.artifact_id)}`;
  const title = deliverable
    ? `Prepare ${deliverable.deliverable_id} for acceptance`
    : `Prepare ${target.artifact_id} for ${input.track.name}`;
  const summary = deliverable
    ? `${deliverable.outcome.requested_result}\nSubmit the Deliverable with evidence for the registered accepting party using Phase ${track.track_id}.`
    : target.template_ref
      ? `${input.track.name} is blocked at ${input.readiness.current_gate_id || 'the current gate'}. Prepare ${target.artifact_id} using ${target.template_ref}.`
      : `${input.track.name} is blocked at ${input.readiness.current_gate_id || 'the current gate'}. Prepare ${target.artifact_id}.`;
  const targetPath = deliverable
    ? ''
    : path.posix.join(
        'tracks',
        input.track.track_id,
        phaseDirectoryForPhase(input.readiness.current_phase),
        `${target.artifact_id}.md`
      );
  const workLoop: OrganizationWorkLoopSummary = {
    intent: {
      label: `Prepare ${target.artifact_id}`,
    },
    context: {
      project_id: input.project.project_id,
      project_name: input.project.name,
      track_id: input.track.track_id,
      track_name: input.track.name,
      tier: input.project.tier,
      locale: input.project.primary_locale,
      service_bindings: [],
    },
    resolution: {
      execution_shape: 'mission',
      task_type: 'track_gate_artifact',
    },
    workflow_design: {
      workflow_id: 'coordinated-multi-track',
      pattern: 'coordinated_multi_track_execution',
      stage: 'planning',
      phases: [
        'intake',
        'classification',
        'planning',
        'contract_authoring',
        'execution',
        'verification',
        'delivery',
      ],
      rationale:
        'Track gate artifact work spans multiple dependent steps and is coordinated by the track owner.',
    },
    review_design: {
      review_mode: 'standard',
      required_gate_ids: ['CONTRACT_VALID', 'QA_READY'],
      all_gate_ids: ['CONTRACT_VALID', 'QA_READY', 'ARCHITECTURE_READY'],
      rationale:
        'Track gate artifact synthesis should pass contract and validation checks before execution.',
    },
    outcome_design: {
      outcome_ids: [target.artifact_id],
      labels: [target.artifact_id],
    },
    process_design: {
      plan_outline: [
        `prepare ${target.artifact_id}`,
        'capture the governed artifact evidence',
        'advance the blocked gate with verified output',
      ],
      intake_requirements: ['track context', 'target artifact', 'template reference'],
      operator_checklist: [
        'open the template or skeleton',
        'materialize the governed artifact in the project track path',
        'capture evidence and reusable findings',
      ],
    },
    runtime_design: {
      owner_model: 'single_owner_multi_worker',
      assignment_policy: 'dependency_first',
      coordination: {
        bus: 'mission_coordination_bus',
        channels: ['task_contract', 'handoff', 'review', 'runtime_notice'],
      },
      memory: {
        store: 'mission_working_memory',
        scope: 'mission_local',
        purpose: [
          'track gate coordination',
          'worker handoffs before owner verification',
          'intermediate evidence collation',
        ],
      },
    },
    execution_boundary: {
      llm_zone: {
        allowed: [
          'draft artifact content within the governed template',
          'summarize readiness and next action',
        ],
        forbidden: [
          'override_governed_track_artifact_requirements',
          'invent_gate_state_transitions',
          'declare_gate_completion_without_evidence',
        ],
      },
      knowledge_zone: {
        owns: ['gate catalog', 'required artifacts', 'template references'],
      },
      compiler_zone: {
        responsibilities: [
          'map gate readiness to next required artifact',
          'materialize the governed skeleton path',
          'prepare mission seed work context',
        ],
      },
      executor_zone: {
        responsibilities: [
          'persist governed artifact output',
          'retain readiness evidence',
          'preserve project and track context',
        ],
      },
      rule: 'LLM drafts within the governed template; knowledge defines gate requirements; compiler maps readiness to work; executors persist evidence',
    },
    teaming: {
      specialist_id: specialistId,
      specialist_label: specialistId,
      team_roles: [],
    },
    authority: {
      requires_approval: false,
    },
    learning: {
      reusable_refs: target.template_ref ? [target.template_ref] : [],
    },
  };
  const proposedWorkItem: CreateWorkItemInput | undefined = project.plan
    ? {
        itemId: `phase-gate:${sha256Hex(
          JSON.stringify([
            project.project_id,
            track.track_id,
            target.artifact_id,
            ...(deliverable ? ['deliverable'] : []),
          ])
        )}`,
        title,
        description: deliverable ? summary : `${summary} Deliver the result at ${targetPath}.`,
        ...(deliverable
          ? {
              metadata: {
                deliverable_id: deliverable.deliverable_id,
                acceptance_criteria: deliverable.outcome.success_criteria,
              },
            }
          : {}),
        projectId: project.project_id,
        parentItemId: projectPhaseWorkItemId(project.project_id, input.track.track_id),
        context: {
          project_id: project.project_id,
          tenant_slug: project.tenant_slug,
          organization_id: project.organization_id,
          work_shape: 'solution_project',
        },
      }
    : undefined;
  return {
    artifact_id: target.artifact_id,
    ...(deliverable ? { deliverable_id: deliverable.deliverable_id } : {}),
    template_ref: target.template_ref,
    target_path: targetPath,
    seed_id: seedId,
    title,
    summary,
    specialist_id: specialistId,
    mission_type_hint: missionTypeHint,
    work_loop: workLoop,
    ...(proposedWorkItem ? { proposed_work_item: proposedWorkItem } : {}),
  };
}

export function materializeTrackArtifactSkeleton(input: {
  projectRootPath: string;
  proposal: TrackNextWorkProposal;
}): string | null {
  if (!input.proposal.template_ref) return null;
  const templatePath = assertSafeRepositoryPath(pathResolver.resolve(input.proposal.template_ref), {
    allowMissingLeaf: true,
  });
  if (!safeExistsSync(templatePath)) return null;
  if (!safeLstat(templatePath).isFile()) {
    throw new Error(
      `[SDLC_TEMPLATE] template must be a regular file: ${input.proposal.template_ref}`
    );
  }
  const projectRoot = assertSafeRepositoryPath(pathResolver.resolve(input.projectRootPath), {
    allowMissingLeaf: true,
  });
  const logicalTarget = input.proposal.target_path;
  const targetPath = assertSafeRepositoryPath(path.join(projectRoot, logicalTarget), {
    allowMissingLeaf: true,
  });
  const targetDir = path.dirname(targetPath);
  if (!safeExistsSync(targetDir)) {
    safeMkdir(targetDir, { recursive: true });
  }
  if (!safeExistsSync(targetPath)) {
    const templateBody = readTextFile(templatePath);
    safeWriteFile(
      targetPath,
      `<!-- Instantiated from ${input.proposal.template_ref} -->\n${templateBody}`
    );
  }
  return logicalTarget;
}
