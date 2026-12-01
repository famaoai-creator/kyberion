import { observeManagedPredecessorRevert, reconcilePublishedDevelopmentRevert } from './mission-development-revert.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { safeExec, safeReadFile, safeRmSync, safeWriteFile } from '../secure-io.js';
import { findDevelopmentRevertCandidates, verifyExactDevelopmentRevert } from './mission-development-git.js';
import * as gitProof from './mission-development-git.js';
import * as publication from '../vcs/git-publication-source.js';
import * as vcsBackend from '../vcs/vcs-backend.js';
import * as missionStates from './mission-state.js';
import * as workItems from '../workforce/work-coordination.js';
import { withExecutionContextAsync } from '../authority.js';
import {
  hasPublishedDevelopmentRevert,
  invalidateProjectDevelopmentConvergence,
  readProjectDevelopmentConvergence,
  readMissionConvergenceImplementation,
  recordProjectDevelopmentConvergence,
  verifyProjectDevelopmentConvergence,
} from './mission-development-convergence.js';

const docs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('./mission-evidence-doc.js', () => ({
  MissionEvidenceDoc: class {
    constructor(private readonly options: { mission_id: string }) {}
    exists() {
      return docs.has(this.options.mission_id);
    }
    read() {
      return docs.get(this.options.mission_id) ?? null;
    }
    write(record: unknown) {
      docs.set(this.options.mission_id, record);
    }
  },
}));

type Input = Parameters<typeof recordProjectDevelopmentConvergence>[0];
const input = {
  mission: {
    mission_id: 'MSN-CODE',
    tier: 'confidential',
    tenant_slug: 'acme',
    organization_id: 'ORG-ACME',
    relationships: { project: { project_id: 'PRJ-A' } },
  } as Input['mission'],
  item: {
    item_id: 'WORK-CODE',
    context: {
      mission_id: 'MSN-CODE',
      task_id: 'TASK-CODE',
      tenant_slug: 'acme',
      organization_id: 'ORG-ACME',
      project_id: 'PRJ-A',
    },
  } as Input['item'],
  repositoryUrl: 'https://github.com/owner/repository',
  prNumber: 12,
  baseBranch: 'main',
  mergeCommit: 'a'.repeat(40),
  policyDigest: 'b'.repeat(64),
};

function revertRepository(cwd: string) {
  const git = (...args: string[]) => safeExec('git', args, { cwd }).trim();
  const commit = (message: string) => {
    git('add', '--all');
    git(
      '-c',
      'user.name=Revert test',
      '-c',
      'user.email=revert@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      message
    );
    return git('rev-parse', 'HEAD');
  };
  return { git, commit };
}

beforeEach(() => docs.clear());

describe('Project development convergence receipt', () => {
  it('reconciles an archived convergence receipt without rewriting the archive', async () => {
    const mission_id = `MSN-ARCHIVED-CONVERGENCE-${process.pid}`;
    const project_id = `PRJ-ARCHIVED-CONVERGENCE-${process.pid}`;
    const mission = {
      ...input.mission,
      mission_id,
      relationships: {
        project: {
          ...input.mission.relationships?.project,
          project_id,
        },
      },
    } as Input['mission'];
    const item = { ...input.item, context: { ...input.item.context, mission_id, project_id } };
    const ref = recordProjectDevelopmentConvergence({ ...input, mission, item });
    const receipt = docs.get(mission_id);
    docs.delete(mission_id);
    const directory = pathResolver.archivedMissionDir(mission_id, {
      tier: mission.tier,
      tenant: mission.tenant_slug,
    });
    const revert_commit = 'c'.repeat(40);
    const publication_head = 'd'.repeat(40);
    const remote = vi
      .spyOn(publication, 'readGitRemotePublicationHead')
      .mockReturnValue({ verified: true, head: publication_head });
    const verify = vi.spyOn(gitProof, 'verifyExactDevelopmentRevert').mockReturnValue(false);
    await withExecutionContextAsync(
      'sovereign',
      async () => {
        try {
          safeWriteFile(
            path.join(directory, 'mission-state.json'),
            JSON.stringify({
              ...mission,
              status: 'archived',
              execution_mode: 'local',
              priority: 1,
              org_role: 'worker',
              confidence_score: 1,
              git: {
                branch: `mission/${mission_id}`,
                start_commit: 'a',
                latest_commit: 'a',
                checkpoints: [],
              },
              history: [],
            })
          );
          const evidence = path.join(directory, 'evidence/project-delivery-convergence.json');
          safeWriteFile(evidence, JSON.stringify(receipt));
          expect(
            verifyProjectDevelopmentConvergence(item, 'confidential', input.mergeCommit, ref)
          ).toBe(true);
          expect(
            verifyProjectDevelopmentConvergence(
              {
                ...item,
                context: { ...item.context, project_id: 'PRJ-OTHER' },
              },
              'confidential',
              input.mergeCommit,
              ref
            )
          ).toBe(false);
          const archived = { ...mission, status: 'archived' } as Input['mission'];
          const recordArchived = () =>
            recordProjectDevelopmentConvergence({ ...input, mission: archived, item });
          expect(recordArchived()).toBe(ref);
          expect(docs.has(mission_id)).toBe(false);
          const reconcile = () =>
            withExecutionContextAsync('mission_controller', () =>
              reconcilePublishedDevelopmentRevert({
                mission: archived,
                item,
                cwd: pathResolver.rootDir(),
                revertCommit: revert_commit,
              })
            );
          await expect(reconcile()).rejects.toThrow(/could not be verified/);
          expect(
            verifyProjectDevelopmentConvergence(item, 'confidential', input.mergeCommit, ref)
          ).toBe(true);
          verify.mockReturnValue(true);
          const proof = { revert_commit, publication_head };
          await expect(reconcile()).resolves.toEqual(proof);
          remote.mockClear();
          await expect(reconcile()).resolves.toEqual(proof);
          expect(remote).not.toHaveBeenCalled();
          expect(recordArchived).toThrow('Project development convergence was invalidated');
          expect(
            verifyProjectDevelopmentConvergence(item, 'confidential', input.mergeCommit, ref)
          ).toBe(false);
          expect(String(safeReadFile(evidence, { encoding: 'utf8' }))).toBe(
            JSON.stringify(receipt)
          );
        } finally {
          remote.mockRestore();
          verify.mockRestore();
          safeRmSync(directory, { recursive: true, force: true });
          safeRmSync(
            pathResolver.projectWorkspaceDir(project_id, 'confidential', mission.tenant_slug),
            {
              recursive: true,
              force: true,
            }
          );
        }
      },
      'sovereign',
      mission.tenant_slug
    );
  });
  it('invalidates only after observing and verifying the original remote main', async () => {
    const cwd = pathResolver.sharedTmp(`development-revert-reconcile-${process.pid}`);
    const file = path.join(cwd, 'release.txt');
    const { git, commit } = revertRepository(cwd);
    const run = vi.spyOn(vcsBackend, 'vcsDefaultRunner');
    const ownerId = 'mission-ownership:' + input.mission.mission_id;
    const loadMission = vi.spyOn(missionStates, 'loadMissionStateIncludingArchive').mockReturnValue(input.mission);
    const lookup = vi.spyOn(workItems, 'getWorkItem').mockImplementation((id) => {
      if (id === input.item.item_id) return { ...input.item, parent_item_id: ownerId };
      if (id !== ownerId) return null;
      return {
        ...input.item, item_id: ownerId, project_id: 'orchestrator-sessions',
        context: { ...input.item.context, task_id: undefined },
      };
    });
    try {
      safeWriteFile(file, 'before\n');
      git('init', '-q', '--initial-branch=main');
      commit('Baseline');
      safeWriteFile(file, 'released\n');
      const mergeCommit = commit('Published delivery');
      safeWriteFile(file, 'before\n');
      const revertCommit = commit('Restore baseline');
      const ref = recordProjectDevelopmentConvergence({ ...input, mergeCommit });
      const expectedArgs = [
        'ls-remote', '--exit-code', '--', input.repositoryUrl, 'refs/heads/main',
      ];
      const advertise = (head: string) => run.mockReturnValueOnce({
        stdout: `${head}\trefs/heads/main\n`, stderr: '', status: 0,
      });
      const reconcile = () =>
        withExecutionContextAsync('mission_controller', () =>
          reconcilePublishedDevelopmentRevert({
            mission: input.mission,
            item: input.item,
            cwd,
            revertCommit,
          })
        );
      expect(hasPublishedDevelopmentRevert(input.item, 'confidential', () => null)).toBe(false);
      advertise(mergeCommit);
      await expect(reconcile()).rejects.toThrow(/could not be verified/);
      expect(verifyProjectDevelopmentConvergence(input.item, 'confidential', mergeCommit, ref))
        .toBe(true);
      expect(run).toHaveBeenCalledExactlyOnceWith('git', expectedArgs, expect.objectContaining({ cwd }));
      advertise(revertCommit);
      advertise(mergeCommit);
      await expect(reconcile()).rejects.toThrow('Original main changed during revert verification');
      expect(verifyProjectDevelopmentConvergence(input.item, 'confidential', mergeCommit, ref))
        .toBe(true);
      advertise(revertCommit);
      advertise(revertCommit);
      const proof = { revert_commit: revertCommit, publication_head: revertCommit };
      expect(await withExecutionContextAsync('mission_controller', () =>
        observeManagedPredecessorRevert({
          missionId: input.mission.mission_id, predecessorItemId: ownerId,
          projectId: 'PRJ-A', scope: {
            tier: 'confidential', tenant_slug: 'acme', organization_id: 'ORG-ACME',
          }, cwd, assertCurrent: () => undefined,
        }), undefined, 'acme', 'ORG-ACME'
      )).toEqual(proof);
      expect(hasPublishedDevelopmentRevert(input.item, 'confidential', () => null)).toBe(true);
      expect(hasPublishedDevelopmentRevert({
        ...input.item,
        context: { ...input.item.context, project_id: 'PRJ-OTHER' },
      }, 'confidential', () => null)).toBe(false);
      run.mockClear();
      expect(await reconcile()).toEqual(proof);
      expect(run).not.toHaveBeenCalled();
      expect(verifyProjectDevelopmentConvergence(input.item, 'confidential', mergeCommit, ref))
        .toBe(false);
    } finally {
      lookup.mockRestore();
      loadMission.mockRestore();
      run.mockRestore();
      safeRmSync(cwd, { recursive: true, force: true });
    }
  });
  it('checks published Git history and exact inverse content instead of a revert message', () => {
    const cwd = pathResolver.sharedTmp(`development-revert-proof-${process.pid}`);
    const { git, commit } = revertRepository(cwd);
    const addedFiles = Array.from({ length: 120 }, (_, index) =>
      path.join(cwd, `z-${String(index).padStart(3, '0')}-${'path'.repeat(25)}.txt`)
    );
    try {
      safeWriteFile(path.join(cwd, 'release[1].txt'), 'before\n');
      git('init', '-q', '--initial-branch=main');
      commit('Baseline');
      safeWriteFile(path.join(cwd, 'release[1].txt'), 'released\n');
      for (const file of addedFiles) safeWriteFile(file, 'release output\n');
      const mergeCommit = commit('Published delivery');
      safeWriteFile(path.join(cwd, 'release[1].txt'), 'different\n');
      const misleading = commit('Revert published delivery');
      expect(
        verifyExactDevelopmentRevert({
          cwd,
          mergeCommit,
          revertCommit: misleading,
          publicationHead: misleading,
        })
      ).toBe(false);
      git('checkout', '-qb', 'actual-revert', mergeCommit);
      safeWriteFile(path.join(cwd, 'release[1].txt'), 'before\n');
      for (const file of addedFiles) safeRmSync(file);
      const revertCommit = commit('Restore previous release');
      expect(
        verifyExactDevelopmentRevert({
          cwd,
          mergeCommit,
          revertCommit,
          publicationHead: misleading,
        })
      ).toBe(false);
      expect(
        verifyExactDevelopmentRevert({
          cwd,
          mergeCommit,
          revertCommit,
          publicationHead: revertCommit,
        })
      ).toBe(true);
      safeWriteFile(path.join(cwd, 'unrelated.txt'), 'Independent work\n');
      const laterCommit = commit('Publish independent work');
      const verifyHead = (publicationHead: string) =>
        verifyExactDevelopmentRevert({ cwd, mergeCommit, revertCommit, publicationHead });
      expect(verifyHead(laterCommit)).toBe(true);
      safeWriteFile(addedFiles.at(-1)!, 'reapplied output\n');
      const modifiedHead = commit('Reapply one path in the final batch');
      expect(verifyHead(modifiedHead)).toBe(false);
      const historic = { cwd, mergeCommit, publicationHead: modifiedHead };
      expect(findDevelopmentRevertCandidates(historic)).toEqual([revertCommit]);
      expect(verifyExactDevelopmentRevert({ ...historic, revertCommit, historical: true })).toBe(true);
    } finally {
      safeRmSync(cwd, { recursive: true, force: true });
    }
  });
  it('binds main verification to the predecessor and refuses conflicting replay', () => {
    const ref = recordProjectDevelopmentConvergence(input);
    expect(recordProjectDevelopmentConvergence(input)).toBe(ref);
    expect(readProjectDevelopmentConvergence(input.item, 'confidential')).toEqual({
      merge_commit: input.mergeCommit,
      convergence_ref: ref,
    });
    expect(readProjectDevelopmentConvergence(input.item, 'public')).toBeUndefined();
    expect(
      verifyProjectDevelopmentConvergence(input.item, 'confidential', input.mergeCommit, ref)
    ).toBe(true);
    expect(
      verifyProjectDevelopmentConvergence(
        { ...input.item, item_id: 'OTHER-WORK' },
        'confidential',
        input.mergeCommit,
        ref
      )
    ).toBe(false);
    expect(
      verifyProjectDevelopmentConvergence(
        input.item,
        'confidential',
        input.mergeCommit,
        'convergence:forged'
      )
    ).toBe(false);
    expect(() =>
      recordProjectDevelopmentConvergence({ ...input, mergeCommit: 'c'.repeat(40) })
    ).toThrow(/conflicts/);
  });

  it('resolves Mission-level convergence only through its recorded implementation child', () => {
    recordProjectDevelopmentConvergence(input);
    const ownerId = `mission-ownership:${input.mission.mission_id}`;
    const owner = {
      ...input.item,
      item_id: ownerId,
      project_id: 'orchestrator-sessions',
      context: { ...input.item.context, task_id: undefined },
    };
    const child = { ...input.item, parent_item_id: ownerId };
    expect(readMissionConvergenceImplementation(owner, 'confidential', () => child)).toEqual(child);
    expect(
      readMissionConvergenceImplementation(owner, 'confidential', () => input.item)
    ).toBeUndefined();
    invalidateProjectDevelopmentConvergence(input.mission, input.item, input.mergeCommit);
    expect(
      readMissionConvergenceImplementation(owner, 'confidential', () => child)
    ).toBeUndefined();
  });

  it('invalidates the exact receipt and denies reissuance of the failed merge', () => {
    const ref = recordProjectDevelopmentConvergence(input);
    expect(() =>
      invalidateProjectDevelopmentConvergence(input.mission, input.item, 'c'.repeat(40))
    ).toThrow(/scope conflicts/);
    invalidateProjectDevelopmentConvergence(input.mission, input.item, input.mergeCommit);
    invalidateProjectDevelopmentConvergence(input.mission, input.item, input.mergeCommit);
    expect(
      verifyProjectDevelopmentConvergence(input.item, 'confidential', input.mergeCommit, ref)
    ).toBe(false);
    expect(readProjectDevelopmentConvergence(input.item, 'confidential')).toBeUndefined();
    expect(() => recordProjectDevelopmentConvergence(input)).toThrow(/invalidated/);
  });

  it('requires main, a CI policy proof and a receipt that still resolves', () => {
    expect(() => recordProjectDevelopmentConvergence({ ...input, baseBranch: 'release' })).toThrow(
      /main CI/
    );
    expect(() => recordProjectDevelopmentConvergence({ ...input, policyDigest: '' })).toThrow(
      /main CI/
    );
    const ref = recordProjectDevelopmentConvergence(input);
    docs.clear();
    expect(
      verifyProjectDevelopmentConvergence(input.item, 'confidential', input.mergeCommit, ref)
    ).toBe(false);
  });
});
