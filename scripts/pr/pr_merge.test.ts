import { describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  withAuthority: vi.fn((_options: unknown, dispatch: () => unknown) => dispatch()),
  governed: vi.fn(async () => ({ status: 0 })),
}));
vi.mock('@agent/core/governance/external-operation-runtime', async () => ({
  ...(await vi.importActual<typeof import('@agent/core/governance/external-operation-runtime')>(
    '@agent/core/governance/external-operation-runtime'
  )),
  withRuntimeExternalOperationAuthority: runtime.withAuthority,
}));
vi.mock('../lib/pr/pr-worktree-governance.js', () => ({
  runVcsMutationWithWorktreeGovernance: runtime.governed,
}));

import { VCS_HOST_APPROVAL_TTL_MS } from '@agent/core/vcs/publication-host';
import {
  approvalHint,
  formatDuration,
  governedMergeStep,
  main,
  parseMergeArgs,
} from './pr_merge.js';

describe('pr merge', () => {
  it('parses a PR ref with defaults', () => {
    expect(parseMergeArgs(['1534'])).toEqual({
      ref: '1534',
      checksTimeoutMinutes: 30,
      method: 'merge',
    });
    expect(
      parseMergeArgs([
        'https://github.com/o/r/pull/7',
        '--checks-timeout-minutes',
        '45',
        '--method',
        'squash',
      ])
    ).toEqual({ ref: 'https://github.com/o/r/pull/7', checksTimeoutMinutes: 45, method: 'squash' });
  });

  it('rejects refs and values that are not what they claim', () => {
    expect(() => parseMergeArgs([])).toThrow(/exactly one/);
    expect(() => parseMergeArgs(['main'])).toThrow(/not a PR number/);
    expect(() => parseMergeArgs(['007'])).toThrow(/not a PR number/);
    expect(() => parseMergeArgs(['https://evil/pull/1'])).toThrow(/not a PR number/);
    expect(() => parseMergeArgs(['1', '--checks-timeout-minutes', '0'])).toThrow(/1 to 180/);
    expect(() => parseMergeArgs(['1', '--method', 'force'])).toThrow(/--method/);
  });

  it('merges through the governed wait-then-merge verb and reports the merged head', async () => {
    const merge = vi.fn(async () => ({
      merged: true as const,
      number: 7,
      headSha: 'a'.repeat(40),
      waited_ms: 61_000,
    }));
    const lines: string[] = [];
    await main(['7', '--checks-timeout-minutes', '5'], (line) => lines.push(String(line)), merge);
    expect(merge).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: '7',
        method: 'merge',
        deleteBranch: true,
        checksTimeoutMs: 300_000,
        mergeStep: expect.any(Function),
      })
    );
    expect(lines.at(-1)).toBe(
      '[pr:merge] Merged #7 at aaaaaaaaaa and deleted its branch (waited 1m01s for checks).'
    );
  });

  it('turns the merge approval request into the command that decides it', async () => {
    const merge = vi.fn(async () => {
      throw new Error('[EXTERNAL_APPROVAL_REQUIRED] needs approval | approval: req-42');
    });
    await expect(main(['7'], () => undefined, merge)).rejects.toThrow(
      'next: pnpm kyberion approvals --approve req-42, then rerun pnpm kyberion pr merge 7'
    );
    expect(approvalHint(new Error('other'), '7')).toBeUndefined();
    // a headless gate that opened no request says so instead of pointing at an empty queue
    expect(
      approvalHint(
        new Error('[EXTERNAL_APPROVAL_REQUIRED] External operation requires approval'),
        '7'
      )
    ).toMatch(
      /opened no approval request .*next: run pnpm kyberion pr merge 7 from a human terminal/
    );
  });

  it('formats the wait', () => {
    expect(formatDuration(412_000)).toBe('6m52s');
    expect(formatDuration(9_400)).toBe('9s');
  });

  it('surfaces a refusal instead of merging', async () => {
    const merge = vi.fn(async () => {
      throw new Error('[PR_MERGE_CHECKS_NOT_GREEN] merge refused; checks state=failure');
    });
    await expect(main(['7'], () => undefined, merge)).rejects.toThrow(/CHECKS_NOT_GREEN/);
  });

  it('opens the merge approval with a bounded lifetime under the host invocation key', async () => {
    await governedMergeStep(() => undefined)({
      ref: '7',
      method: 'merge',
      deleteBranch: true,
    } as never);
    expect(VCS_HOST_APPROVAL_TTL_MS).toBe(24 * 60 * 60 * 1000);
    // The host that runs the merge installs the step authority (the
    // installation root for a linked worktree); wrapping the forwarding call
    // here would pin the merge to the worktree, which holds no identity.
    expect(runtime.withAuthority).not.toHaveBeenCalled();
    expect(runtime.governed).toHaveBeenCalledTimes(1);
    expect(runtime.governed).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'pr_merge' }),
      expect.stringMatching(/\S/),
      expect.any(Function),
      { runtimeAuthority: { stepId: 'pr:merge', approvalTtlMs: VCS_HOST_APPROVAL_TTL_MS } }
    );
  });
});
