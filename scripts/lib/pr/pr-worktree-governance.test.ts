import * as path from 'node:path';
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeWriteFile, safeRmSync } from '@agent/core/secure-io';
import type { GitRunner } from '@agent/core/knowledge/memory-promotion-git';

const mocks = vi.hoisted(() => ({ local: vi.fn(), body: vi.fn(() => 'protected PR text') }));
vi.mock('@agent/core/vcs/publication-host', async (original) => ({
  ...(await original<typeof import('@agent/core/vcs/publication-host')>()),
  runVcsMutationWithApproval: mocks.local,
}));
vi.mock('@agent/core/secure-io', async (original) => {
  const actual = await original<typeof import('@agent/core/secure-io')>();
  return {
    ...actual,
    safeReadFile: (file: string, options?: Parameters<typeof actual.safeReadFile>[1]) =>
      String(file).endsWith(`/pr-worktree-governance-tests-${process.pid}/body.md`)
        ? mocks.body()
        : actual.safeReadFile(file, options),
    safeExistsSync: (file: string) =>
      file.endsWith('/libs/core/dist/vcs/publication-host.js') || actual.safeExistsSync(file),
  };
});

import {
  PR_GOVERNANCE_CHILD,
  publicationBodySourceTier,
  publishWithWorktreeGovernance,
  resolvePrGovernanceRoot,
} from './pr-worktree-governance.js';
import {
  boundedVcsHostApprovalTtlMs,
  VCS_HOST_APPROVAL_TTL_MS,
} from '@agent/core/vcs/publication-host';

const current = pathResolver.rootDir();
const fixtureDir = pathResolver.sharedTmp(`pr-worktree-governance-tests-${process.pid}`);
const bodyFile = path.join(fixtureDir, 'body.md');
beforeAll(() => safeWriteFile(bodyFile, 'protected PR text'));
afterAll(() => safeRmSync(fixtureDir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());
const installation = path.join(current, 'installation-fixture');
const common = path.join(installation, '.git');
const run: GitRunner = (args, cwd) => {
  if (args.includes('--git-common-dir')) return { status: 0, stdout: common, stderr: '' };
  if (args.includes('--show-toplevel')) return { status: 0, stdout: cwd, stderr: '' };
  if (args.includes('--show-prefix')) return { status: 0, stdout: '', stderr: '' };
  throw new Error(`unexpected git arguments ${args.join(' ')}`);
};

describe('PR governance root continuity', () => {
  it('uses the primary checkout for a secondary worktree of the same repository', async () => {
    expect(resolvePrGovernanceRoot(current, run)).toBe(installation);
    expect(resolvePrGovernanceRoot(installation, run)).toBe(installation);
  });

  it('refuses an installation whose Git common directory differs', async () => {
    const mismatch: GitRunner = (args, cwd) =>
      args.includes('--git-common-dir') && cwd === installation
        ? { status: 0, stdout: '/foreign/.git', stderr: '' }
        : run(args, cwd);
    expect(() => resolvePrGovernanceRoot(current, mismatch)).toThrow(/different repository/);
  });

  it('retains local behavior for bare/separate-git-dir layouts and fails closed on missing Git', async () => {
    expect(
      resolvePrGovernanceRoot(current, () => ({
        status: 0,
        stdout: '/bare/repository.git',
        stderr: '',
      }))
    ).toBe(current);
    expect(() =>
      resolvePrGovernanceRoot(current, () => ({ status: 128, stdout: '', stderr: '' }))
    ).toThrow(/Cannot identify repository/);
  });

  it('preserves protected body provenance when freezing a worktree file', async () => {
    expect(publicationBodySourceTier(bodyFile)).toBe('protected_or_unknown');
    expect(
      publicationBodySourceTier('knowledge/public/procedures/system/github-pr-management.md')
    ).toBe('public');
    expect(publicationBodySourceTier(undefined)).toBe('inline');
    expect(() => publicationBodySourceTier('../outside.md')).toThrow();
  });

  it('never discovers a live installation implicitly in a Vitest process', async () => {
    const publication = { title: 'fix(ci): fixture', head: 'work', base: 'main' };
    const receipt = { status: 0, stdout: 'fixture', stderr: '' };
    mocks.local.mockReturnValue(receipt);
    await expect(
      publishWithWorktreeGovernance(publication, 'invocation', () => undefined)
    ).resolves.toBe(receipt);
    expect(mocks.local).toHaveBeenCalledWith(
      { operation: 'pr_create', params: publication },
      'invocation',
      expect.any(Function)
    );
  });

  it('hands step authority to the local host and to the governance-root child alike', async () => {
    const runtimeAuthority = { stepId: 'pr:publish', approvalTtlMs: 60_000 };
    const publication = { title: 'fix(ci): fixture', head: 'work', base: 'main' };
    const receipt = { status: 0, stdout: 'fixture', stderr: '' };
    mocks.local.mockReturnValue(receipt);
    await expect(
      publishWithWorktreeGovernance(publication, 'invocation', () => undefined, {
        runtimeAuthority,
      })
    ).resolves.toBe(receipt);
    expect(mocks.local).toHaveBeenLastCalledWith(
      { operation: 'pr_create', params: publication },
      'invocation',
      expect.any(Function),
      undefined,
      { runtimeAuthority }
    );
    const transport = vi.fn(({ payload }: { payload: string }) => {
      expect(JSON.parse(payload).runtimeAuthority).toEqual(runtimeAuthority);
      return {
        status: 0,
        stderr: '',
        stdout:
          'KYBERION_PR_GOVERNANCE_RESULT:' + JSON.stringify({ ok: true, result: receipt }) + '\n',
      };
    });
    mocks.local.mockClear();
    await expect(
      publishWithWorktreeGovernance(publication, 'invocation', () => undefined, {
        governanceRoot: installation,
        gitRunner: run,
        transport,
        runtimeAuthority,
      })
    ).resolves.toEqual(receipt);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it('bounds the requested approval lifetime to (0, one day], resolving anything else to one day', async () => {
    const day = VCS_HOST_APPROVAL_TTL_MS;
    expect(boundedVcsHostApprovalTtlMs(60_000)).toBe(60_000);
    expect(boundedVcsHostApprovalTtlMs(day)).toBe(day);
    for (const invalid of [undefined, 0, -1, day + 1, 1.5, Number.NaN, Infinity, '60000'])
      expect(boundedVcsHostApprovalTtlMs(invalid)).toBe(day);
    // The child program re-applies the same bound to the forwarded payload.
    expect(PR_GOVERNANCE_CHILD).toContain(`runtime.approvalTtlMs <= ${day}`);
    const receipt = { status: 0, stdout: 'fixture', stderr: '' };
    const payloads: Array<{ runtimeAuthority?: unknown }> = [];
    const transport = vi.fn(({ payload }: { payload: string }) => {
      payloads.push(JSON.parse(payload));
      return {
        status: 0,
        stderr: '',
        stdout:
          'KYBERION_PR_GOVERNANCE_RESULT:' + JSON.stringify({ ok: true, result: receipt }) + '\n',
      };
    });
    for (const approvalTtlMs of [-5, 0, day * 30])
      await publishWithWorktreeGovernance({ title: 'fix(ci): fixture' }, 'stable', () => {}, {
        governanceRoot: installation,
        gitRunner: run,
        transport,
        runtimeAuthority: { stepId: 'pr:publish', approvalTtlMs },
      });
    expect(payloads.map((input) => input.runtimeAuthority)).toEqual(
      Array(3).fill({ stepId: 'pr:publish', approvalTtlMs: day })
    );
  });

  it.each(['KYBERION_SUDO', 'KYBERION_SUDO_SCOPE'])(
    'keeps temporary %s authority in its original checkout',
    async (key) => {
      vi.stubEnv(key, key === 'KYBERION_SUDO' ? 'true' : 'all');
      const receipt = { status: 0, stdout: 'fixture', stderr: '' };
      mocks.local.mockReturnValue(receipt);
      const transport = vi.fn();
      await expect(
        publishWithWorktreeGovernance(
          { title: 'fix(vcs): elevated scope' },
          'stable',
          () => undefined,
          { governanceRoot: installation, gitRunner: run, transport }
        )
      ).resolves.toBe(receipt);
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it('rejects prototype-bearing data from the canonical child', async () => {
    await expect(
      publishWithWorktreeGovernance({ title: 'fix(vcs): fixture' }, 'stable', () => undefined, {
        governanceRoot: installation,
        gitRunner: run,
        transport: () => ({
          status: 0,
          stderr: '',
          stdout:
            'KYBERION_PR_GOVERNANCE_RESULT:{"ok":true,"result":{"status":0,"__proto__":{"polluted":true}}}\n',
        }),
      })
    ).rejects.toThrow(/dangerous JSON key/);
  });

  it('transports frozen content as data, keeps credentials out of stdin, and surfaces the canonical human command', async () => {
    const print = vi.fn();
    const transport = vi.fn(({ payload, env, root }) => {
      const input = JSON.parse(payload);
      expect(root).toBe(installation);
      expect(input.mutation.operation).toBe('pr_create');
      expect(input.mutation.params).toEqual({
        cwd: current,
        title: 'fix(pr): title',
        head: 'work',
        base: 'main',
        body: 'protected PR text',
      });
      expect(input.mutation.params).not.toHaveProperty('bodyFile');
      expect(input.bodySourceTier).toBe('protected_or_unknown');
      expect(input.invocationId).toBe('stable');
      expect(input.coreUrl).toMatch(/\/libs\/core\/dist\/$/);
      expect(payload).not.toContain('fixture-secret');
      expect(env.GH_TOKEN).toBe('fixture-secret');
      return {
        status: 0,
        stderr: '',
        stdout:
          'harmless startup log\nKYBERION_PR_GOVERNANCE_RESULT:' +
          JSON.stringify({
            ok: false,
            error: '[EXTERNAL_APPROVAL_REQUIRED] apr-1',
            lines: [`Approve at ${installation}: apr-1`],
          }) +
          '\n',
      };
    });
    await expect(
      publishWithWorktreeGovernance(
        {
          title: 'fix(pr): title',
          head: 'work',
          base: 'main',
          bodyFile,
          env: { GH_TOKEN: 'fixture-secret' },
        },
        'stable',
        print,
        { governanceRoot: installation, gitRunner: run, transport }
      )
    ).rejects.toThrow(/EXTERNAL_APPROVAL_REQUIRED/);
    expect(print).toHaveBeenCalledWith(`Approve at ${installation}: apr-1`);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('returns the child receipt and refuses a missing/failed child response without a retry', async () => {
    const receipt = { status: 0, stdout: 'https://github.com/fixture/repo/pull/1', stderr: '' };
    const transport = vi.fn(() => ({
      status: 0,
      stderr: '',
      stdout:
        'KYBERION_PR_GOVERNANCE_RESULT:' + JSON.stringify({ ok: true, result: receipt }) + '\n',
    }));
    await expect(
      publishWithWorktreeGovernance({ title: 'fix(pr): fixture' }, 'stable', () => undefined, {
        governanceRoot: installation,
        gitRunner: run,
        transport,
      })
    ).resolves.toEqual(receipt);
    const unavailable = vi.fn(() => ({ status: 1, stdout: '', stderr: 'unavailable' }));
    await expect(
      publishWithWorktreeGovernance({ title: 'fix(pr): fixture' }, 'stable', () => undefined, {
        governanceRoot: installation,
        gitRunner: run,
        transport: unavailable,
      })
    ).rejects.toThrow(/Verify prior publication/);
    expect(unavailable).toHaveBeenCalledTimes(1);
  });
});
