import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import {
  safeExecResult,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import type { GitRunner } from '@agent/core/knowledge/memory-promotion-git';
import { seedFirstJobTestRoot } from '../fixtures/first-job-approval-fixture.js';

// Regression: `pr merge` from a linked worktree must apply the installation's
// onboarding charter. The worktree's own (gitignored) knowledge/personal is
// empty, so authority may only be resolved by the governance-root host. The
// worktree process must therefore never run the merge locally: its local host
// is replaced by a tripwire, while the governance-root child is the real
// built program with only the final GH transport faked.
const local = vi.hoisted(() => ({
  run: vi.fn(async () => {
    throw new Error('worktree merged locally instead of forwarding to the installation root');
  }),
}));
vi.mock('@agent/core/vcs/publication-host', async (original) => ({
  ...(await original<typeof import('@agent/core/vcs/publication-host')>()),
  runVcsMutationWithApproval: local.run,
}));

import { PR_GOVERNANCE_CHILD, type PrGovernanceTransport } from '@agent/core/vcs/governance-host';
import { VCS_HOST_APPROVAL_TTL_MS } from '@agent/core/vcs/publication-host';
import { governedMergeStep } from './pr_merge.js';

const realCore = `${pathToFileURL(pathResolver.rootResolve('libs/core/dist')).href}/`;
const REPOSITORY = 'https://github.com/fixture/repo';

// Installs the primary checkout's onboarding runtime (owner, active personal
// NHI, profile link) and replaces its person charter with one vcs:pr_merge grant.
const SETUP = `
let raw = ''; for await (const part of process.stdin) raw += part;
const input = JSON.parse(raw);
const { withExecutionContext } = await import('@agent/core/authority');
const members = await import('@agent/core/organization/member-registry');
const identities = await import('@agent/core/agent/agent-identity');
const personal = await import('@agent/core/personal-identity-state');
const { acceptCharter, retireCharter } = await import('@agent/core/governance/accountability-charter-registry');
const { humanActor } = await import('@agent/core/actor');
const now = new Date();
if (input.install) {
  withExecutionContext('sovereign_concierge', () => members.writeMemberProfile(input.owner));
  const record = withExecutionContext('mission_controller', () => {
    const issued = identities.issueAgentIdentity({ kind: 'agent', slug: 'worktree-merge', personScope: true, displayName: 'Synthetic installed agent', accountableHumanId: 'user:owner' });
    return identities.activateAgentIdentity(issued.nhi_id);
  });
  withExecutionContext('sovereign_concierge', () => personal.writePersonalAgentIdentityAtPath(input.root + '/knowledge/personal/agent-identity.json', { agent_id: 'worktree-merge', nhi_id: record.nhi_id, version: '1.0.0', role: 'Synthetic test assistant', owner: input.owner.display_name, trust_tier: 'sovereign', created_at: now.toISOString() }));
}
const draft = (id, branch) => ({
  charter_id: id, scope: { kind: 'person' },
  accountable: { actor: 'user:owner', authority_basis: { kind: 'owner', evidence_ref: 'profile:owner' }, expires_at: new Date(now.getTime() + 86400000).toISOString(), deputies: [] },
  envelope: {
    money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
    data_tier: { read: ['public'], write: [] },
    external_effects: {},
    irreversible: 'named_actions_only',
    irreversible_named_actions: ['vcs:pr_merge'],
    external_operations: [{ operation_id: 'vcs:pr_merge', repository: input.repository, branch }],
  },
  appetite: { max_loss_per_incident: 0, reputational_class_max: 'B', blast_radius_max: { recipients: 1, systems: 1 }, tripwires: ['manual-stop'] },
});
const accepted = withExecutionContext('mission_controller', () => {
  if (input.replaces) retireCharter(input.replaces, humanActor('owner'), 'Grant replaced for the next case');
  if (input.retireOnly) return null;
  return acceptCharter({ draft: draft(input.charterId, input.branch), statement: 'Fixture human delegates pr_merge.', acceptedBy: humanActor('owner'), validation: { holder_role: 'owner' }, ...(input.replaces ? { replaces: input.replaces.charter_id } : {}), now });
}, 'ecosystem_architect');
process.stdout.write('\\nSETUP_RESULT:' + JSON.stringify(accepted) + '\\n');
`;

const INSPECT = `
const { listApprovalRequests } = await import('@agent/core/governance/approval-store');
const requests = listApprovalRequests({ storageChannels: ['external-operation'] });
process.stdout.write('\\nINSPECT_RESULT:' + JSON.stringify(requests.map((r) => ({ id: r.id, requestedAt: r.requestedAt, expiresAt: r.expiresAt }))) + '\\n');
`;

let root = '';
let worktree = '';
let mainCharter: unknown;
let shimCore = '';

function childEnv(): Record<string, string> {
  return {
    KYBERION_ROOT: root,
    KYBERION_TIER: 'public',
    KYBERION_TENANT: '',
    KYBERION_ORGANIZATION_ID: '',
    KYBERION_PROJECT_ID: '',
    KYBERION_TASK_ID: '',
    KYBERION_NHI_ACTOR: '',
    KYBERION_STANCE: '',
    KYBERION_BASE_ROLE: 'worker',
    SYSTEM_ROLE: 'concierge',
    MISSION_ROLE: 'worker',
    MISSION_ID: '',
    KYBERION_SUDO: '',
    KYBERION_SUDO_SCOPE: '',
    VITEST: '',
  };
}

function runAtPrimary(program: string, marker: string, input: unknown = {}) {
  const result = safeExecResult(
    process.execPath,
    [
      '--import',
      pathResolver.rootResolve('scripts/ts-loader.mjs'),
      '--input-type=module',
      '-e',
      program,
    ],
    {
      cwd: pathResolver.rootDir(),
      env: childEnv(),
      input: JSON.stringify(input),
      timeoutMs: 60_000,
    }
  );
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const line = result.stdout.split('\n').find((value) => value.startsWith(marker));
  expect(line, result.stdout + result.stderr).toBeDefined();
  return JSON.parse(line!.slice(marker.length));
}

const owner = {
  member_id: 'owner',
  display_name: 'Synthetic worktree owner',
  status: 'active',
  memberships: [],
  access_registrations: [],
  external_identities: [],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const git = (args: string[], cwd = root) => {
  const result = safeExecResult('git', args, { cwd });
  expect(result.status, result.stderr || result.stdout).toBe(0);
};

beforeAll(() => {
  root = pathResolver.shared(`tmp/pr-merge-worktree-charter-${randomUUID()}`);
  worktree = path.join(root, 'worktrees/linked');
  shimCore = path.join(root, 'shim-core');
  seedFirstJobTestRoot(pathResolver.rootDir(), root);
  const manifest = 'libs/actuators/vcs-actuator/manifest.json';
  safeWriteFile(path.join(root, manifest), safeReadFile(pathResolver.rootResolve(manifest)));
  safeWriteFile(path.join(root, 'package.json'), '{"type":"module"}');
  safeWriteFile(
    path.join(root, '.gitignore'),
    'active/\nknowledge/personal/\nworktrees/\nshim-core/\n'
  );
  git(['init', '--initial-branch=main']);
  git(['add', '.']);
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-m',
    'Fixture installation',
  ]);
  git(['worktree', 'add', '-b', 'linked', worktree]);
  // The governance-root child loads the real built core; only the final GH
  // transport is replaced, exactly as in vcs-worktree-approval.integration.
  for (const name of [
    'path-resolver',
    'knowledge/memory-promotion-git',
    'vcs/github',
    'scope-context',
  ]) {
    const file = path.join(shimCore, `${name}.js`);
    safeMkdir(path.dirname(file), { recursive: true });
    safeWriteFile(file, `export * from ${JSON.stringify(`${realCore}${name}.js`)};\n`);
  }
  safeWriteFile(
    path.join(shimCore, 'vcs/publication-host.js'),
    `
import { runVcsMutationWithApproval as real } from ${JSON.stringify(`${realCore}vcs/publication-host.js`)};
const sha = (c) => c.repeat(40);
const run = (_bin, args) => {
  let stdout;
  if (args[0] === 'repo') stdout = JSON.stringify({ nameWithOwner: 'fixture/repo', url: ${JSON.stringify(REPOSITORY)} });
  else if (args[0] === 'remote') stdout = ${JSON.stringify(`${REPOSITORY}.git`)};
  else if (args[0] === 'pr' && args[1] === 'view') {
    const number = Number(args[2]);
    stdout = JSON.stringify({ number, url: ${JSON.stringify(REPOSITORY)} + '/pull/' + number, headRefOid: sha('a'), baseRefOid: sha('b'), baseRefName: 'main', headRefName: 'feature-' + number, state: 'OPEN' });
  } else if (args[0] === 'pr' && args[1] === 'merge') stdout = 'merged';
  else throw new Error('Unexpected VCS command: ' + args.join(' '));
  return { status: 0, stdout, stderr: '' };
};
export const runVcsMutationWithApproval = (mutation, invocationId, print, _runner, options) =>
  real(mutation, invocationId, print, run, options);
`
  );
  mainCharter = runAtPrimary(SETUP, 'SETUP_RESULT:', {
    install: true,
    root,
    owner,
    repository: REPOSITORY,
    charterId: 'chr-merge-main',
    branch: 'main',
  });
  // Same installation, linked checkout: its gitignored personal tier is empty.
  expect(safeExistsSync(path.join(worktree, 'knowledge/personal'))).toBe(false);
  expect(safeExistsSync(path.join(root, 'knowledge/personal/agent-identity.json'))).toBe(true);
}, 120_000);

afterAll(() => {
  if (root) safeRmSync(root, { recursive: true, force: true });
});

// The test process stands in for the linked worktree: it resolves the fixture
// installation as its governance root through the same Git checks.
const sameRepository: GitRunner = (args, cwd) => {
  if (args.includes('--git-common-dir'))
    return { status: 0, stdout: path.join(root, '.git'), stderr: '' };
  if (args.includes('--show-toplevel')) return { status: 0, stdout: cwd, stderr: '' };
  if (args.includes('--show-prefix')) return { status: 0, stdout: '', stderr: '' };
  throw new Error(`unexpected git arguments ${args.join(' ')}`);
};

const forwarded: Array<{ runtimeAuthority?: unknown }> = [];
// The real transport, but pointing the constant child at the shimmed core.
const transport: PrGovernanceTransport = ({ root: governanceRoot, payload, env }) => {
  const input = JSON.parse(payload);
  forwarded.push({ runtimeAuthority: input.runtimeAuthority });
  return safeExecResult(process.execPath, ['--input-type=module', '-e', PR_GOVERNANCE_CHILD], {
    cwd: governanceRoot,
    env: { ...env, SYSTEM_ROLE: 'concierge', KYBERION_BASE_ROLE: 'worker', VITEST: '' },
    input: JSON.stringify({ ...input, coreUrl: `${pathToFileURL(shimCore).href}/` }),
    timeoutMs: 120_000,
    maxOutputMB: 2,
  });
};

async function mergeFromWorktree(ref: string) {
  vi.stubEnv('KYBERION_TIER', 'public');
  vi.stubEnv('KYBERION_TENANT', '');
  vi.stubEnv('KYBERION_SUDO', '');
  vi.stubEnv('KYBERION_SUDO_SCOPE', '');
  vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'baseline');
  const lines: string[] = [];
  try {
    await governedMergeStep((line) => lines.push(String(line)), {
      governanceRoot: root,
      gitRunner: sameRepository,
      transport,
    })({ cwd: worktree, ref, method: 'merge', deleteBranch: true } as never);
    return { lines };
  } catch (error) {
    return { lines, error: error instanceof Error ? error.message : String(error) };
  } finally {
    vi.unstubAllEnvs();
  }
}

it('applies the installation charter to a linked-worktree merge and still requires approval without a matching grant', async () => {
  const delegated = await mergeFromWorktree('7');
  expect(delegated.error, delegated.lines.join('\n')).toBeUndefined();
  expect(local.run).not.toHaveBeenCalled();
  expect(forwarded.at(-1)?.runtimeAuthority).toEqual({
    stepId: 'pr:merge',
    approvalTtlMs: VCS_HOST_APPROVAL_TTL_MS,
  });
  expect(runAtPrimary(INSPECT, 'INSPECT_RESULT:')).toEqual([]);

  // The grant is for another branch now: the same worktree merge falls back
  // to the per-step human decision, bounded by the CLI's approval lifetime.
  const previous = runAtPrimary(SETUP, 'SETUP_RESULT:', {
    repository: REPOSITORY,
    charterId: 'chr-merge-release',
    branch: 'release',
    replaces: mainCharter,
  });
  expect(previous.charter_id).toBe('chr-merge-release');
  const pending = await mergeFromWorktree('8');
  expect(pending.error).toContain('EXTERNAL_APPROVAL_REQUIRED');
  expect(local.run).not.toHaveBeenCalled();
  const requests = runAtPrimary(INSPECT, 'INSPECT_RESULT:') as Array<{
    requestedAt: string;
    expiresAt?: string;
  }>;
  expect(requests).toHaveLength(1);
  const lifetime = Date.parse(requests[0]!.expiresAt!) - Date.parse(requests[0]!.requestedAt);
  expect(Math.abs(lifetime - VCS_HOST_APPROVAL_TTL_MS)).toBeLessThan(60_000);

  // Same branch, another repository: still the human decision.
  const otherRepository = runAtPrimary(SETUP, 'SETUP_RESULT:', {
    repository: 'https://github.com/fixture/other',
    charterId: 'chr-merge-other-repo',
    branch: 'main',
    replaces: previous,
  });
  const mismatch = await mergeFromWorktree('9');
  expect(mismatch.error).toContain('EXTERNAL_APPROVAL_REQUIRED');
  expect(runAtPrimary(INSPECT, 'INSPECT_RESULT:')).toHaveLength(2);

  // No active charter at all: still the human decision.
  expect(
    runAtPrimary(SETUP, 'SETUP_RESULT:', { retireOnly: true, replaces: otherRepository })
  ).toBeNull();
  const absent = await mergeFromWorktree('10');
  expect(absent.error).toContain('EXTERNAL_APPROVAL_REQUIRED');
  expect(runAtPrimary(INSPECT, 'INSPECT_RESULT:')).toHaveLength(3);
  expect(local.run).not.toHaveBeenCalled();
  expect(forwarded).toHaveLength(4);
}, 240_000);
