import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { verifyRepositoryAssetBlob } from '../../libs/core/information-assets/repository-asset-proof.js';

describe('repository Asset branch evidence', () => {
  const commit = 'a'.repeat(40);
  const bytes = Buffer.from('accepted contents\n');
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const input = {
    cwd: '/repo/asset',
    branch: 'main',
    repositoryPath: 'data/index.txt',
    bytes,
  };

  function runner(found: string) {
    const results = ['', commit, 'asset/', 'sha1', found];
    return vi.fn(() => ({ status: 0, stdout: results.shift() ?? '', stderr: '' }));
  }

  it('verifies the accepted bytes at the registered branch commit and repository path', () => {
    const run = runner(blob);
    expect(verifyRepositoryAssetBlob(input, run)).toEqual({
      branch: 'main',
      repository_path: 'data/index.txt',
      commit,
      blob,
    });
    expect(run).toHaveBeenLastCalledWith(
      ['rev-parse', '--verify', '--end-of-options', `${commit}:asset/data/index.txt`],
      input.cwd
    );
  });

  it('pins the requested remote branch advertisement before comparing the stored blob', () => {
    const results = ['', 'asset/', 'sha1', blob];
    const run = vi.fn(() => ({ status: 0, stdout: results.shift() ?? '', stderr: '' }));
    const remoteUrl = 'https://example.test/company/repository.git';
    const readRemote = vi.fn(() => ({ verified: true, head: commit }));
    expect(verifyRepositoryAssetBlob({ ...input, remoteUrl }, run, readRemote)).toMatchObject({
      commit, blob, remote_url: remoteUrl,
    });
    expect(readRemote).toHaveBeenCalledWith(input.cwd, remoteUrl, expect.any(Function), 'refs/heads/main');
    expect(run).not.toHaveBeenCalledWith(
      ['rev-parse', '--verify', '--end-of-options', 'refs/heads/main^{commit}'], input.cwd
    );
    readRemote.mockReturnValueOnce({ verified: false, head: '' });
    expect(() => verifyRepositoryAssetBlob({ ...input, remoteUrl }, run, readRemote))
      .toThrow(/remote branch could not be verified/);
  });

  it('rejects drift and rejects out-of-scope paths before invoking Git', () => {
    expect(() => verifyRepositoryAssetBlob(input, runner('b'.repeat(40)))).toThrow(/differs/);
    const run = runner(blob);
    expect(() => verifyRepositoryAssetBlob({ ...input, repositoryPath: '../private' }, run))
      .toThrow(/Invalid repository-relative path/);
    expect(run).not.toHaveBeenCalled();
  });
});
