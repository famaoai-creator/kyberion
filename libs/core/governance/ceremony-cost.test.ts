import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import {
  classifyCeremonyCommand,
  computeCeremonyCost,
  loadCeremonyCostPolicy,
  readAgentToolCalls,
  type AgentToolCall,
} from './ceremony-cost.js';
import { compileSafeRegex } from '../shell/shell-command-normalize.js';

const policy = loadCeremonyCostPolicy();

describe('ceremony cost', () => {
  it('ships only patterns the safe-regex compiler accepts', () => {
    for (const category of policy.categories) {
      for (const pattern of category.command_regex) {
        expect(() => compileSafeRegex(pattern), `${category.id}: ${pattern}`).not.toThrow();
      }
    }
  });

  it('classifies governance, verification and work commands with the shipped policy', () => {
    const cases: Array<[string, string | undefined]> = [
      ['pnpm -s mission record-evidence MSN-X t1 "note" --actor-id a', 'mission-lifecycle'],
      ['cd /repo && pnpm mission kickoff MSN-X --tier public', 'mission-lifecycle'],
      ['pnpm kyberion now --json', 'accountability'],
      ['pnpm kyberion goal "the report lands by noon"', 'accountability'],
      ['pnpm pipeline --input pipelines/baseline-check.json', 'session-baseline'],
      ['pnpm -s check:docs-impact --out x.md', 'pr-readiness'],
      ['pnpm -s check -- --changed', 'gates-and-tests'],
      ['pnpm -s exec vitest run libs/core/x.test.ts', 'gates-and-tests'],
      ['gh pr checks 12 --watch', 'gates-and-tests'],
      ['grep -n "pnpm mission" docs/x.md', undefined],
      ['pnpm kyberion read report.pdf', undefined],
      ['git commit -m "x"', undefined],
    ];
    for (const [command, expected] of cases) {
      expect(classifyCeremonyCommand(command, policy)?.id, command).toBe(expected);
    }
  });

  it('credits each call with the gap since the previous one, capped at the idle cap', () => {
    const t0 = Date.parse('2026-12-05T00:00:00Z');
    const calls: AgentToolCall[] = [
      { ts: t0, tool: 'Bash', command: 'pnpm kyberion now --json' },
      { ts: t0 + 60_000, tool: 'Edit' },
      { ts: t0 + 120_000, tool: 'Bash', command: 'pnpm -s mission record-evidence M t "n"' },
      { ts: t0 + 180_000, tool: 'Bash', command: 'pnpm -s check -- --changed' },
      // a person was away: credited at most idle_cap_ms
      { ts: t0 + 180_000 + 5 * 3_600_000, tool: 'Write' },
    ];
    const cost = computeCeremonyCost(calls, { ...policy, idle_cap_ms: 600_000 });
    expect(cost.tool_calls).toBe(5);
    expect(cost.ms).toEqual({ ceremony: 60_000, verification: 60_000, work: 660_000 });
    expect(cost.calls).toEqual({ ceremony: 2, verification: 1, work: 2 });
    expect(cost.ceremony_share).toBeCloseTo(60 / 780);
    expect(cost.verification_share).toBeCloseTo(60 / 780);
    expect(cost.by_category).toEqual({
      accountability: { calls: 1, ms: 0 },
      'mission-lifecycle': { calls: 1, ms: 60_000 },
      'gates-and-tests': { calls: 1, ms: 60_000 },
    });
  });

  it('reports no share when no time was credited', () => {
    const cost = computeCeremonyCost([{ ts: 1, tool: 'Read' }], policy);
    expect(cost.ceremony_share).toBeNull();
    expect(cost.verification_share).toBeNull();
  });

  describe('readAgentToolCalls', () => {
    let root = '';
    afterEach(() => {
      vi.restoreAllMocks();
      if (root && safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
    });

    it('keeps hook-recorded tool calls inside the window, with commands for shell calls only', () => {
      root = pathResolver.sharedTmp(`ceremony-cost-test-${process.pid}-${Date.now()}`);
      safeMkdir(path.join(root, 'logs/audit'), { recursive: true });
      vi.spyOn(pathResolver, 'shared').mockImplementation((sub = '') => path.join(root, sub));
      const row = (id: string, timestamp: string, extra: Record<string, unknown>) =>
        JSON.stringify({ id, timestamp, result: 'completed', ...extra });
      safeWriteFile(
        path.join(root, 'logs/audit/audit-2026-12-05.jsonl'),
        [
          row('a0', '2026-12-05T00:59:00Z', {
            action: 'claude_code_tool',
            metadata: { tool: 'Bash', command: 'ls' },
          }),
          row('a1', '2026-12-05T01:00:00Z', {
            action: 'claude_code_tool',
            metadata: { tool: 'Bash', command: 'pnpm kyberion now' },
          }),
          row('a2', '2026-12-05T01:01:00Z', {
            action: 'claude_code_tool',
            metadata: { tool: 'Edit', command: 'ignored' },
          }),
          row('a3', '2026-12-05T01:02:00Z', { action: 'policy_evaluation', metadata: {} }),
          row('a4', '2026-12-05T02:00:01Z', {
            action: 'claude_code_tool',
            metadata: { tool: 'Bash', command: 'late' },
          }),
        ].join('\n') + '\n'
      );
      const since = Date.parse('2026-12-05T01:00:00Z');
      const until = Date.parse('2026-12-05T02:00:00Z');
      expect(readAgentToolCalls(since, until)).toEqual([
        { ts: since, tool: 'Bash', command: 'pnpm kyberion now' },
        { ts: since + 60_000, tool: 'Edit' },
      ]);
    });
  });
});
