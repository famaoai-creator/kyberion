import { externalApprovalFixture } from '../../../tests/helpers/external-approval-fixture.js';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./cwd-scope.js', () => ({ assertVcsCwdScope: vi.fn() }));
import { randomUUID } from 'node:crypto';
import { sharedTmp } from '../path-resolver.js';
import { safeWriteFile, safeRmSync } from '../secure-io.js';
const bodyPath = sharedTmp('vcs-review-' + randomUUID() + '.md');
beforeAll(() => safeWriteFile(bodyPath, 'Fixture review body'));
afterAll(() => safeRmSync(bodyPath, { force: true }));
const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  audit: vi.fn(),
  reserve: vi.fn(),
  body: 'reviewed body',
  runtimeTier: 'public',
  runtimeTenant: undefined as string | undefined,
}));
vi.mock('../scope-context.js', () => ({
  resolveScopeContext: () => ({ tier: mocks.runtimeTier, tenant_slug: mocks.runtimeTenant }),
}));
vi.mock('../governance/approval-gate.js', () => ({ enforceApprovalGate: mocks.gate }));
vi.mock('../governance/audit-chain.js', () => ({ auditChain: { record: mocks.audit } }));
vi.mock('../governance/external-operation-store.js', () => ({
  reserveExternalOperation: mocks.reserve,
}));
vi.mock('../secure-io.js', async (original) => {
  const actual = await original<typeof import('../secure-io.js')>();
  return {
    ...actual,
    safeReadFile: (file: string, options?: Parameters<typeof actual.safeReadFile>[1]) =>
      file === bodyPath ? mocks.body : actual.safeReadFile(file, options),
  };
});
import { readGitRemotePublicationHead } from './git-publication-source.js';
import { gitRun, gitPush, gitFetch, gitStatus, type VcsCommandRunner } from './git.js';
import {
  ghPrCreate,
  ghPrMerge,
  ghPrView,
  ghRun,
  ghMust,
  withPrPublicationBodySource,
} from './github.js';
import { withExternalOperationAuthority } from '../governance/external-operation.js';

describe('canonical VCS external governance', () => {
  let sha = 'a'.repeat(40);
  let remote = 'https://github.com/owner/repo.git';
  let prSha = 'a'.repeat(40);
  let calls: Array<{ bin: string; args: string[] }>;
  let mutationStatus: number;
  let history: string;
  let privateRepository: boolean;
  let advertisedHead: string;
  const run: VcsCommandRunner = (bin, args) => {
    calls.push({ bin, args });
    let stdout = '';
    if (bin === 'git') {
      if (args[0] === 'remote') stdout = remote;
      else if (args[0] === 'rev-parse')
        stdout = args[1] === '--is-shallow-repository' ? 'false' : sha;
      else if (args[0] === '--no-replace-objects') stdout = history;
      else if (args[0] === 'ls-remote') stdout = `${advertisedHead}\tHEAD`;
      else if (args[0] === 'symbolic-ref') stdout = 'feature';
      else if (args[0] === 'push')
        return { status: mutationStatus, stdout: '', stderr: 'connection lost after send' };
    } else if (args[0] === 'repo')
      stdout = JSON.stringify({
        nameWithOwner: 'owner/repo',
        url: 'https://github.com/owner/repo',
      });
    else if (args[0] === 'api') stdout = JSON.stringify({ sha, private: privateRepository });
    else if (args[0] === 'pr' && args[1] === 'view')
      stdout = JSON.stringify({
        number: 7,
        url: 'https://github.com/owner/repo/pull/7',
        headRefOid: prSha,
        baseRefOid: 'c'.repeat(40),
      });
    else if (args[0] === 'pr' && ['create', 'merge'].includes(args[1]))
      return { status: mutationStatus, stdout: 'https://github.com/owner/repo/pull/7', stderr: '' };
    return { status: 0, stdout, stderr: '' };
  };
  const trusted = <T>(body: () => T) =>
    withExternalOperationAuthority(() => ({ agentId: 'owner', invocationId: 'invocation' }), body);
  const sent = () =>
    calls.filter(
      ({ args }) =>
        args[0] === 'push' || (args[0] === 'pr' && ['create', 'merge'].includes(args[1]))
    );
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    sha = 'a'.repeat(40);
    prSha = sha;
    remote = 'https://github.com/owner/repo.git';
    mutationStatus = 0;
    history = 'src/index.ts\0';
    privateRepository = false;
    advertisedHead = 'd'.repeat(40);
    mocks.runtimeTier = 'public';
    mocks.runtimeTenant = undefined;
    mocks.body = 'reviewed body';
    mocks.gate.mockReturnValue({ allowed: false, status: 'human_required' });
  });
  it('accepts one exact branch advertisement and rejects additional fields or lines', () => {
    const ref = 'refs/heads/main';
    const head = 'a'.repeat(40);
    const read = (stdout: string) =>
      readGitRemotePublicationHead('/fixture', remote, () => ({ status: 0, stdout, stderr: '' }), ref);
    expect(read(`${head.toUpperCase()}\t${ref}\r\n`)).toEqual({ verified: true, head });
    expect(read(`${head}\t${ref}\t\n`)).toEqual({ verified: false });
    expect(read(`${head}\t${ref} \n`)).toEqual({ verified: false });
    expect(read(`${head}\t${ref}\n\n`)).toEqual({ verified: false });
    expect(read(`${head}\tHEAD\n`)).toEqual({ verified: false });
  });

  it('blocks direct canonical push/create/merge with no trusted authority', async () => {
    await expect(gitPush('/fixture', { ref: 'feature' }, run)).rejects.toThrow(
      'EXTERNAL_APPROVAL_REQUIRED'
    );
    expect(() =>
      ghPrCreate({ cwd: '/fixture', title: 'review', head: 'feature', base: 'main' }, run)
    ).toThrow('EXTERNAL_APPROVAL_REQUIRED');
    expect(() => ghPrMerge({ cwd: '/fixture', ref: '7' }, run)).toThrow(
      'EXTERNAL_APPROVAL_REQUIRED'
    );
    expect(sent()).toEqual([]);
  });
  it('pins push to approved remote URL and commit SHA, then sets upstream locally', async () => {
    mocks.gate.mockReturnValue({
      allowed: true,
      status: 'approved',
      requestId: 'exact-fixture-approval',
    });
    await trusted(() => gitPush('/fixture', { ref: 'feature', setUpstream: true }, run));
    expect(sent()[0].args).toEqual(['push', '--', remote, `${sha}:refs/heads/feature`]);
    expect(
      calls.some(({ args }) => args[0] === 'config' && args[1] === 'branch.feature.remote')
    ).toBe(true);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ outcome: 'succeeded' }) })
    );
  });
  it.each(['sha', 'remote'])(
    'rejects changed push %s after approval before sending',
    async (field) => {
      mocks.gate.mockImplementation(() => {
        if (field === 'sha') sha = 'b'.repeat(40);
        else remote = 'https://github.com/evil/repo.git';
        return { allowed: true, status: 'approved', requestId: 'exact-fixture-approval' };
      });
      await expect(trusted(() => gitPush('/fixture', { ref: 'feature' }, run))).rejects.toThrow(
        'VCS_SNAPSHOT_CHANGED'
      );
      expect(sent()).toEqual([]);
    }
  );
  it('binds deleted personal history and verified privacy into the real push effect', async () => {
    history = 'src/index.ts\0\nknowledge/personal/deleted.md\0';
    privateRepository = true;
    mocks.runtimeTier = 'personal';
    mocks.gate.mockReturnValue({ allowed: true, status: 'approved', requestId: 'exact' });
    const resolver = vi.fn(() => ({ agentId: 'owner', invocationId: 'private-history' }));
    await withExternalOperationAuthority(resolver, () =>
      gitPush('/fixture', { ref: 'feature' }, run)
    );
    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'vcs:push',
        effect: expect.objectContaining({
          publication_source_tier: 'personal',
          repository_visibility: 'private',
          publication_history_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        }),
      })
    );
    expect(sent()).toHaveLength(1);
  });
  it('rejects changed private repository visibility before sending an approved push', async () => {
    history = 'knowledge/personal/deleted.md\0';
    privateRepository = true;
    mocks.runtimeTier = 'personal';
    mocks.gate.mockImplementation(() => {
      privateRepository = false;
      return { allowed: true, status: 'approved', requestId: 'exact' };
    });
    await expect(trusted(() => gitPush('/fixture', { ref: 'feature' }, run))).rejects.toThrow(
      'VCS_SNAPSHOT_CHANGED'
    );
    expect(sent()).toEqual([]);
  });
  it('does not need GitHub CLI access for a public source in a public runtime', async () => {
    mocks.gate.mockReturnValue({ allowed: true, status: 'approved', requestId: 'exact' });
    const gitOnly: VcsCommandRunner = (command, args, options) => {
      if (command === 'gh') throw new Error('gh not installed');
      return run(command, args, options);
    };
    await trusted(() => gitPush('/fixture', { ref: 'feature' }, gitOnly));
    expect(sent()).toHaveLength(1);
  });
  it('does not let exact approval override a public runtime reading personal history', async () => {
    history = 'knowledge/personal/deleted.md\0';
    privateRepository = true;
    mocks.gate.mockReturnValue({ allowed: true, status: 'approved', requestId: 'exact' });
    await expect(trusted(() => gitPush('/fixture', { ref: 'feature' }, run))).rejects.toThrow(
      'VCS_SOURCE_SCOPE_DENIED'
    );
    expect(mocks.gate).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });
  it('does not let exact approval publish a personal runtime to a public repository', async () => {
    mocks.runtimeTier = 'personal';
    mocks.gate.mockReturnValue({ allowed: true, status: 'approved', requestId: 'exact' });
    await expect(trusted(() => gitPush('/fixture', { ref: 'feature' }, run))).rejects.toThrow(
      'VCS_SOURCE_SCOPE_DENIED'
    );
    expect(mocks.gate).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });
  it('rechecks the actual remote baseline after approval instead of trusting tracking refs', async () => {
    mocks.gate.mockImplementation(() => {
      advertisedHead = 'e'.repeat(40);
      return { allowed: true, status: 'approved', requestId: 'exact' };
    });
    await expect(trusted(() => gitPush('/fixture', { ref: 'feature' }, run))).rejects.toThrow(
      'VCS_SNAPSHOT_CHANGED'
    );
    expect(sent()).toEqual([]);
  });
  it('captures body file in PR approval and sends immutable content to explicit repository', () => {
    mocks.gate.mockReturnValue({
      allowed: true,
      status: 'approved',
      requestId: 'exact-fixture-approval',
    });
    trusted(() =>
      ghPrCreate(
        {
          cwd: '/fixture',
          title: 'review',
          head: 'feature',
          base: 'main',
          bodyFile: bodyPath,
        },
        run
      )
    );
    expect(sent()[0].args).toContain('reviewed body');
    expect(sent()[0].args).toContain('https://github.com/owner/repo');
    expect(sent()[0].args).not.toContain('--body-file');
  });
  it('keeps frozen inline PR bytes and their protected worktree provenance', () => {
    mocks.gate.mockReturnValue({
      allowed: true,
      status: 'approved',
      requestId: 'exact-fixture-approval',
    });
    const resolver = vi.fn(() => ({ agentId: 'owner', invocationId: 'frozen-body' }));
    const body = '\n  protected review text  \n';
    withExternalOperationAuthority(resolver, () =>
      withPrPublicationBodySource('protected_or_unknown', () =>
        ghPrCreate({ title: 'review', head: 'feature', base: 'main', body }, run)
      )
    );
    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        effect: expect.objectContaining({ body, body_source_tier: 'protected_or_unknown' }),
      })
    );
    expect(sent()[0].args).toContain(body);
  });
  it('never lets a transport provenance context declassify a protected body file', () => {
    mocks.gate.mockReturnValue({
      allowed: true,
      status: 'approved',
      requestId: 'exact-fixture-approval',
    });
    const resolver = vi.fn(() => ({ agentId: 'owner', invocationId: 'file-body' }));
    withExternalOperationAuthority(resolver, () =>
      withPrPublicationBodySource('public', () =>
        ghPrCreate({ title: 'review', head: 'feature', base: 'main', bodyFile: bodyPath }, run)
      )
    );
    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        effect: expect.objectContaining({ body_source_tier: 'protected_or_unknown' }),
      })
    );
  });
  it('rejects edited PR review body after approval', () => {
    mocks.gate.mockImplementation(() => {
      mocks.body = 'changed';
      return { allowed: true, status: 'approved', requestId: 'exact-fixture-approval' };
    });
    expect(() =>
      trusted(() =>
        ghPrCreate({ title: 'review', head: 'feature', base: 'main', bodyFile: bodyPath }, run)
      )
    ).toThrow('VCS_SNAPSHOT_CHANGED');
    expect(sent()).toEqual([]);
  });
  it('uses PR head commit compare-and-swap for merge', () => {
    mocks.gate.mockReturnValue({
      allowed: true,
      status: 'approved',
      requestId: 'exact-fixture-approval',
    });
    trusted(() => ghPrMerge({ cwd: '/fixture', ref: '7' }, run));
    expect(sent()[0].args).toEqual(
      expect.arrayContaining([
        '--match-head-commit',
        prSha,
        '--repo',
        'https://github.com/owner/repo',
      ])
    );
  });
  it('rejects changed PR head before merge', () => {
    mocks.gate.mockImplementation(() => {
      prSha = 'b'.repeat(40);
      return { allowed: true, status: 'approved', requestId: 'exact-fixture-approval' };
    });
    expect(() => trusted(() => ghPrMerge({ ref: '7' }, run))).toThrow('VCS_SNAPSHOT_CHANGED');
    expect(sent()).toEqual([]);
  });
  it('never retries an ambiguous push and records unknown', async () => {
    mocks.gate.mockReturnValue({
      allowed: true,
      status: 'approved',
      requestId: 'exact-fixture-approval',
    });
    mutationStatus = 1;
    await trusted(() => gitPush('/fixture', { ref: 'feature' }, run));
    expect(sent()).toHaveLength(1);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ outcome: 'unknown' }) })
    );
  });
  it('keeps network reads and local reads automatic and rejects raw mutation bypass', () => {
    gitFetch('/fixture', {}, run);
    gitStatus('/fixture', {}, run);
    ghPrView({ ref: '7' }, run);
    expect(mocks.gate).not.toHaveBeenCalled();
    expect(() => ghRun(['pr', 'merge', '7'], {}, run)).toThrow('VCS_TYPED_VERB_REQUIRED');
    expect(() => ghMust(['pr', 'create', '--title', 'unsafe'], {}, run)).toThrow(
      'VCS_TYPED_VERB_REQUIRED'
    );
    expect(sent()).toEqual([]);
  });
  it.each([
    ['-C', '/fixture', 'push', 'origin', 'HEAD'],
    ['-c', 'remote.origin.url=https://example.test/repo', 'push'],
    ['send-email', 'HEAD'],
    ['remote', 'update'],
    ['custom-network-alias'],
  ])('rejects generic git network/global-option bypass %j', (...args) => {
    const transport = vi.fn();
    expect(() => gitRun(args, '/fixture', transport)).toThrow('VCS_TYPED_VERB_REQUIRED');
    expect(transport).not.toHaveBeenCalled();
  });
  it('does not reinterpret a tag ref as a branch publication target', async () => {
    await expect(gitPush('/fixture', { ref: 'refs/tags/v1' }, run)).rejects.toThrow(
      'VCS_GIT_INVALID'
    );
    expect(sent()).toEqual([]);
    expect(mocks.gate).not.toHaveBeenCalled();
  });
});

vi.mock('../governance/approval-store.js', async (original) => ({
  ...(await original<typeof import('../governance/approval-store.js')>()),
  evaluateApprovalUsability: () => null,
  loadApprovalRequest: (_channel: string, id: string) => {
    const params = mocks.gate.mock.calls.at(-1)?.[0];
    return params ? externalApprovalFixture(params, id) : null;
  },
}));
// approval-separation-of-duties defines these; its importers bypass the facade.
vi.mock('../governance/approval-separation-of-duties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../governance/approval-separation-of-duties.js')>()),
  evaluateApprovalUsability: () => null,
}));
// approval-store-reader defines these; its importers bypass the facade.
vi.mock('../governance/approval-store-reader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../governance/approval-store-reader.js')>()),
  loadApprovalRequest: (_channel: string, id: string) => {
    const params = mocks.gate.mock.calls.at(-1)?.[0];
    return params ? externalApprovalFixture(params, id) : null;
  },
}));
