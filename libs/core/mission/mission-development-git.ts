/** Closed owner-only local Git adapter. Network publication stays in the VCS host. */
import * as path from 'node:path';
import { devNull } from 'node:os';
import { safeExecResult } from '../secure-io.js';
import { hardenedLocalWorkspaceGitOptions } from '../shell/git-probe-hardening.js';
import { assertMissionOwnerPath } from './mission-git.js';
import type { VcsCommandRunner } from '../vcs/git.js';
import { gitFetch } from '../vcs/git.js';
import {
  FACTORY_BRANCH_PATTERN,
  MISSION_DEVELOPMENT_BRANCH,
  resolveMissionDevelopmentBranch,
} from '../vcs/development-branch.js';

export { FACTORY_BRANCH_PATTERN, MISSION_DEVELOPMENT_BRANCH, resolveMissionDevelopmentBranch };
import { assertVcsCwdScope } from '../vcs/cwd-scope.js';
import { pathResolver } from '../path-resolver.js';

const commitSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export const DEVELOPMENT_REVERT_CANDIDATE_LIMIT = 64;
const rawDiff = [
  'diff', '--raw', '--no-abbrev', '--no-relative', '--no-renames', '--no-ext-diff',
  '--no-textconv', '--ignore-submodules=none', '-z',
];

function readDevelopmentGit(cwd: string) {
  assertVcsCwdScope(cwd);
  return (args: string[]) =>
    safeExecResult(
      'git',
      args,
      hardenedLocalWorkspaceGitOptions({
        cwd,
        timeoutMs: 10_000,
        maxOutputMB: 2,
        env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
      })
    );
}

/** Find first-parent changes to one affected path, without relying on commit messages. */
export function findDevelopmentRevertCandidates(input: {
  cwd: string;
  mergeCommit: string;
  publicationHead: string;
}): string[] {
  const { cwd, mergeCommit, publicationHead } = input;
  if (![mergeCommit, publicationHead].every((id) => commitSha.test(id)))
    throw new Error('Revert discovery requires immutable publication commits.');
  const read = readDevelopmentGit(cwd);
  const ancestor = read(['merge-base', '--is-ancestor', mergeCommit, publicationHead]);
  if (ancestor.status !== 0 || ancestor.error)
    throw new Error('Revert discovery could not verify the original merge in the publication history.');
  const original = read([...rawDiff, `${mergeCommit}^1`, mergeCommit, '--']);
  const samplePath = original.stdout.split('\0', 2)[1];
  if (original.status !== 0 || original.error || !samplePath ||
    samplePath.includes('\ufffd') || Buffer.byteLength(samplePath, 'utf8') > 12 * 1024)
    throw new Error('Revert discovery requires a usable path from the original published change.');
  const result = read([
    '--literal-pathspecs',
    'log',
    '--first-parent',
    '--full-history',
    '--format=%H',
    `--max-count=${DEVELOPMENT_REVERT_CANDIDATE_LIMIT}`,
    `${mergeCommit}..${publicationHead}`,
    '--',
    samplePath,
  ]);
  if (result.status !== 0 || result.error)
    throw new Error('Revert discovery requires the verified publication history in the repository.');
  const candidates = result.stdout.trim().split('\n').filter(Boolean);
  if (!candidates.every((candidate) => commitSha.test(candidate)))
    throw new Error('Revert discovery returned invalid publication commits.');
  return candidates;
}

/** Verify that the observed main still contains the original first-parent reversal. */
export function verifyExactDevelopmentRevert(input: {
  cwd: string;
  mergeCommit: string;
  revertCommit: string;
  publicationHead: string;
  historical?: boolean;
}): boolean {
  const { cwd, mergeCommit, revertCommit, publicationHead } = input;
  if (![mergeCommit, revertCommit, publicationHead].every((id) => commitSha.test(id))) return false;
  if (mergeCommit === revertCommit) return false;
  const read = readDevelopmentGit(cwd);
  for (const commit of [mergeCommit, revertCommit, publicationHead]) {
    const object = read(['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`]);
    if (object.status !== 0 || object.error || object.stdout.trim() !== commit) return false;
  }
  for (const [ancestor, descendant] of [
    [mergeCommit, `${revertCommit}^1`],
    [revertCommit, publicationHead],
  ]) {
    const lineage = read(['merge-base', '--is-ancestor', ancestor!, descendant!]);
    if (lineage.status !== 0 || lineage.error) return false;
  }
  const original = read([...rawDiff, `${mergeCommit}^1`, mergeCommit, '--']);
  const reversed = read([...rawDiff, revertCommit, `${revertCommit}^1`, '--']);
  const exactReverse =
    original.status === 0 &&
    reversed.status === 0 &&
    !original.error &&
    !reversed.error &&
    original.stdout.length > 0 &&
    !original.stdout.includes('\ufffd') &&
    original.stdout === reversed.stdout;
  if (!exactReverse) return false;
  if (revertCommit === publicationHead) return true;
  if (input.historical)
    return findDevelopmentRevertCandidates({ cwd, mergeCommit, publicationHead }).includes(revertCommit);
  const affected = original.stdout
    .split('\0')
    .slice(0, -1)
    .filter((_field, index) => index % 2 === 1);
  // Compare only the reverted paths. Keep both argv and output bounded even
  // when the original change touched many files.
  const maxPathArgumentBytes = 12 * 1024;
  const unchanged = (paths: string[]) => {
    const result = read([
      '--literal-pathspecs',
      'diff',
      '--quiet',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      revertCommit,
      publicationHead,
      '--',
      ...paths,
    ]);
    return result.status === 0 && !result.error;
  };
  let batch: string[] = [];
  let bytes = 0;
  for (const file of affected) {
    const size = Buffer.byteLength(file, 'utf8') + 16;
    if (!file || size > maxPathArgumentBytes) return false;
    if (bytes + size > maxPathArgumentBytes) {
      if (!unchanged(batch)) return false;
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  return batch.length > 0 && unchanged(batch);
}

/** Pre-allocation check, not a lock: main may move later; clone then fails closed. */
export function assertReviewedLocalDevelopmentBaseline(
  source: string,
  baseline: string,
  assertCurrent: () => void
): void {
  if (path.resolve(source) !== path.resolve(pathResolver.rootDir()))
    throw new Error('Private clone source must be the trusted governance checkout');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseline))
    throw new Error('Offline clone requires an exact reviewed immutable commit');
  const read = (args: string[]) => {
    assertCurrent();
    assertMissionOwnerPath('verify the reviewed local development baseline');
    assertVcsCwdScope(source);
    const result = safeExecResult(
      'git',
      args,
      hardenedLocalWorkspaceGitOptions({
        cwd: source,
        timeoutMs: 10_000,
        maxOutputMB: 1,
        env: { GIT_NO_REPLACE_OBJECTS: '1' },
      })
    );
    assertCurrent();
    if (result.status !== 0 || result.error)
      throw new Error('Offline clone baseline must exist and be reachable from local main');
    return result.stdout.trim();
  };
  if (read(['rev-parse', '--verify', `${baseline}^{commit}`]) !== baseline)
    throw new Error('Offline clone baseline is not the reviewed local commit');
  read(['merge-base', '--is-ancestor', baseline, 'refs/heads/main']);
}

export function createDevelopmentWorkspaceGitRunner(
  cwd: string,
  sourcePaths: readonly string[],
  taskId: string,
  branch: string = MISSION_DEVELOPMENT_BRANCH
): VcsCommandRunner {
  const targetBranch = resolveMissionDevelopmentBranch(branch);
  return (command, args, options = {}) => {
    assertMissionOwnerPath('read or mutate the exact development candidate');
    assertVcsCwdScope(cwd);
    if (command !== 'git' || path.resolve(options.cwd ?? cwd) !== path.resolve(cwd))
      throw new Error('Development Git adapter scope mismatch');
    const exact = (...expected: string[]) =>
      args.length === expected.length && args.every((value, index) => value === expected[index]);
    const read =
      exact('branch', '--show-current') ||
      exact('status', '--porcelain') ||
      exact('rev-parse', 'HEAD') ||
      exact('show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`) ||
      exact('diff', '--name-only', '-z') ||
      exact('diff', '--name-only', '-z', '--cached') ||
      exact('ls-files', '--others', '--exclude-standard', '-z');
    const mutation =
      exact('checkout', '-b', targetBranch) ||
      (args.length === 3 &&
        args[0] === 'add' &&
        args[1] === '--' &&
        sourcePaths.includes(args[2])) ||
      exact('commit', '-m', `feat: implement ${taskId}`);
    if (!read && !mutation)
      throw new Error('Development Git adapter refuses an undeclared local command');
    if (mutation) assertMissionOwnerPath('mutate the exact development candidate');
    return safeExecResult(
      'git',
      ['-c', 'commit.gpgsign=false', ...args],
      hardenedLocalWorkspaceGitOptions({
        ...options,
        cwd,
        env: {
          ...options.env,
          GIT_AUTHOR_NAME: 'Kyberion Development',
          GIT_COMMITTER_NAME: 'Kyberion Development',
          GIT_AUTHOR_EMAIL: 'kyberion-development@localhost.invalid',
          GIT_COMMITTER_EMAIL: 'kyberion-development@localhost.invalid',
        },
      })
    );
  };
}

export function cloneIsolatedDevelopmentRepository(
  source: string,
  target: string,
  repositoryUrl: string,
  assertCurrent: () => void,
  options: { localBaselineCommit?: string } = {}
): void {
  if (path.resolve(source) !== path.resolve(pathResolver.rootDir()))
    throw new Error('Private clone source must be the trusted governance checkout');
  assertVcsCwdScope(source);
  const execute = (args: string[], cwd: string) => {
    assertCurrent();
    assertMissionOwnerPath('create the isolated private development repository');
    assertVcsCwdScope(cwd);
    const result = safeExecResult(
      'git',
      args,
      hardenedLocalWorkspaceGitOptions({
        cwd,
        timeoutMs: 120_000,
        maxOutputMB: 2,
        env: { GIT_NO_REPLACE_OBJECTS: '1' },
      })
    );
    assertCurrent();
    if (result.status !== 0 || result.error)
      throw new Error('Private repository setup failed; reconcile its registered workspace');
    return result.stdout.trim();
  };
  const localBaseline = options.localBaselineCommit;
  if (localBaseline !== undefined) {
    assertReviewedLocalDevelopmentBaseline(source, localBaseline, assertCurrent);
  }
  execute(
    [
      'clone',
      '--no-checkout',
      '--no-local',
      '--no-hardlinks',
      '--dissociate',
      '--single-branch',
      '--branch',
      'main',
      '--template=',
      '--',
      source,
      target,
    ],
    source
  );
  if (localBaseline !== undefined) {
    // This clone contains source main's reachable committed history, not an
    // export/sanitization of that history. Never copy untracked runtime state.
    // No network refresh or remote publication destination exists in this mode.
    execute(['remote', 'remove', 'origin'], target);
    execute(['checkout', '-B', 'main', localBaseline], target);
    if (execute(['rev-parse', '--verify', 'HEAD'], target) !== localBaseline)
      throw new Error('Offline clone HEAD differs from its reviewed baseline');
    return;
  }
  execute(['remote', 'set-url', 'origin', repositoryUrl], target);
  // Only this just-created, unclaimed clone may initialize its baseline. Local
  // main in the governance checkout can lag the reviewed destination.
  const fetched = gitFetch(
    target,
    { remote: repositoryUrl, ref: 'refs/heads/main' },
    (command, args, options) => {
      assertCurrent();
      assertMissionOwnerPath('read the reviewed development baseline');
      assertVcsCwdScope(target);
      if (
        command !== 'git' ||
        path.resolve(options?.cwd ?? '') !== path.resolve(target) ||
        args.length !== 3 ||
        args[0] !== 'fetch' ||
        args[1] !== repositoryUrl ||
        args[2] !== 'refs/heads/main'
      )
        throw new Error('Development baseline fetch differs from the reviewed repository');
      return safeExecResult(
        'git',
        [
          '-c',
          `core.hooksPath=${devNull}`,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.https.allow=always',
          ...args,
        ],
        {
          cwd: target,
          timeoutMs: 120_000,
          maxOutputMB: 2,
          // Preserve the canonical Git credential configuration. Local-only
          // probe options intentionally disable HTTPS and credential helpers.
          env: {
            GIT_TERMINAL_PROMPT: '0',
            GIT_DIR: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_INDEX_FILE: undefined,
            GIT_OBJECT_DIRECTORY: undefined,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
          },
        }
      );
    }
  );
  assertCurrent();
  if (fetched.status !== 0 || fetched.error)
    throw new Error(
      'Reviewed remote main could not be fetched; reconcile the registered workspace'
    );
  assertMissionOwnerPath('read the fetched development baseline');
  assertVcsCwdScope(target);
  const baseline = safeExecResult(
    'git',
    ['rev-parse', '--verify', 'FETCH_HEAD'],
    hardenedLocalWorkspaceGitOptions({ cwd: target, timeoutMs: 10_000, maxOutputMB: 1 })
  );
  if (
    baseline.status !== 0 ||
    baseline.error ||
    !/^[a-f0-9]{40,64}$/iu.test(baseline.stdout.trim())
  )
    throw new Error('Reviewed remote main has no immutable baseline');
  execute(['checkout', '-B', 'main', baseline.stdout.trim()], target);
}
