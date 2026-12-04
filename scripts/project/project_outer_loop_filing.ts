import { withLockSync } from '@agent/core/foundation/lock-utils';
import { createWorkItem, listWorkItems } from '@agent/core/workforce/work-coordination';
import {
  isProjectOuterLoopItem,
  previewProjectOuterLoop,
  projectOuterLoopDedupeKey,
} from './project_outer_loop_preview.js';

export { projectOuterLoopDedupeKey };

type Preview = ReturnType<typeof previewProjectOuterLoop>;
type Candidate = Preview['candidates'][number];

/** Work the responsible party has not closed yet; a closed item lets a recurrence be filed again. */
const OPEN_STATUSES = ['backlog', 'ready', 'in_progress', 'blocked', 'review'] as const;

export interface ProjectOuterLoopFilingRow {
  rule_id: string;
  disposition: 'filed' | 'existing';
  work_item_id: string;
}

function describe(candidate: Candidate, observedAt: string): string {
  return [
    `${candidate.title}: ${candidate.count} observed at ${observedAt}.`,
    'Filed by the project outer loop for a human to decide and carry out; nothing was started.',
    `Evidence: ${candidate.evidence_refs.join(', ')}`,
  ].join('\n');
}

/**
 * Files each improvement candidate as a backlog work item assigned to the resolved responsible
 * party. Never claims, starts or dispatches the work. Re-running reuses the open item per rule.
 */
export function fileProjectOuterLoop(
  projectId: string,
  deps: Parameters<typeof previewProjectOuterLoop>[1] & {
    create?: typeof createWorkItem;
    list?: typeof listWorkItems;
    lock?: <T>(resourceId: string, fn: () => T) => T;
  } = {}
) {
  const report = previewProjectOuterLoop(projectId, deps);
  const { admission, scope } = report;
  if (admission.filing !== 'ready')
    return { ...report, filing: { status: 'held' as const, items: [] } };
  const party = admission.responsible_party;
  const lock = deps.lock ?? withLockSync;
  const list = deps.list ?? listWorkItems;
  const create = deps.create ?? createWorkItem;
  const items = lock(`project-outer-loop-${scope.project_id}`, () => {
    const open = list(
      { projectIds: [scope.project_id], status: [...OPEN_STATUSES] },
      { rootDir: deps.rootDir }
    );
    return report.candidates.map((candidate): ProjectOuterLoopFilingRow => {
      const dedupeKey = projectOuterLoopDedupeKey(scope.project_id, candidate.rule_id);
      const existing = open.find(
        (item) =>
          item.source_ref === dedupeKey &&
          isProjectOuterLoopItem(item, scope.project_id) &&
          item.context?.project_id === scope.project_id &&
          item.context?.tenant_slug === scope.tenant_slug &&
          item.context?.organization_id === scope.organization_id
      );
      if (existing)
        return {
          rule_id: candidate.rule_id,
          disposition: 'existing',
          work_item_id: existing.item_id,
        };
      const item = create({
        title: candidate.title,
        description: describe(candidate, report.observed_at),
        status: 'backlog',
        source: 'local',
        sourceRef: dedupeKey,
        projectId: scope.project_id,
        assigneeUserId: party.party_id,
        context: {
          ...(scope.tenant_slug ? { tenant_slug: scope.tenant_slug } : {}),
          ...(scope.organization_id ? { organization_id: scope.organization_id } : {}),
          project_id: scope.project_id,
          work_shape: 'routine_operation',
        },
        metadata: {
          project_outer_loop: {
            dedupe_key: dedupeKey,
            rule_id: candidate.rule_id,
            count: candidate.count,
            evidence_refs: candidate.evidence_refs,
            observed_at: report.observed_at,
            responsible_party_source: party.source,
          },
        },
        rootDir: deps.rootDir,
      });
      return { rule_id: candidate.rule_id, disposition: 'filed', work_item_id: item.item_id };
    });
  });
  return { ...report, filing: { status: 'filed' as const, items } };
}
