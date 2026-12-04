import { getProjectManagementView } from '@agent/core/project/project-management';
import { loadProjectRecord } from '@agent/core/project/project-registry';
import { resolveScopeContext } from '@agent/core/scope-context';
import { observePipelineScheduleDependencies } from '@agent/core/organization/continuous-operations-sources';
import {
  loadOrganizationProfileAtPath,
  organizationProfilePath,
} from '@agent/core/organization/organization-profile';
import { isValidMemberId, resolveAccountableHuman } from '@agent/core/organization/member-registry';
import { safeExistsSync } from '@agent/core/secure-io';

type ProjectView = ReturnType<typeof getProjectManagementView>;

const rules = [
  {
    id: 'blocked_work',
    title: 'Review blocked work',
    matches: (item: ProjectView['work_items'][number]) => item.status === 'blocked',
  },
  {
    id: 'waiting_review',
    title: 'Review the review queue',
    matches: (item: ProjectView['work_items'][number]) => item.status === 'review',
  },
] as const;

type ProjectRecord = NonNullable<ReturnType<typeof loadProjectRecord>>;

export interface ProjectResponsibleParty {
  party_id: string;
  source: 'project' | 'organization';
}

export type ProjectResponsiblePartyProblem = 'not_human_principal' | 'not_active_member';

export type ProjectResponsiblePartyResolution =
  | { status: 'resolved'; party: ProjectResponsibleParty }
  | {
      status: 'unresolved';
      party: ProjectResponsibleParty;
      problem: ProjectResponsiblePartyProblem;
    }
  | { status: 'missing' };

const HUMAN_PRINCIPAL_PREFIX = 'user:';

/** `user:<member_id>` only: agents, services and synthetic labels are never responsible parties. */
export function isHumanPrincipal(partyId: string): boolean {
  return (
    partyId.startsWith(HUMAN_PRINCIPAL_PREFIX) &&
    isValidMemberId(partyId.slice(HUMAN_PRINCIPAL_PREFIX.length))
  );
}

/**
 * A responsible party is a human principal (`user:<member_id>`) naming an active member with a
 * membership in the project's tenant (any active member for a tenant-less project). Agents,
 * services, placeholders such as `human:operator` and unknown members never qualify.
 */
export function responsiblePartyProblem(
  partyId: string,
  project: Pick<ProjectRecord, 'tenant_slug'>,
  options: { rootDir?: string; member?: typeof resolveAccountableHuman } = {}
): ProjectResponsiblePartyProblem | undefined {
  if (!isHumanPrincipal(partyId)) return 'not_human_principal';
  const member = (options.member ?? resolveAccountableHuman)(partyId, {
    rootDir: options.rootDir,
  });
  if (!member || member.status !== 'active') return 'not_active_member';
  if (
    project.tenant_slug &&
    !member.memberships.some((membership) => membership.tenant_slug === project.tenant_slug)
  )
    return 'not_active_member';
  return undefined;
}

/** The organization's own profile only: never the legacy tenant-root or product default profile. */
function organizationResponsibleParty(
  project: ProjectRecord,
  rootDir?: string
): string | undefined {
  if (!project.tenant_slug || !project.organization_id) return undefined;
  try {
    const file = organizationProfilePath(project.tenant_slug, project.organization_id, rootDir);
    if (!safeExistsSync(file)) return undefined;
    const profile = loadOrganizationProfileAtPath(file);
    const party = profile.accountable_human_resource_id?.trim();
    return profile.organization_id === project.organization_id && party ? party : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Who filed improvement work is assigned to: the project override when set (an invalid override
 * holds rather than silently falling back), else its organization's accountable human, else none.
 */
export function resolveProjectResponsibleParty(
  project: ProjectRecord,
  deps: {
    rootDir?: string;
    organizationParty?: typeof organizationResponsibleParty;
    member?: typeof resolveAccountableHuman;
  } = {}
): ProjectResponsiblePartyResolution {
  const own = project.responsible_party_id?.trim();
  const inherited = own
    ? undefined
    : (deps.organizationParty ?? organizationResponsibleParty)(project, deps.rootDir);
  const party: ProjectResponsibleParty | undefined = own
    ? { party_id: own, source: 'project' }
    : inherited
      ? { party_id: inherited, source: 'organization' }
      : undefined;
  if (!party) return { status: 'missing' };
  const problem = responsiblePartyProblem(party.party_id, project, deps);
  return problem ? { status: 'unresolved', party, problem } : { status: 'resolved', party };
}

/** Rule ids the loop files; a filed item is recognised only by its own dedupe source ref. */
export const PROJECT_OUTER_LOOP_RULE_IDS = [
  'blocked_work',
  'waiting_review',
  'failing_pipeline_schedules',
] as const;

/** One open work item per project and rule. */
export function projectOuterLoopDedupeKey(projectId: string, ruleId: string): string {
  return `project-outer-loop:${projectId}:${ruleId}`;
}

/**
 * Items the loop filed itself are its output, never evidence for another candidate. Metadata is
 * free-form, so the item must also carry the loop's own source ref for the same known rule.
 */
export function isProjectOuterLoopItem(
  item: { source_ref?: string; metadata?: Record<string, unknown> },
  projectId: string
): boolean {
  const tag = item.metadata?.project_outer_loop as { rule_id?: unknown } | undefined;
  const ruleId = typeof tag?.rule_id === 'string' ? tag.rule_id : undefined;
  return Boolean(
    ruleId &&
    (PROJECT_OUTER_LOOP_RULE_IDS as readonly string[]).includes(ruleId) &&
    item.source_ref === projectOuterLoopDedupeKey(projectId, ruleId)
  );
}

/** Read-only project adapter. Uses the managed project view's access checks and scoped records. */
export function previewProjectOuterLoop(
  projectId: string,
  deps: {
    view?: typeof getProjectManagementView;
    project?: typeof loadProjectRecord;
    schedules?: typeof observePipelineScheduleDependencies;
    rootDir?: string;
    selectedScope?: ReturnType<typeof resolveScopeContext>;
    now?: Date;
    organizationParty?: NonNullable<
      Parameters<typeof resolveProjectResponsibleParty>[1]
    >['organizationParty'];
    member?: NonNullable<Parameters<typeof resolveProjectResponsibleParty>[1]>['member'];
  } = {}
) {
  const selected = deps.selectedScope ?? resolveScopeContext();
  const project = (deps.project ?? loadProjectRecord)(projectId, { rootDir: deps.rootDir });
  const scopeMatches = (record: ProjectView['project']) =>
    record.project_id === projectId &&
    selected.tier === record.tier &&
    selected.tenant_slug === record.tenant_slug &&
    selected.organization_id === record.organization_id &&
    (!selected.project_id || selected.project_id === record.project_id);
  if (!project || !scopeMatches(project))
    throw new Error(
      'Select the matching project tier, tenant and organization with pnpm scope use.'
    );
  const view = (deps.view ?? getProjectManagementView)(projectId, deps.rootDir);
  if (!scopeMatches(view.project))
    throw new Error('Project scope changed while collecting observations.');
  if (view.project.status !== project.status)
    throw new Error('Project status changed while collecting observations.');

  const missionIds = new Set(
    [...view.missions, ...view.archived_missions].map((mission) => mission.mission_id)
  );
  const items = view.work_items.filter(
    ({ context }) =>
      context?.project_id === project.project_id &&
      context.tenant_slug === project.tenant_slug &&
      context.organization_id === project.organization_id &&
      (!context.mission_id || missionIds.has(context.mission_id))
  );
  const observedItems = items.filter((item) => !isProjectOuterLoopItem(item, project.project_id));
  const responsibility = resolveProjectResponsibleParty(project, {
    rootDir: deps.rootDir,
    organizationParty: deps.organizationParty,
    member: deps.member,
  });
  // Execution stays human: a future execute admission additionally needs budget and approval policy.
  const execution = {
    status: 'held',
    reason: 'project_outer_loop_execution_policy_required',
    required: ['applicable_budget', 'operation_approval_policy'],
  } as const;
  const enabled = project.status === 'active';
  const now = deps.now ?? new Date();
  const observedAt = now.toISOString();
  const scheduleObservation = (() => {
    if (!enabled) return { status: 'held', rows: [] } as const;
    try {
      return {
        status: 'available',
        rows: (deps.schedules ?? observePipelineScheduleDependencies)(
          project,
          project.pipeline_refs ?? [],
          {
            rootDir: deps.rootDir,
            now,
          }
        ),
      } as const;
    } catch {
      return { status: 'unavailable', rows: [] } as const;
    }
  })();
  const failing = scheduleObservation.rows.filter(({ status }) => status === 'failing');
  return {
    scope: {
      project_id: project.project_id,
      tier: project.tier,
      ...(project.tenant_slug ? { tenant_slug: project.tenant_slug } : {}),
      ...(project.organization_id ? { organization_id: project.organization_id } : {}),
    },
    status: enabled ? 'observation_only' : 'awaiting_active_project',
    admission:
      responsibility.status === 'resolved'
        ? ({
            status: 'filing',
            filing: 'ready',
            responsible_party: responsibility.party,
            execution,
          } as const)
        : responsibility.status === 'unresolved'
          ? ({
              status: 'held',
              reason: 'project_responsible_party_unresolved',
              required: ['project_responsibility_binding'],
              unresolved_party: { ...responsibility.party, problem: responsibility.problem },
              filing: 'held',
              execution,
            } as const)
          : ({
              status: 'held',
              reason: 'project_responsibility_binding_required',
              required: ['project_responsibility_binding'],
              filing: 'held',
              execution,
            } as const),
    policy_scope: project.organization_id
      ? 'organization'
      : project.tenant_slug
        ? 'tenant'
        : 'unbound',
    observed_at: observedAt,
    observed_work_items: observedItems.length,
    schedule_observation: scheduleObservation,
    candidates: enabled
      ? [
          ...rules.flatMap(({ id, title, matches }) => {
            const matching = observedItems.filter(matches);
            return matching.length
              ? [
                  {
                    rule_id: id,
                    title,
                    count: matching.length,
                    evidence_refs: matching
                      .map(({ item_id }) => item_id)
                      .sort()
                      .slice(0, 20)
                      .map((id) => `workitem:${id}`),
                  },
                ]
              : [];
          }),
          ...(failing.length
            ? [
                {
                  rule_id: 'failing_pipeline_schedules',
                  title: 'Investigate failing scheduled pipeline dependencies',
                  count: failing.length,
                  evidence_refs: failing
                    .slice(0, 20)
                    .map(({ schedule_id }) => `schedule:${schedule_id}`),
                },
              ]
            : []),
        ]
      : [],
  };
}
