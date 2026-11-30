import type { MissionState } from './mission-types.js';
import type { WorkItem } from '../workforce/work-coordination-types.js';
import {
  invalidateConvergence,
  readMissionConvergenceImplementation,
  readScopedDevelopmentConvergenceReceipt,
} from './mission-development-convergence.js';

interface DevelopmentPublication {
  mission: MissionState;
  item: WorkItem;
  cwd: string;
  assertCurrent?: () => void;
}

type RevertProof = { revert_commit: string; publication_head: string };

/** Check a predecessor of the same admitted Project before a managed owner advances its successor. */
export async function observeManagedPredecessorRevert(input: {
  missionId: string;
  predecessorItemId: string;
  projectId: string;
  scope: { tier: MissionState['tier']; tenant_slug?: string; organization_id: string };
  cwd: string;
  assertCurrent: () => void;
}): Promise<RevertProof | null> {
  const { loadMissionStateIncludingArchive } = await import('./mission-state.js');
  const { getWorkItem } = await import('../workforce/work-coordination.js');
  const { currentExecutionScope } = await import('../foundation/execution-scope.js');
  input.assertCurrent();
  const caller = currentExecutionScope();
  if (!caller || caller.tenantSlug !== input.scope.tenant_slug ||
    caller.organizationId !== input.scope.organization_id)
    throw new Error('Published predecessor observation requires the admitted organization scope.');
  const mission = loadMissionStateIncludingArchive(input.missionId, { tenantSlug: input.scope.tenant_slug });
  const predecessor = getWorkItem(input.predecessorItemId);
  if (!mission || !predecessor ||
    mission.mission_id !== input.missionId || predecessor.context?.mission_id !== mission.mission_id ||
    mission.tier !== input.scope.tier || mission.tenant_slug !== input.scope.tenant_slug ||
    mission.organization_id !== input.scope.organization_id ||
    mission.relationships?.project?.project_id !== input.projectId)
    throw new Error('Published predecessor does not match the admitted Project scope.');
  const item = readMissionConvergenceImplementation(predecessor, mission.tier, getWorkItem, true);
  if (!item) throw new Error('Published predecessor convergence evidence is unavailable.');
  return observePublishedDevelopmentRevert({ mission, item, cwd: input.cwd, assertCurrent: input.assertCurrent });
}

/** Observe a revert on the original publication remote without mutating Git. */
export async function reconcilePublishedDevelopmentRevert(
  input: DevelopmentPublication & { revertCommit: string }
): Promise<RevertProof> {
  const proof = await observePublishedDevelopmentRevert(input, input.revertCommit);
  if (!proof) throw new Error('Published revert could not be verified on the original main branch.');
  return proof;
}

/** Discover and verify revert commits in the observed publication history. */
export async function discoverPublishedDevelopmentRevert(
  input: DevelopmentPublication
): Promise<RevertProof | null> {
  return observePublishedDevelopmentRevert(input);
}

async function observePublishedDevelopmentRevert(
  input: DevelopmentPublication,
  explicitCommit?: string
): Promise<RevertProof | null> {
  const { assertMissionOwnerPath } = await import('./mission-git.js');
  assertMissionOwnerPath('reconcile a published development revert');
  const { mission, item, cwd, assertCurrent } = input;
  assertCurrent?.();
  const receipt = readScopedDevelopmentConvergenceReceipt(mission, item);
  if (!receipt || (explicitCommit !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(explicitCommit)))
    throw new Error('Published revert requires the exact Project convergence receipt.');
  if (receipt.invalidated?.reason === 'published_revert') {
    if (explicitCommit !== undefined && receipt.invalidated.revert_commit !== explicitCommit)
      throw new Error('Published revert conflicts with existing evidence.');
    return {
      revert_commit: receipt.invalidated.revert_commit,
      publication_head: receipt.invalidated.publication_head,
    };
  }
  if (receipt.invalidated)
    throw new Error('Project development convergence was already invalidated.');
  const remote = URL.parse(receipt.repository_url);
  if (
    !remote ||
    remote.protocol !== 'https:' ||
    remote.username ||
    remote.password ||
    remote.search ||
    remote.hash
  )
    throw new Error('Published revert requires the original HTTPS publication repository.');
  const [
    { assertVcsCwdScope },
    { readGitRemotePublicationHead },
    { DEVELOPMENT_REVERT_CANDIDATE_LIMIT, findDevelopmentRevertCandidates, verifyExactDevelopmentRevert },
    { vcsDefaultRunner },
  ] = await Promise.all([
    import('../vcs/cwd-scope.js'),
    import('../vcs/git-publication-source.js'),
    import('./mission-development-git.js'),
    import('../vcs/vcs-backend.js'),
  ]);
  assertVcsCwdScope(cwd);
  assertCurrent?.();
  const readMain = () =>
    readGitRemotePublicationHead(cwd, receipt.repository_url, vcsDefaultRunner, 'refs/heads/main');
  const head = readMain();
  if (!head.verified || !head.head)
    throw new Error('Published revert could not be verified on the original main branch.');
  const publication = { cwd, mergeCommit: receipt.merge_commit, publicationHead: head.head };
  const candidates = explicitCommit
    ? [explicitCommit]
    : findDevelopmentRevertCandidates(publication).reverse();
  const revertCommit = candidates.find((candidate) => verifyExactDevelopmentRevert({
    ...publication,
    revertCommit: candidate,
    historical: explicitCommit === undefined,
  }));
  if (!revertCommit && !assertCurrent) return null;
  if (!revertCommit && candidates.length >= DEVELOPMENT_REVERT_CANDIDATE_LIMIT)
    throw new Error('Published predecessor exceeds the automatic observation range.');
  assertCurrent?.();
  const confirmedHead = readMain();
  if (!confirmedHead.verified || confirmedHead.head !== head.head)
    throw new Error('Original main changed during revert verification. Reconcile against the current head.');
  assertCurrent?.();
  if (!revertCommit) return null;
  const proof = { revert_commit: revertCommit, publication_head: head.head };
  const recorded = invalidateConvergence(mission, item, receipt.merge_commit, {
    reason: 'published_revert',
    at: new Date().toISOString(),
    ...proof,
  });
  if (recorded?.reason !== 'published_revert' || recorded.revert_commit !== revertCommit)
    throw new Error('Published revert conflicts with existing evidence.');
  return { revert_commit: recorded.revert_commit, publication_head: recorded.publication_head };
}
