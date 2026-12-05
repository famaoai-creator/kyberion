import * as path from 'node:path';
import { knowledgeTextSha256 } from '../knowledge/knowledge-delivery-snapshot.js';
import { resolveScopedLearningRetrieval } from '../knowledge/scoped-learning-retrieval.js';
import { compileScopedContextPack } from '../governance/context-security-scope.js';
import {
  findRelevantPromotedKnowledge,
  PROMOTED_KNOWLEDGE_MIN_SCORE,
  type PromotedKnowledgeEntry,
} from '../knowledge/promoted-knowledge-retrieval.js';
import {
  resolveKnowledgeSlice,
  isKnowledgePathExcluded,
  isKnowledgePathInSearchRoots,
} from '../knowledge/knowledge-slices.js';
import {
  buildTenantKnowledgeScopeSet,
  queryTenantKnowledgeOutcome,
} from '../organization/tenant-knowledge-retrieval.js';
import { getDefaultWorkerEventStream } from '../workforce/worker-event-stream.js';
import {
  findChangedSinceVerified,
  resolveKnowledgeVerification,
} from '../knowledge/knowledge-verification.js';
import { selectRelevantKnowledge } from '../knowledge/knowledge-relevance-judgment.js';
import { judgmentAssistReady } from '../reasoning/judgment-provider-bootstrap.js';
import { loadProjectRecord } from '../project/project-registry.js';
import { pathResolver } from '../path-resolver.js';
import { KNOWLEDGE_TIER_RANK } from '../foundation/knowledge-tier.js';
import { readTextFile } from '../foundation/text.js';
import { assertSafeRepositoryPath, safeExistsSync, safeLstat } from '../secure-io.js';
import type { ScopeContext } from '../scope-context.js';
import type { ProjectOperationalState } from '../project/project-operational-state-registry.js';
import type { WorkItem } from '../workforce/work-coordination.js';
import type {
  LoadKnowledgeHintsInput,
  MissionContextPackKnowledgeHint,
  MissionStateSummary,
  MissionTier,
} from './mission-context-pack-types.js';

export type { LoadKnowledgeHintsInput } from './mission-context-pack-types.js';

export const SCOPE_KNOWLEDGE_BUDGETS: Record<
  'S' | 'M' | 'L',
  { hintLimit: number; contextBudgetChars: number }
> = {
  S: { hintLimit: 2, contextBudgetChars: 4000 },
  M: { hintLimit: 3, contextBudgetChars: 6000 },
  L: { hintLimit: 5, contextBudgetChars: 9000 },
};

export function resolveScopeBudget(scope?: 'S' | 'M' | 'L'): {
  hintLimit: number;
  contextBudgetChars: number;
} {
  return SCOPE_KNOWLEDGE_BUDGETS[scope ?? 'M'] ?? SCOPE_KNOWLEDGE_BUDGETS.M;
}

function normalizeTier(tier: unknown, fallback: MissionTier = 'public'): MissionTier {
  return tier === 'personal' || tier === 'confidential' || tier === 'public' ? tier : fallback;
}

const PINNED_EXCERPT_MAX_CHARS = 400;

function pinnedFrontmatterTitle(text: string): { title?: string; body: string } {
  if (!text.startsWith('---\n')) return { body: text };
  const end = text.indexOf('\n---\n', 4);
  if (end === -1) return { body: text };
  const block = text.slice(4, end);
  const body = text.slice(end + 5);
  const match = block.match(/^title\s*:\s*(.+)$/m);
  const title = match ? match[1].trim().replace(/^["']|["']$/g, '') : undefined;
  return { title, body };
}

function firstMarkdownHeading(text: string): string | undefined {
  const match = text.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : undefined;
}

function truncatePinnedExcerpt(body: string, max = PINNED_EXCERPT_MAX_CHARS): string {
  const trimmed = body.trim();
  const idx = trimmed.indexOf('\n\n');
  const para = idx >= 0 ? trimmed.slice(0, idx) : trimmed;
  return para.replace(/\s+/g, ' ').slice(0, max);
}

function resolveSafePinnedKnowledgePath(repoRelativePath: string, rootDir?: string): string | null {
  const normalized = repoRelativePath.replaceAll('\\', '/');
  if (!normalized.startsWith('knowledge/')) return null;
  const root = path.resolve(rootDir ? path.join(rootDir, 'knowledge') : pathResolver.knowledge());
  const absolute = path.resolve(
    rootDir ? path.join(rootDir, normalized) : pathResolver.rootResolve(normalized)
  );
  const relative = path.relative(root, absolute).replaceAll('\\', '/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    return null;
  }
  // Validate all ancestors without requesting metadata authority on tenantless
  // structural tier prefixes. The owned leaf still uses normal secure I/O.
  return assertSafeRepositoryPath(absolute, { allowMissingLeaf: true });
}

function loadPinnedKnowledgeHint(
  repoRelativePath: string,
  rootDir?: string,
  consumerScope?: ScopeContext
): MissionContextPackKnowledgeHint | null {
  repoRelativePath = path.posix.normalize(repoRelativePath.replaceAll('\\', '/'));
  try {
    const abs = resolveSafePinnedKnowledgePath(repoRelativePath, rootDir);
    if (!abs) return null;
    if (!safeExistsSync(abs)) return null;
    if (!safeLstat(abs).isFile()) return null;
    const raw = readTextFile(abs);
    const frontmatter = raw.startsWith('---\n') ? raw.slice(4, raw.indexOf('\n---\n', 4)) : '';
    const learning = resolveScopedLearningRetrieval({
      documentPath: repoRelativePath,
      sourceSha256: knowledgeTextSha256(raw),
      consumerScope,
      candidateId: frontmatter
        .match(/^candidate_id:\s*(.+)$/m)?.[1]
        ?.trim()
        .replace(/^["']|["']$/g, ''),
      scopeText: frontmatter.match(/^scope:\s*(.+)$/m)?.[1]?.trim(),
    });
    if (learning.governed && !learning.publication) return null;
    const { title: frontmatterTitle, body } = pinnedFrontmatterTitle(raw);
    const bodyWithoutHeading = body.replace(/^#\s+.+\n/, '');
    const title = frontmatterTitle || firstMarkdownHeading(body) || path.basename(repoRelativePath);
    return {
      path: repoRelativePath,
      title,
      excerpt: truncatePinnedExcerpt(bodyWithoutHeading),
      source_sha256: knowledgeTextSha256(raw),
      ...(learning.publication ? { learning_publication: learning.publication } : {}),
      tags: [],
    };
  } catch {
    return null;
  }
}

const GOVERNANCE_PHASES: ReadonlySet<string> = new Set([
  'alignment',
  'execution',
  'onboarding',
  'recovery',
  'review',
]);

export function deriveGovernancePhaseFromMissionState(
  missionState: MissionStateSummary,
  workItem?: WorkItem | null
): string | undefined {
  const metadataPhase =
    workItem?.metadata && typeof workItem.metadata === 'object'
      ? String((workItem.metadata as Record<string, unknown>).phase || '').trim()
      : '';
  if (metadataPhase && GOVERNANCE_PHASES.has(metadataPhase)) return metadataPhase;

  switch (missionState.status) {
    case 'planned':
      return 'alignment';
    case 'active':
      return 'execution';
    case 'validating':
    case 'distilling':
    case 'completed':
    case 'archived':
      return 'review';
    case 'paused':
    case 'failed':
      return 'recovery';
    default:
      return undefined;
  }
}

/**
 * The work item's project, or undefined when it only carries the mission id:
 * dispatch fills `project_id` with the mission id for project-less missions,
 * and treating that as a project scopes retrieval and the security gate to
 * `projects/<mission>/missions/<mission>` instead of the mission's own path.
 */
export function workItemProjectId(
  workItem: WorkItem | null | undefined,
  missionId: string
): string | undefined {
  const value = String(workItem?.context?.project_id || workItem?.project_id || '').trim();
  return value && value !== missionId ? value : undefined;
}

/** Check the supplied records before using their content as retrieval or prompt input. */
export function assertContextPackInputLineage(
  input: Pick<LoadKnowledgeHintsInput, 'missionState' | 'projectState' | 'workItem' | 'taskSession'>
): void {
  const { missionState, projectState, workItem, taskSession } = input;
  const missionProject = missionState.relationships?.project;
  const work = workItem?.context;
  const session = taskSession?.project_context;
  const flatWorkProject =
    workItem?.project_id === missionState.mission_id ? undefined : workItem?.project_id;
  const bindings = {
    tenant_slug: [
      missionState.tenant_slug ?? missionState.tenant_id,
      projectState?.tenant_slug,
      work?.tenant_slug,
      session?.tenant_slug,
    ],
    organization_id: [
      missionState.organization_id,
      missionProject?.organization_id,
      projectState?.metadata?.organization_id,
      work?.organization_id,
    ],
    project_id: [
      missionProject?.project_id,
      projectState?.project_id,
      work?.project_id,
      flatWorkProject,
      session?.project_id,
    ],
    mission_id: [missionState.mission_id, work?.mission_id],
  };
  for (const [key, values] of Object.entries(bindings)) {
    const known = new Set<string>();
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) known.add(value.trim());
    }
    if (known.size > 1) {
      throw new Error(`[CONTEXT_PACK_LINEAGE_CONFLICT] ${key} differs across source records`);
    }
  }
  const missionTier = KNOWLEDGE_TIER_RANK[missionState.tier];
  if (
    [projectState?.tier, session?.tier].some(
      (tier) => tier && KNOWLEDGE_TIER_RANK[tier] > missionTier
    )
  ) {
    throw new Error('[CONTEXT_PACK_LINEAGE_CONFLICT] a source tier exceeds the mission tier');
  }
}

function tenantSlugFromContext(input: {
  missionState: MissionStateSummary;
  projectState?: ProjectOperationalState | null;
}): string | undefined {
  const slug = String(
    input.missionState.tenant_slug || input.projectState?.tenant_slug || ''
  ).trim();
  if (!slug || slug === 'shared') return undefined;
  return slug;
}

export function organizationIdFromContext(input: {
  missionState: MissionStateSummary;
  projectState?: ProjectOperationalState | null;
}): string | undefined {
  const fromMission = input.missionState.relationships?.project?.organization_id;
  const fromProject = input.projectState?.metadata?.organization_id;
  const projectId = String(
    input.projectState?.project_id || input.missionState.relationships?.project?.project_id || ''
  ).trim();
  const projectRecord = projectId ? loadProjectRecord(projectId) : null;
  const missionTenant = String(input.missionState.tenant_slug || '').trim();
  const registryMatchesScope = Boolean(
    projectRecord &&
    projectRecord.tier === input.missionState.tier &&
    (!missionTenant || projectRecord.tenant_slug === missionTenant)
  );
  const fromRegistry = registryMatchesScope ? projectRecord?.organization_id : undefined;
  const value = String(
    input.missionState.organization_id || fromRegistry || fromMission || fromProject || ''
  ).trim();
  return value || undefined;
}

function tenantSlugForKnowledgeRetrieval(input: {
  missionState: MissionStateSummary;
  projectState?: ProjectOperationalState | null;
}): string | undefined {
  if (normalizeTier(input.missionState.tier) !== 'confidential') return undefined;
  return tenantSlugFromContext(input);
}

/**
 * The tenant that may read `knowledge/confidential/common/` in this pack, or
 * undefined. `common/` is the one shared confidential prefix: a registered,
 * non-strict tenant reads it (the same decision tenant retrieval makes), a
 * strict-isolation or unresolvable tenant does not.
 */
export function commonKnowledgeGrantTenant(input: {
  tier: MissionTier;
  tenantSlug?: string;
  tenantKnowledgeRootDir?: string;
}): string | undefined {
  const slug = String(input.tenantSlug || '').trim();
  if (input.tier !== 'confidential' || !slug || slug === 'shared') return undefined;
  const scopeSet = buildTenantKnowledgeScopeSet(
    slug,
    input.tenantKnowledgeRootDir ? { rootDir: input.tenantKnowledgeRootDir } : {}
  );
  return scopeSet && !scopeSet.strictIsolation ? slug : undefined;
}

export function knowledgeHintFragment(
  hint: MissionContextPackKnowledgeHint,
  index: number,
  options: { commonGrantTenant?: string } = {}
) {
  const normalized = hint.path.replace(/\\/g, '/');
  const confidential = normalized.match(/(?:^|\/)confidential\/([^/]+)/);
  const customer = normalized.match(/(?:^|\/)customer\/([^/]+)/);
  const pathTenant = confidential?.[1] || customer?.[1];
  // A common doc carries no tenant of its own; stamping the granted reader's
  // tenant lets the scope gate admit it for exactly that reader.
  const tenant =
    confidential?.[1] === 'common' && !customer ? options.commonGrantTenant : pathTenant;
  // Anything under knowledge/personal/ is personal-tier; labelling it public
  // would let a pinned personal doc through the gate for any mission.
  const personal = /(?:^|\/)knowledge\/personal\//.test(normalized);
  const sourceTier: MissionTier = personal
    ? 'personal'
    : confidential || customer
      ? 'confidential'
      : 'public';
  const organization = normalized.match(/\/organizations\/([^/]+)/)?.[1];
  const project = normalized.match(/\/projects\/([^/]+)/)?.[1];
  const mission = normalized.match(/\/missions\/([^/]+)/)?.[1];
  const task = normalized.match(/\/tasks\/([^/]+)/)?.[1];
  const session = normalized.match(/\/sessions\/([^/]+)/)?.[1];
  return {
    fragment_id: `knowledge-hint-${index}`,
    source_ref: hint.path,
    source_tier: sourceTier,
    ...(tenant && tenant !== 'common' ? { tenant_slug: tenant } : {}),
    ...(organization ? { organization_id: organization } : {}),
    ...(project ? { project_id: project } : {}),
    ...(mission ? { mission_id: mission } : {}),
    ...(task ? { task_id: task } : {}),
    ...(session ? { session_id: session } : {}),
    content: hint,
  };
}

function mergeTenantKnowledgeHints(input: {
  promoted: MissionContextPackKnowledgeHint[];
  tenant: MissionContextPackKnowledgeHint[];
  cap: number;
  deliveredPaths: ReadonlySet<string>;
}): MissionContextPackKnowledgeHint[] {
  const out: MissionContextPackKnowledgeHint[] = [];
  const seen = new Set(input.deliveredPaths);
  let d = 0;
  let t = 0;
  while (out.length < input.cap && (d < input.promoted.length || t < input.tenant.length)) {
    const promotedHead = input.promoted[d];
    const tenantHead = input.tenant[t];
    let takeTenant: boolean;
    if (!promotedHead) takeTenant = true;
    else if (!tenantHead) takeTenant = false;
    else takeTenant = (tenantHead.score ?? 0) >= (promotedHead.score ?? 0);
    const next = takeTenant ? tenantHead! : promotedHead!;
    if (takeTenant) t += 1;
    else d += 1;
    if (seen.has(next.path)) continue;
    seen.add(next.path);
    out.push(next);
  }
  return out;
}

/** Provider-wide fit key for the per-candidate `knowledge.relevant.<id>` questions. */
const KNOWLEDGE_RELEVANCE_QUESTION = 'knowledge.relevant';

/**
 * Narrow retrieved hints with a *calibrated* relevance judgment. Pinned hints
 * are never dropped, and anything short of a judgment — nothing calibrated
 * (no provider is asked then), no answer, an error — returns `hints` itself,
 * so the pack is unchanged until a fit lands.
 */
export async function narrowKnowledgeHintsWithJudgment(
  hints: MissionContextPackKnowledgeHint[],
  input: { task: string; tier: MissionTier; tenantSlug?: string; pinnedPaths?: ReadonlySet<string> }
): Promise<MissionContextPackKnowledgeHint[]> {
  if (hints.length <= 1 || !input.task.trim()) return hints;
  if (!judgmentAssistReady(KNOWLEDGE_RELEVANCE_QUESTION)) return hints;
  try {
    const result = await selectRelevantKnowledge({
      candidates: hints.map((hint) => ({
        id: hint.path,
        title: hint.title,
        excerpt: hint.excerpt,
        pinned: input.pinnedPaths?.has(hint.path) ?? false,
      })),
      task: input.task,
      tier: input.tier,
      ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
    });
    if (result.source !== 'judgment') return hints;
    const kept = new Set(result.kept.map((candidate) => candidate.id));
    return hints.filter((hint) => kept.has(hint.path));
  } catch {
    return hints;
  }
}

export async function loadKnowledgeHintsIfPossible(
  input: LoadKnowledgeHintsInput
): Promise<MissionContextPackKnowledgeHint[]> {
  try {
    assertContextPackInputLineage(input);
  } catch {
    // Advisory lookup contributes no knowledge when its inputs disagree.
    // The pack builder still refuses the same conflict before assembly.
    return [];
  }
  const topic = [
    input.missionState.mission_type,
    input.teamRole,
    input.projectState?.name,
    input.projectState?.summary,
    input.trackRecord?.name,
    input.workItem?.title,
    input.workItem?.description,
    input.taskSession?.goal?.summary,
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join(' ');
  if (!topic) return [];

  const phase =
    input.phase ?? deriveGovernancePhaseFromMissionState(input.missionState, input.workItem);
  const sliceTenant = tenantSlugFromContext(input);
  const sliceProject = String(
    input.projectState?.project_id ||
      input.missionState.relationships?.project?.project_id ||
      workItemProjectId(input.workItem, input.missionState.mission_id) ||
      ''
  ).trim();
  const sliceOrganization = organizationIdFromContext(input);

  const slice = resolveKnowledgeSlice({
    teamRole: input.teamRole,
    phase,
    missionType: input.missionState.mission_type,
    ...(sliceTenant ? { tenant: sliceTenant } : {}),
    ...(sliceProject ? { project: sliceProject } : {}),
    slicesPath: input.knowledgeSlicesPath,
  });

  const consumerScope: ScopeContext = {
    tier: normalizeTier(input.missionState.tier),
    ...(sliceTenant ? { tenant_slug: sliceTenant } : {}),
    ...(sliceOrganization ? { organization_id: sliceOrganization } : {}),
    ...(sliceProject ? { project_id: sliceProject } : {}),
    mission_id: input.missionState.mission_id,
    ...(input.workItem?.item_id ? { task_id: input.workItem.item_id } : {}),
  };
  const commonGrantTenant = commonKnowledgeGrantTenant({
    tier: consumerScope.tier,
    tenantSlug: sliceTenant,
    tenantKnowledgeRootDir: input.tenantKnowledgeRootDir,
  });
  const admitted = (hints: MissionContextPackKnowledgeHint[]) =>
    compileScopedContextPack(
      {
        ...consumerScope,
        tenant_slug: sliceTenant || 'default',
        read_tiers: consumerScope.tier === 'public' ? ['public'] : ['public', consumerScope.tier],
        write_tier: consumerScope.tier,
        mission_id: input.missionState.mission_id,
        purpose: input.teamRole || 'knowledge-retrieval',
      },
      hints.map((hint, index) => knowledgeHintFragment(hint, index, { commonGrantTenant }))
    ).fragments.map((fragment) => fragment.content);
  const hintLimit = resolveScopeBudget(input.estimatedScope).hintLimit;
  const pinnedHints: MissionContextPackKnowledgeHint[] = [];
  for (const pinnedPath of slice.pinned) {
    if (pinnedHints.length >= hintLimit) break;
    const hint = loadPinnedKnowledgeHint(
      pinnedPath,
      pinnedPath.startsWith('knowledge/confidential/') ? input.tenantKnowledgeRootDir : undefined,
      consumerScope
    );
    if (hint) pinnedHints.push(...admitted([hint]));
  }

  // Verification is tenant-level for confidential work, shared for public.
  const verificationTenant = tenantSlugForKnowledgeRetrieval(input);
  const verificationScope: ScopeContext | undefined = verificationTenant
    ? { tier: 'confidential', tenant_slug: verificationTenant }
    : undefined;
  // Mechanical delivery: a document this project relied on in a successful
  // run has changed since, and the new text has not worked yet. Deliver it
  // regardless of topic match (one at most), so the worker re-checks it.
  if (pinnedHints.length < hintLimit) {
    const alreadyPinned = new Set(pinnedHints.map((hint) => hint.path));
    for (const changed of findChangedSinceVerified({
      scope: verificationScope,
      ...(sliceProject ? { projectId: sliceProject } : {}),
      limit: 1,
      ...(input.tenantKnowledgeRootDir ? { rootDir: input.tenantKnowledgeRootDir } : {}),
    })) {
      if (alreadyPinned.has(changed.document_path)) continue;
      const hint = loadPinnedKnowledgeHint(
        changed.document_path,
        input.tenantKnowledgeRootDir,
        consumerScope
      );
      if (hint)
        pinnedHints.push(...admitted([{ ...hint, delivered_because: 'changed_since_verified' }]));
    }
  }
  const annotate = (hints: MissionContextPackKnowledgeHint[]) => {
    const verification = resolveKnowledgeVerification(
      hints.map((hint) => hint.path),
      verificationScope,
      input.tenantKnowledgeRootDir,
      new Map(hints.map((hint) => [hint.path, hint.source_sha256?.slice(0, 16)]))
    );
    return hints.map((hint) => {
      const resolved = verification.get(hint.path);
      return resolved ? { ...hint, verification: resolved } : hint;
    });
  };

  const remaining = hintLimit - pinnedHints.length;
  if (remaining <= 0) return annotate(pinnedHints);
  // A calibrated judgment can only drop hints, so give it a wider candidate
  // pool and cap afterwards; otherwise narrowing would leave the pack under
  // its budget. Without a judgment the pool is exactly the budget, as before.
  const judging = judgmentAssistReady(KNOWLEDGE_RELEVANCE_QUESTION);
  const candidateCap = judging ? remaining * 2 : remaining;
  const pinnedPaths = new Set(pinnedHints.map((hint) => hint.path));
  const narrow = async (hints: MissionContextPackKnowledgeHint[]) => {
    const kept = await narrowKnowledgeHintsWithJudgment(admitted(hints), {
      task: topic,
      tier: normalizeTier(input.missionState.tier),
      ...(sliceTenant ? { tenantSlug: sliceTenant } : {}),
      pinnedPaths,
    });
    if (!judging) return kept;
    let unpinned = 0;
    return kept.filter((hint) => pinnedPaths.has(hint.path) || unpinned++ < remaining);
  };

  // One containment scope for both lanes: the tenant index only scans the
  // organization/project subtrees named here, so dropping them would hide
  // knowledge placed at its canonical project path from the mission.
  const tenantSlug = tenantSlugForKnowledgeRetrieval(input);
  const retrievalScope: ScopeContext | undefined = tenantSlug
    ? {
        tier: 'confidential',
        tenant_slug: tenantSlug,
        ...(sliceOrganization ? { organization_id: sliceOrganization } : {}),
        ...(sliceProject ? { project_id: sliceProject } : {}),
        mission_id: input.missionState.mission_id,
      }
    : undefined;

  // D8: promoted records (evolution/*/generated) reach later work by
  // relevance through the knowledge index, admitted by the reader's scope.
  // Tenant-scoped promoted records arrive through the tenant lane below.
  const searchLimit = slice.exclude.length > 0 ? candidateCap * 2 : candidateCap;
  const relevant = await findRelevantPromotedKnowledge({
    topic,
    limit: searchLimit,
    minScore: PROMOTED_KNOWLEDGE_MIN_SCORE,
    scope: retrievalScope ?? {
      tier: consumerScope.tier,
      mission_id: input.missionState.mission_id,
    },
    ...(input.tenantKnowledgeRootDir ? { rootDir: input.tenantKnowledgeRootDir } : {}),
  });

  const filtered =
    slice.exclude.length > 0
      ? relevant.filter((entry) => !isKnowledgePathExcluded(entry.path, slice.exclude))
      : relevant;

  const prioritized =
    slice.searchRoots.length > 0
      ? [
          ...filtered.filter((entry) =>
            isKnowledgePathInSearchRoots(entry.path, slice.searchRoots)
          ),
          ...filtered.filter(
            (entry) => !isKnowledgePathInSearchRoots(entry.path, slice.searchRoots)
          ),
        ]
      : filtered;

  const promotedHints = prioritized.map((entry: PromotedKnowledgeEntry) => ({
    path: entry.path,
    title: entry.title,
    excerpt: entry.excerpt,
    ...(entry.source_sha256 ? { source_sha256: entry.source_sha256 } : {}),
    tags: entry.tags,
    score: entry.score,
  }));

  let tenantHints: MissionContextPackKnowledgeHint[] = [];
  if (tenantSlug && retrievalScope) {
    const tenantFetchLimit = slice.exclude.length > 0 ? candidateCap * 2 : candidateCap;
    const retrieval = await queryTenantKnowledgeOutcome({
      tenantSlug,
      topic,
      limit: tenantFetchLimit,
      scope: retrievalScope,
      ...(input.tenantKnowledgeRootDir ? { rootDir: input.tenantKnowledgeRootDir } : {}),
    });
    try {
      getDefaultWorkerEventStream().emit(
        'status_update',
        {
          knowledge_retrieval: retrieval.status,
          reason: retrieval.reason,
          partial: retrieval.partial,
          hit_count: retrieval.hits.length,
        },
        { mission_id: input.missionState.mission_id }
      );
    } catch {
      /* observability must not widen scope or block pack construction */
    }
    const tenantHits = retrieval.hits;
    tenantHints = tenantHits
      .filter((hit) => !isKnowledgePathExcluded(hit.path, slice.exclude))
      .map((hit) => ({
        path: hit.path,
        title: hit.title,
        excerpt: hit.excerpt,
        ...(hit.source_sha256 ? { source_sha256: hit.source_sha256 } : {}),
        ...(hit.learning_publication ? { learning_publication: hit.learning_publication } : {}),
        tags: hit.tags,
        score: hit.score,
      }));
  }

  if (tenantHints.length === 0) {
    return annotate(await narrow([...pinnedHints, ...promotedHints.slice(0, candidateCap)]));
  }

  const merged = mergeTenantKnowledgeHints({
    promoted: promotedHints,
    tenant: tenantHints,
    cap: candidateCap,
    deliveredPaths: new Set(pinnedHints.map((hint) => hint.path)),
  });
  return annotate(await narrow([...pinnedHints, ...merged]));
}
