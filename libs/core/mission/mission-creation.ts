/**
 * libs/core/mission/mission-creation.ts
 * Mission creation and activation helpers.
 */

import type { StorageDataTier } from '../storage-layout.js';
import * as path from 'node:path';
import { composeMissionTeamPlan, writeMissionTeamPlan } from './mission-team-plan-composer.js';
import { resolveCompany, buildCompanyVisionRef } from '../organization/company.js';
import * as pathResolver from '../path-resolver.js';
import {
  findMissionPath,
  missionDir as resolveMissionDir,
  tenantMissionDir,
} from '../path-resolver.js';
import { initializeMissionTeamBindings } from './mission-team-binding.js';
import { ledger } from '../governance/ledger.js';
import { logger } from '../core.js';
import { getRegisteredEnvText, isVitestProcess } from '../foundation/env.js';
import { readTextFile } from '../foundation/text.js';
import { inferMissionOutcomeContract } from '../task/outcome-contract.js';
import { ensureDefaultTenantProfile, resolveTenant } from '../organization/tenant-registry.js';
import {
  loadOrganizationProfile,
  loadOrganizationProfileAtPath,
  resolveTenantOrganizationProfilePath,
} from '../organization/organization-profile.js';
import {
  resolveEffectiveMissionType,
  resolveMissionWorkflowDesign,
} from './mission-workflow-catalog.js';
import { resolveMissionReviewDesign } from './mission-review-gates.js';
import { summarizeMissionClassPlaybook } from './mission-class-playbook.js';
import { consumeIntentGoalHandoff } from '../intent/intent-handoff.js';
import {
  assertSafeRepositoryPath,
  safeExecResult,
  safeExistsSync,
  safeMkdir,
  safeWriteFile,
} from '../secure-io.js';
import { transitionStatus } from './mission-status.js';
import { withExecutionContext } from '../authority.js';
import { getCurrentBranch, getGitHash, initMissionRepo } from './mission-git.js';
import type { MissionGateEvaluation } from './mission-gate-engine.js';
import {
  applyProcessTemplatePlan,
  requireMissionGateActivation,
} from './mission-process-planning.js';
import {
  calculateRequiredTier,
  assertMissionNotArchived,
  checkPrerequisites,
  loadState,
  normalizeRelationships,
  requireMissionDependencies,
  requirePreparedMissionAdmission,
  saveState,
  type KnowledgeInjectionDeclaration,
} from './mission-state.js';
import { syncRoleProcedure } from './mission-governance.js';
import { emitMissionLifecycleIntentSnapshot } from './mission-intent-delta.js';
import type { HumanDecidedBy, MissionState } from './mission-types.js';
import {
  normalizeMissionTenantSlug as normalizeTenantSlug,
  parseMissionVisionRef,
  type MissionVisionRefSummary,
} from './mission-vision-ref.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { nowIso } from '../foundation/time.js';

const MISSION_TEMPLATES_PATH = pathResolver.knowledge('product/governance/mission-templates.json');
const MISSION_TEMPLATES_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/mission-template.schema.json'
);

interface MissionTemplateFile {
  path: string;
  content_template: string;
}

interface MissionTemplate {
  name: string;
  knowledge_injections?: KnowledgeInjectionDeclaration[];
  files: MissionTemplateFile[];
}

export interface MissionTemplateCatalog {
  templates: MissionTemplate[];
}

const missionTemplateCatalog = defineCatalog<MissionTemplateCatalog>({
  id: 'mission-templates',
  path: MISSION_TEMPLATES_PATH,
  schema: MISSION_TEMPLATES_SCHEMA_PATH,
});

export function validateMissionTemplateCatalog(
  value: unknown,
  label = MISSION_TEMPLATES_PATH
): MissionTemplateCatalog {
  return missionTemplateCatalog.validate(value, label);
}

export function loadMissionTemplateCatalog(): MissionTemplateCatalog {
  return missionTemplateCatalog.load();
}

function resolveMissionTemplateFilePath(missionDir: string, templatePath: string): string {
  const basePath = assertSafeRepositoryPath(missionDir, { allowMissingLeaf: true });
  const targetPath = path.resolve(basePath, templatePath);
  if (targetPath !== basePath && !targetPath.startsWith(`${basePath}${path.sep}`)) {
    throw new Error(`Mission template file path escapes mission directory: ${templatePath}`);
  }
  return assertSafeRepositoryPath(targetPath, { allowMissingLeaf: true });
}

export { parseMissionVisionRef, type MissionVisionRefSummary };

export function normalizeMissionVisionRef(
  inputVisionRef: string | undefined,
  tenantSlug: string | undefined,
  rootDir: string
): string {
  const raw = String(inputVisionRef || '').trim();
  if (raw.startsWith('company://') || raw.startsWith('vision://')) {
    return raw;
  }

  // resolveCompany falls back to the active tenant, then 'default'.
  const company = resolveCompany(tenantSlug || null, rootDir);
  const structuredRef = buildCompanyVisionRef(company.tenant_slug);
  if (!raw) {
    return structuredRef;
  }

  return `${structuredRef}?source=${encodeURIComponent(raw)}`;
}

export function requireMissionScopeRegistration(
  scope: {
    tenantSlug?: string;
    organizationId?: string;
  },
  rootDir?: string
): void {
  if (
    !scope.tenantSlug ||
    (getRegisteredEnvText('KYBERION_ENTITY_GOVERNANCE') !== 'enforce' && isVitestProcess())
  ) {
    return;
  }
  resolveTenant(scope.tenantSlug, { rootDir });
  if (!scope.organizationId) return;
  const profile = resolveTenantOrganizationProfilePath(
    scope.tenantSlug,
    scope.organizationId,
    rootDir
  );
  const profileId = profile?.legacy
    ? loadOrganizationProfileAtPath(profile.path).organization_id
    : profile?.organizationId;
  if (profileId !== scope.organizationId)
    throw new Error(
      'Organization is not configured for the selected tenant. Check the organization profile or omit --organization-id.'
    );
}

export function assertFactoryProjectDeliveryMissionScope(input: {
  tier?: StorageDataTier;
  tenantSlug?: string;
  organizationId?: string;
  projectId?: string;
}): void {
  if (
    input.tier !== 'confidential' ||
    !normalizeTenantSlug(input.tenantSlug) ||
    !input.organizationId ||
    !input.projectId
  )
    throw new Error('Factory Project delivery requires an exact confidential Project scope.');
}

export async function createMission(args: {
  id: string;
  tier?: StorageDataTier;
  tenantId?: string;
  /** Organization scope for the canonical work-item context chain. */
  organizationId?: string;
  /**
   * Tenant slug for multi-tenant deployments. When set (and matches the
   * `^[a-z][a-z0-9-]{1,30}$` pattern), the resulting mission-state.json
   * will carry `tenant_slug` so tier-guard and audit-chain enforce
   * cross-tenant isolation.
   */
  tenantSlug?: string;
  missionType?: string;
  visionRef?: string;
  persona?: string;
  relationships?: any;
  rootDir: string;
  /**
   * SO-01: explicit options replacing direct `process.argv` reads. The CLI
   * router (scripts/refactor/mission-controller-router.ts) parses these
   * flags from argv and passes them through; in-process callers (the
   * governed facade, other surfaces) pass them explicitly or accept the
   * deterministic defaults below. Never read `process.argv` in this module.
   */
  ephemeral?: boolean;
  requiresFactoryProjectDelivery?: boolean;
  /** Path to a governed intent-goal handoff file (`--intent-goal <path>`). */
  intentGoal?: string;
}): Promise<void> {
  const {
    id,
    tier = 'confidential',
    tenantId = 'default',
    organizationId,
    tenantSlug: rawTenantSlug,
    missionType = 'development',
    visionRef,
    persona = 'worker',
    relationships = {},
    rootDir,
    ephemeral = false,
    requiresFactoryProjectDelivery,
    intentGoal,
  } = args;
  const tenantSlug = normalizeTenantSlug(rawTenantSlug);
  if (requiresFactoryProjectDelivery)
    assertFactoryProjectDeliveryMissionScope({
      tier,
      tenantSlug,
      organizationId,
      projectId: relationships.project?.project_id,
    });
  if (tier === 'confidential' && !tenantSlug) {
    const policy = getRegisteredEnvText('KYBERION_TENANT_SCOPE_REQUIRED') || 'strict';
    const message =
      `[SCOPE_CONTEXT_INVALID] Confidential mission '${id}' requires --tenant-slug (registered tenant). ` +
      `hint: pass --tenant-slug <registered-slug>, set KYBERION_TENANT, or bind with pnpm onboarding:context bind. ` +
      `For tenant-free repo-internal work, rerun with --tier public.`;
    if (policy === 'strict') throw new Error(message);
    if (policy === 'warn') logger.warn(message);
  }
  if (rawTenantSlug && !tenantSlug) {
    throw new Error(
      `[mission-creation] invalid tenant slug '${rawTenantSlug}'; must match ^[a-z][a-z0-9-]{1,30}$`
    );
  }
  requireMissionScopeRegistration({ tenantSlug, organizationId }, rootDir);
  // The default-tenant bootstrap writes the operator's gitignored personal
  // tier (knowledge/personal/tenants/default.json), which no Vitest sandbox
  // covers; like resolveTenant above, a test run skips it (G18).
  if (!isVitestProcess()) {
    withExecutionContext(
      'knowledge_steward',
      () => ensureDefaultTenantProfile(),
      'ecosystem_architect'
    );
  }

  const upperId = id.toUpperCase();
  assertValidMissionId(upperId);
  assertMissionNotArchived(upperId, { tenantSlug });
  const isEphemeral = ephemeral;
  // IL-01: the surface passes the interpreted intent (utterance + agreed goal)
  // via a governed tmp handoff file; consume (read + delete) it here so the
  // outcome contract reflects the real request. SO-01: the path now arrives
  // as an explicit option (`args.intentGoal`) instead of a direct
  // `process.argv` read — the CLI router extracts `--intent-goal <path>`
  // and passes it through, so in-process callers get deterministic behavior
  // regardless of the host process's argv.
  const intentGoalPath = intentGoal;
  const intentHandoff = intentGoalPath ? consumeIntentGoalHandoff(intentGoalPath) : null;
  const normalizedRelationships = normalizeRelationships(relationships);
  const organizationProfile = loadOrganizationProfile(rootDir);
  const resolvedVisionEarly = normalizeMissionVisionRef(visionRef, tenantSlug, rootDir);
  const effectiveMissionTypeEarly =
    resolveEffectiveMissionType({
      missionType,
      utterance: resolvedVisionEarly,
      // A surface-resolved standard intent (reverse-spec-extraction, …) names
      // its mission type; the create command itself carries no --mission-type.
      intentId: intentHandoff?.origin_intent_id,
    }) ?? missionType;
  const templates = loadMissionTemplateCatalog().templates;
  const template =
    templates.find((entry) => entry.name === effectiveMissionTypeEarly) ||
    templates.find((entry) => entry.name === missionType) ||
    templates[0];

  const finalTier = calculateRequiredTier(template.knowledge_injections || [], tier);
  const missionBaseDir = isEphemeral
    ? pathResolver.active('missions/ephemeral')
    : tenantSlug
      ? tenantMissionDir(upperId, tenantSlug, finalTier)
      : resolveMissionDir(upperId, finalTier);
  const missionDir = assertSafeRepositoryPath(
    isEphemeral ? path.join(missionBaseDir, upperId) : missionBaseDir,
    { allowMissingLeaf: true }
  );

  if (!safeExistsSync(missionDir)) safeMkdir(missionDir, { recursive: true });
  const missionStatePath = assertSafeRepositoryPath(path.join(missionDir, 'mission-state.json'), {
    allowMissingLeaf: true,
  });
  if (safeExistsSync(missionStatePath)) {
    logger.info(`Mission ${upperId} already exists at ${missionDir}.`);
    return;
  }

  // Advisory surface checks (warn-only, never blocking):
  //  - no intent baseline → the intent-drift/verify gates compare against
  //    nothing, so a thin kickoff finishes unexamined (seen in dogfood).
  //  - dirty working tree → commit-bound evidence checks measure HEAD, not
  //    the working tree, and uncommitted changes contaminate reviews/diffs.
  if (!intentHandoff && !isEphemeral) {
    logger.warn(
      `⚠️ [Kickoff] No intent baseline: mission ${upperId} has no --goal/--intent-goal handoff. The intent-drift and verify gates will have nothing to compare — pass --goal at kickoff for governed verification.`
    );
  }
  try {
    // Tracked changes only: untracked artifacts are routine in this repo and
    // don't contaminate commit-bound diffs — counting them would be noise.
    const dirty = safeExecResult('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: rootDir,
    });
    const dirtyCount =
      dirty.status === 0
        ? dirty.stdout.split('\n').filter((line) => line.trim().length > 0).length
        : 0;
    if (dirtyCount > 0) {
      logger.warn(
        `⚠️ [Kickoff] Working tree has ${dirtyCount} uncommitted change(s); commit-bound evidence and review diffs measure HEAD, not the working tree.`
      );
    }
  } catch {
    // not a git checkout or git unavailable — the warning is advisory only
  }

  const gitBranch = getCurrentBranch(rootDir);
  const gitHash = getGitHash(rootDir);
  const now = nowIso();
  const owner = getRegisteredEnvText('USER') || 'famao';
  const resolvedVision = resolvedVisionEarly;

  for (const file of template.files) {
    const content = file.content_template
      .replace(/{MISSION_ID}/g, upperId)
      .replace(/{TENANT_ID}/g, tenantId)
      .replace(/{TYPE}/g, effectiveMissionTypeEarly)
      .replace(/{VISION_REF}/g, resolvedVision)
      .replace(/{PERSONA}/g, persona)
      .replace(/{OWNER}/g, owner)
      .replace(/{BRANCH}/g, gitBranch)
      .replace(/{HASH}/g, gitHash)
      .replace(/{NOW}/g, now);
    safeWriteFile(resolveMissionTemplateFilePath(missionDir, file.path), content);
  }

  const teamPlan = composeMissionTeamPlan({
    missionId: upperId,
    missionType: effectiveMissionTypeEarly,
    tier: finalTier,
    orgRole: persona,
    tenantSlug,
    organizationProfile,
    utterance: resolvedVision,
  });
  writeMissionTeamPlan(missionDir, teamPlan);

  // MO-01: the policy-driven classification (not the free-string mission_type)
  // is the authoritative record; the selected workflow template drives the
  // process phases. Both are persisted into mission-state.json below.
  const classification = teamPlan.mission_classification;
  const effectiveMissionType =
    resolveEffectiveMissionType({
      missionType: effectiveMissionTypeEarly,
      utterance: resolvedVision,
      matchedClassRuleId: classification?.matched_rules.mission_class_rule_id,
      intentId: intentHandoff?.origin_intent_id,
    }) ?? effectiveMissionTypeEarly;
  const workflowDesign = classification
    ? resolveMissionWorkflowDesign({
        missionClass: classification.mission_class,
        deliveryShape: classification.delivery_shape,
        riskProfile: classification.risk_profile,
        stage: classification.stage,
        executionShape: 'mission',
        missionTypeHint: effectiveMissionType,
        utterance: resolvedVision,
      })
    : undefined;
  if (classification && workflowDesign) {
    // How the class should be worked (autonomy posture, stage practice, traps,
    // escalation) travels with the mission so any worker can read it.
    const classPlaybook = summarizeMissionClassPlaybook(
      classification.mission_class,
      classification.stage
    );
    const taskBoardPath = path.join(missionDir, 'TASK_BOARD.md');
    const safeTaskBoardPath = assertSafeRepositoryPath(taskBoardPath, { allowMissingLeaf: true });
    if (safeExistsSync(safeTaskBoardPath)) {
      const board = readTextFile(safeTaskBoardPath);
      const headerLine =
        `> Class: \`${classification.mission_class}\` (risk: ${classification.risk_profile}) · ` +
        `Process: \`${workflowDesign.workflow_id}\` — ${workflowDesign.phases.join(' → ')}\n` +
        `> Playbook: ${classPlaybook.title_ja} / ${classPlaybook.title_en} (\`${classPlaybook.posture}\`)`;
      const lines = board.split('\n');
      lines.splice(1, 0, '', headerLine);
      safeWriteFile(safeTaskBoardPath, lines.join('\n'));
    }

    // The task-board header is a one-line summary; this is the queryable
    // record of how the mission is meant to proceed (workflow pattern/phases
    // + review mode), so later tooling and humans don't have to re-derive it
    // from the classification inputs.
    const reviewDesign = resolveMissionReviewDesign({
      missionClass: classification.mission_class,
      deliveryShape: classification.delivery_shape,
      riskProfile: classification.risk_profile,
      workflowPattern: workflowDesign.pattern,
      stage: classification.stage,
    });
    safeWriteFile(
      assertSafeRepositoryPath(path.join(missionDir, 'mission-workflow.json'), {
        allowMissingLeaf: true,
      }),
      JSON.stringify(
        {
          classification,
          workflow_design: workflowDesign,
          review_design: reviewDesign,
          class_playbook: classPlaybook,
        },
        null,
        2
      )
    );
  }

  // MO-01: when the selected process template declares per-phase default
  // tasks, expand them deterministically into NEXT_TASKS.json + gate
  // definitions so the phases are executable, not just labels.
  if (workflowDesign?.phase_specs) {
    const planResult = applyProcessTemplatePlan({
      missionId: upperId,
      missionDir,
      design: workflowDesign,
      // `when`-guarded optional tasks evaluate against the same signals the
      // classification used, plus the original utterance for keyword guards.
      conditions: {
        missionClass: classification?.mission_class,
        deliveryShape: classification?.delivery_shape,
        riskProfile: classification?.risk_profile,
        intentId: intentHandoff?.origin_intent_id,
        taskType: missionType,
        text: [
          intentHandoff?.source_text,
          intentHandoff?.goal?.summary,
          intentHandoff?.goal?.success_condition,
          resolvedVision,
          missionType,
          upperId,
        ]
          .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          .join('\n'),
      },
    });
    if (planResult.tasks.length > 0) {
      logger.info(
        `📋 [Process] Expanded ${workflowDesign.workflow_id} into ${planResult.tasks.length} tasks (${planResult.gatePaths.length} gates).`
      );
    }
  }

  const evidenceDir = assertSafeRepositoryPath(path.join(missionDir, 'evidence'), {
    allowMissingLeaf: true,
  });
  if (!safeExistsSync(evidenceDir)) {
    safeMkdir(evidenceDir, { recursive: true });
    safeWriteFile(
      assertSafeRepositoryPath(path.join(evidenceDir, '.gitkeep'), { allowMissingLeaf: true }),
      ''
    );
    logger.info(`📁 [Architecture] Created evidence directory for mission ${upperId}.`);
  }

  if (!isEphemeral) {
    initMissionRepo(missionDir, upperId);
  }

  // Initialize volatile working-memory faces (MEMORY.md + NOW.md with sidecar)
  try {
    const { initMissionMemory } = await import(
      /* webpackIgnore: true */
      assertSafeRepositoryPath(
        pathResolver.rootResolve('dist/libs/actuators/working-memory-actuator/src/index.js')
      )
    );
    initMissionMemory({ missionId: upperId, tier: finalTier, dir: missionDir });
    logger.info(`📝 [WorkingMemory] Volatile memory faces initialized for ${upperId}.`);
  } catch {
    // Best-effort: working-memory-actuator may not be compiled yet
  }

  const missionGitHash = !isEphemeral ? getGitHash(missionDir) : 'ephemeral';
  const missionBranch = !isEphemeral ? getCurrentBranch(missionDir) : 'ephemeral';
  const initialState: MissionState & { is_ephemeral?: boolean } = {
    mission_id: upperId,
    ...(requiresFactoryProjectDelivery ? { requires_factory_project_delivery: true as const } : {}),
    mission_type: effectiveMissionType,
    ...(classification ? { classification } : {}),
    ...(workflowDesign
      ? {
          process_template: {
            workflow_id: workflowDesign.workflow_id,
            pattern: workflowDesign.pattern,
            phases: workflowDesign.phases,
            ...(workflowDesign.phase_specs ? { phase_specs: workflowDesign.phase_specs } : {}),
          },
        }
      : {}),
    tier: finalTier,
    status: 'planned',
    execution_mode: 'local',
    is_ephemeral: isEphemeral,
    relationships: normalizedRelationships,
    ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
    ...(organizationId ? { organization_id: organizationId } : {}),
    ...(intentHandoff?.correlation_id ? { correlation_id: intentHandoff.correlation_id } : {}),
    ...(intentHandoff?.origin_intent_id
      ? { origin_intent_id: intentHandoff.origin_intent_id }
      : {}),
    ...(intentHandoff?.origin_utterance_ref
      ? { origin_utterance_ref: intentHandoff.origin_utterance_ref }
      : {}),
    priority: 3,
    org_role: persona,
    confidence_score: 1.0,
    git: {
      branch: missionBranch,
      start_commit: missionGitHash,
      latest_commit: missionGitHash,
      checkpoints: [],
    },
    outcome_contract: inferMissionOutcomeContract({
      missionId: upperId,
      missionType,
      visionRef: resolvedVision,
      ...(intentHandoff
        ? {
            intentGoal: {
              source_text: intentHandoff.source_text,
              summary: intentHandoff.goal?.summary,
              success_condition: intentHandoff.goal?.success_condition,
            },
          }
        : {}),
    }),
    ...(intentHandoff
      ? {
          intent: {
            source_text: intentHandoff.source_text,
            goal_summary: intentHandoff.goal?.summary,
            success_condition: intentHandoff.goal?.success_condition,
            outcome_ids: intentHandoff.outcome_ids,
          },
        }
      : {}),
    history: [
      {
        ts: now,
        event: 'CREATE',
        note: `Mission created in ${finalTier} tier ${isEphemeral ? '(Ephemeral Mode)' : '(Independent Micro-Repo)'}.`,
      },
    ],
  };
  await saveState(upperId, initialState);
  // Staffing binds to the canonical tenant in state, which the template does not carry.
  initializeMissionTeamBindings(missionDir, teamPlan);
  await emitMissionLifecycleIntentSnapshot({
    missionId: upperId,
    stage: 'intake',
    text:
      intentHandoff?.goal?.summary ||
      intentHandoff?.source_text ||
      resolvedVision ||
      `Mission ${upperId} (${missionType})`,
    // Record agreed intent without a model while retaining user provenance
    // so the drift gate still protects handoff-origin missions.
    source: intentHandoff ? 'user_prompt' : 'mission_state',
    extraction: 'canonical_only',
    traceRef: intentHandoff?.correlation_id,
  });

  ledger.record('MISSION_CREATE', {
    mission_id: upperId,
    tier: finalTier,
    type: missionType,
    persona,
    owner,
    is_ephemeral: isEphemeral,
  });

  logger.success(
    `🚀 Mission ${upperId} initialized in ${finalTier} tier from template "${template.name}" (ADF-driven${isEphemeral ? ', Ephemeral' : ''}).`
  );
}

const MISSION_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,63}$/;

/**
 * Mission ids become directory names, git branch material, and task-id
 * prefixes — whitespace or shell-split accidents must fail at creation, not
 * surface later as broken mission dirs.
 */
export function assertValidMissionId(missionId: string): void {
  if (!MISSION_ID_PATTERN.test(missionId)) {
    throw new Error(
      `[mission-creation] invalid mission id '${missionId}'; must match ${MISSION_ID_PATTERN.source} ` +
        `(no spaces — check shell quoting). Convention: <PREFIX>-<TOPIC>-<YYYYMMDD> (e.g. MSN-LOG-OPT-20260930).`
    );
  }
}

/**
 * `start` on an already-created mission cannot change its type: the task list and
 * workflow were generated from the type at `create`. Reject an explicit, differing
 * `--mission-type` instead of silently starting the saved type.
 */
export function assertStartMissionTypeMatches(
  missionId: string,
  savedType: string | undefined,
  requestedType: string | undefined
): void {
  const requested = requestedType?.trim();
  if (!savedType || !requested || requested === savedType) return;
  throw new Error(
    `[MISSION_TYPE_MISMATCH] Mission ${missionId} was created as '${savedType}', not '${requested}' — ` +
      `the type is fixed at create | next: cancel this mission and recreate it with ` +
      `\`pnpm mission create ${missionId} --mission-type ${requested}\`, or start without --mission-type`
  );
}

export async function startMission(args: {
  id: string;
  tier?: StorageDataTier;
  persona?: string;
  tenantId?: string;
  /** Organization scope for the canonical work-item context chain. */
  organizationId?: string;
  tenantSlug?: string;
  missionType?: string;
  visionRef?: string;
  relationships?: any;
  rootDir: string;
  /**
   * SO-01: explicit options replacing direct `process.argv` reads — see
   * `createMission` above. `ephemeral`/`intentGoal` are forwarded to the
   * internal `createMission` call below when the mission does not exist yet
   * (mirrors the CLI's prior implicit behavior: `start` and `create` shared
   * the same process, so `--ephemeral`/`--intent-goal` on the `start`
   * invocation reached `createMission` via `process.argv`).
   */
  force?: boolean;
  ephemeral?: boolean;
  intentGoal?: string;
  /** FD-10 wave 1b: stamped on the ACTIVATE/RESUME history entry. */
  decidedBy?: HumanDecidedBy;
  admissionWorkItem?: string;
  activationSource?: 'gate';
}): Promise<void> {
  const {
    id,
    tier = 'confidential',
    persona = 'worker',
    tenantId = 'default',
    organizationId,
    tenantSlug,
    missionType = 'development',
    visionRef,
    relationships = {},
    rootDir,
    force = false,
    ephemeral,
    intentGoal,
    decidedBy,
    admissionWorkItem,
  } = args;

  if (!id) {
    logger.error(
      'Usage: mission_controller start <MISSION_ID> [--tier <personal|confidential|public>]'
    );
    logger.info(
      '  Preferred: use named options for tier, persona, type, vision, relationships, and --dry-run.'
    );
    return;
  }

  const upperId = id.toUpperCase();
  const normalizedRelationships = normalizeRelationships(relationships);

  let state = loadState(upperId);
  if (!state) assertMissionNotArchived(upperId, { tenantSlug });
  requirePreparedMissionAdmission(state, admissionWorkItem);
  const finalTier = state ? state.tier : tier;
  if (finalTier === 'confidential' && !(state?.tenant_slug?.trim() || tenantSlug)) {
    const policy = getRegisteredEnvText('KYBERION_TENANT_SCOPE_REQUIRED') || 'strict';
    const message =
      `[SCOPE_CONTEXT_INVALID] Confidential mission '${upperId}' requires --tenant-slug (registered tenant) before start. ` +
      `hint: pass --tenant-slug <registered-slug>, set KYBERION_TENANT, or bind with pnpm onboarding:context bind. ` +
      `For tenant-free repo-internal work, rerun with --tier public.`;
    if (policy === 'strict') throw new Error(message);
    if (policy === 'warn') logger.warn(message);
  }

  if (
    state &&
    ((tenantSlug && tenantSlug !== state.tenant_slug) ||
      (organizationId && organizationId !== state.organization_id))
  ) {
    throw new Error('[SCOPE_CONTEXT_INVALID] Startup scope differs from the saved Mission.');
  }
  assertStartMissionTypeMatches(upperId, state?.mission_type, args.missionType);
  requireMissionScopeRegistration(
    {
      tenantSlug: state?.tenant_slug ?? tenantSlug,
      organizationId: state?.organization_id ?? organizationId,
    },
    rootDir
  );

  if (state?.status === 'active') {
    logger.info(`Mission ${upperId} is already active.`);
    return;
  }

  const prerequisites = requireMissionDependencies({
    id: upperId,
    state,
    tenantSlug,
    prerequisites: normalizedRelationships.prerequisites,
    force,
  });

  if (state) transitionStatus(state.status, 'active');
  checkPrerequisites({ tier: finalTier });

  logger.info(`🚀 Activating Mission: ${upperId} (Tier: ${finalTier})...`);

  // Failures before the active state is saved fail the start (non-zero exit,
  // queue keeps the entry). After activation the remaining steps are
  // best-effort: the mission is active, and a rethrow would leave it active
  // while reporting failure — a retry would then hit `active → active`.
  let activated = false;
  let intentBaselineFromStart = false;
  try {
    if (!state) {
      await createMission({
        id: upperId,
        tier: finalTier,
        tenantId,
        ...(tenantSlug ? { tenantSlug } : {}),
        ...(organizationId ? { organizationId } : {}),
        missionType,
        visionRef,
        persona,
        relationships: normalizedRelationships,
        rootDir,
        ephemeral,
        intentGoal,
      });
      state = loadState(upperId);
      if (state) {
        if (admissionWorkItem) {
          const { sealMissionAdmissionActivation } = await import('./mission-admission.js');
          sealMissionAdmissionActivation(upperId, admissionWorkItem, state.tenant_slug, {
            rootDir,
            organizationId: state.organization_id,
            projectId: state.relationships?.project?.project_id,
          });
        }
        state.status = transitionStatus(state.status, 'active');
        state.history.push({
          ts: nowIso(),
          event: 'ACTIVATE',
          note: 'Mission activated.',
          ...(decidedBy ? { decided_by: decidedBy } : {}),
        });
        await saveState(upperId, state);
        activated = true;
        if (admissionWorkItem) {
          const { authorMissionAdmissionBrief } = await import('./mission-admission.js');
          authorMissionAdmissionBrief(upperId, admissionWorkItem, { rootDir });
        }
      }
    } else {
      // A planned mission (`create` without --goal, then `start --goal`) has no
      // intent baseline yet: record the agreed goal now, exactly as `create`
      // would have. An existing baseline is never overwritten here — changing
      // an agreed goal goes through the approval-mediated scope-approve flow.
      const resumeHandoff = intentGoal ? consumeIntentGoalHandoff(intentGoal) : null;
      if (resumeHandoff && !state.intent) {
        const intentGoalFields = {
          source_text: resumeHandoff.source_text,
          summary: resumeHandoff.goal?.summary,
          success_condition: resumeHandoff.goal?.success_condition,
        };
        state.intent = {
          source_text: resumeHandoff.source_text,
          goal_summary: resumeHandoff.goal?.summary,
          success_condition: resumeHandoff.goal?.success_condition,
          outcome_ids: resumeHandoff.outcome_ids,
        };
        state.outcome_contract = inferMissionOutcomeContract({
          missionId: upperId,
          missionType: state.mission_type,
          visionRef: state.vision_ref,
          intentGoal: intentGoalFields,
        });
        if (resumeHandoff.correlation_id && !state.correlation_id)
          state.correlation_id = resumeHandoff.correlation_id;
        if (resumeHandoff.origin_intent_id && !state.origin_intent_id)
          state.origin_intent_id = resumeHandoff.origin_intent_id;
        if (resumeHandoff.origin_utterance_ref && !state.origin_utterance_ref)
          state.origin_utterance_ref = resumeHandoff.origin_utterance_ref;
        state.history.push({
          ts: nowIso(),
          event: 'INTENT_BASELINE',
          note: 'Agreed goal recorded at start (mission was created without one).',
        });
        intentBaselineFromStart = true;
      } else if (resumeHandoff && state.intent) {
        const requested = resumeHandoff.goal?.summary?.trim() || resumeHandoff.source_text?.trim();
        const current = state.intent.goal_summary?.trim() || state.intent.source_text?.trim();
        const requestedCondition = resumeHandoff.goal?.success_condition?.trim();
        if (
          requested !== current ||
          (requestedCondition && requestedCondition !== state.intent.success_condition?.trim())
        ) {
          logger.warn(
            `[mission-creation] start --goal ignored for ${upperId} — the mission already has an agreed goal | next: change it through \`pnpm mission scope-approve ${upperId} --goal … --request-approval\` | evidence: mission-state.json intent.goal_summary`
          );
        }
      }
      if (!state.outcome_contract) {
        state.outcome_contract = inferMissionOutcomeContract({
          missionId: upperId,
          missionType: state.mission_type,
          visionRef: state.vision_ref,
        });
      }
      // MO-01 backward compatibility: missions created before classification
      // persistence get lazily classified on activation.
      if (!state.classification) {
        try {
          const { resolveMissionClassification } = await import('./mission-classification.js');
          const classification = resolveMissionClassification({
            missionTypeHint: state.mission_type,
            shape: 'mission',
            utterance: `${state.mission_type || ''} ${state.vision_ref || ''}`.trim(),
          });
          state.classification = classification;
          state.process_template = (() => {
            const workflow = resolveMissionWorkflowDesign({
              missionClass: classification.mission_class,
              deliveryShape: classification.delivery_shape,
              riskProfile: classification.risk_profile,
              stage: classification.stage,
              executionShape: 'mission',
              missionTypeHint: state.mission_type,
            });
            return {
              workflow_id: workflow.workflow_id,
              pattern: workflow.pattern,
              phases: workflow.phases,
              ...(workflow.phase_specs ? { phase_specs: workflow.phase_specs } : {}),
            };
          })();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.warn(`[mission-creation] lazy classification failed for ${upperId}: ${message}`);
        }
      }
      if (prerequisites.length > 0) {
        state.relationships = { ...(state.relationships || {}), prerequisites };
      }
      if (normalizedRelationships.project) {
        state.relationships = {
          ...(state.relationships || {}),
          project: {
            ...(state.relationships?.project || {}),
            ...normalizedRelationships.project,
          },
        };
      }
      if (normalizedRelationships.track) {
        state.relationships = {
          ...(state.relationships || {}),
          track: {
            ...(state.relationships?.track || {}),
            ...normalizedRelationships.track,
          },
        };
      }
      if (admissionWorkItem) {
        const { sealMissionAdmissionActivation } = await import('./mission-admission.js');
        sealMissionAdmissionActivation(upperId, admissionWorkItem, state.tenant_slug, {
          rootDir,
          organizationId: state.organization_id,
          projectId: state.relationships?.project?.project_id,
        });
      }
      state.status = transitionStatus(state.status, 'active');
      state.history.push({
        ts: nowIso(),
        event: args.activationSource === 'gate' ? 'GATE_ACTIVATE' : 'RESUME',
        note:
          args.activationSource === 'gate'
            ? 'Mission activated on first passed process gate.'
            : 'Mission resumed.',
        ...(decidedBy ? { decided_by: decidedBy } : {}),
      });
      await saveState(upperId, state);
      activated = true;
      if (admissionWorkItem) {
        const { authorMissionAdmissionBrief } = await import('./mission-admission.js');
        authorMissionAdmissionBrief(upperId, admissionWorkItem, { rootDir });
      }
    }

    // CD-10: this bolt's start closes the override window of earlier bolts'
    // reviews in the same decision case (best-effort; never blocks the start).
    if (activated) {
      const { passBoltReviewMilestones } = await import('./mission-bolt-review.js');
      passBoltReviewMilestones(upperId);
    }

    await emitMissionLifecycleIntentSnapshot({
      missionId: upperId,
      stage: 'intake',
      text:
        state?.intent?.goal_summary ||
        state?.intent?.source_text ||
        visionRef ||
        `Start mission ${upperId} (${state?.mission_type ?? missionType})`,
      // A goal agreed at this start keeps user provenance, like `create`, so
      // the drift gate protects it.
      source: intentBaselineFromStart ? 'user_prompt' : 'mission_state',
      // The first agreed goal is the baseline, not a change from the
      // creation placeholder (only reachable when no intent existed).
      ...(intentBaselineFromStart ? { kind: 'origin' as const } : {}),
      extraction: 'canonical_only',
      traceRef: state?.correlation_id,
    });

    const missionPath = findMissionPath(upperId);
    if (missionPath) {
      initMissionRepo(missionPath);
    }

    syncRoleProcedure(upperId, persona);

    ledger.record('MISSION_ACTIVATE', {
      mission_id: upperId,
      branch: state?.git.branch || 'main',
      persona,
    });

    logger.success(`✅ Mission ${upperId} is now ACTIVE (Independent History).`);
  } catch (err: any) {
    if (activated) {
      logger.warn(
        `Mission ${upperId} is active, but a post-activation step failed — ${err.message} ` +
          `| next: fix the cause; the mission is already active, so 'start' is a no-op — redo that step by hand (e.g. 'git init' in the mission directory) | evidence: ${findMissionPath(upperId) || 'mission-state.json'}`
      );
      return;
    }
    logger.error(`Failed to start mission: ${err.message}`);
    // Propagate: callers (CLI exit code, queue dispatch) must see the failure.
    throw err;
  }
}

/** Activate a still-planned mission after a successful eligible gate evaluation. */
export async function activateMissionOnGateProgress(
  missionId: string,
  evaluation: MissionGateEvaluation
): Promise<boolean> {
  const upperId = missionId.toUpperCase();
  const state = loadState(upperId);
  if (!state || state.status !== 'planned') return false;
  requireMissionGateActivation(state, evaluation.gate_id);
  if (evaluation.verdict !== 'pass') return false;
  await startMission({
    id: upperId,
    rootDir: pathResolver.rootDir(),
    persona: state.org_role,
    activationSource: 'gate',
  });
  return true;
}
