import { describe, expect, it } from 'vitest';
import {
  EXPLAIN_USAGE,
  WHY_USAGE,
  resolveExplainTarget,
  runExplainCommand,
  runWhyCommand,
} from './cli-account.js';

const NOW = new Date('2026-12-02T09:30:00.000Z');

describe('runWhyCommand', () => {
  it('records the joined reason against the only active mission', async () => {
    const recorded: unknown[] = [];
    const out: string[] = [];
    await runWhyCommand(['keep', 'one', 'store'], (text) => out.push(text), {
      locale: 'en',
      record: (entry) => recorded.push(entry),
      activeMission: () => 'MSN-A',
    });
    expect(recorded).toEqual([
      expect.objectContaining({
        action: 'agent.rationale',
        metadata: { reason: 'keep one store', mission_id: 'MSN-A' },
      }),
    ]);
    expect(out[0]).toBe('Recorded: keep one store');
  });

  it('honours --mission and --actor and rejects bad input', async () => {
    const recorded: Array<{ agentId: string; metadata: Record<string, unknown> }> = [];
    await runWhyCommand(['--mission', 'msn-b', '--actor', 'codex', 'because'], () => {}, {
      record: (entry) => recorded.push(entry),
      activeMission: () => 'MSN-A',
    });
    expect(recorded[0].agentId).toBe('codex');
    expect(recorded[0].metadata.mission_id).toBe('MSN-B');
    await expect(runWhyCommand([], () => {}, { record: () => {} })).rejects.toThrow(/Usage/u);
    await expect(
      runWhyCommand(['--mission', 'nope', 'x'], () => {}, { record: () => {} })
    ).rejects.toThrow(/MSN-/u);
    const out: string[] = [];
    await runWhyCommand(['--help'], (text) => out.push(text));
    expect(out[0]).toBe(WHY_USAGE);
  });
});

describe('resolveExplainTarget', () => {
  it('resolves today, durations and missions', () => {
    expect(resolveExplainTarget(undefined, NOW).since.toISOString()).toBe(
      '2026-12-02T00:00:00.000Z'
    );
    expect(resolveExplainTarget('2h', NOW).since.toISOString()).toBe('2026-12-02T07:30:00.000Z');
    expect(resolveExplainTarget('1d', NOW).since.toISOString()).toBe('2026-12-01T09:30:00.000Z');
    const target = resolveExplainTarget('msn-a', NOW, () => '2026-11-30T00:00:00.000Z');
    expect(target).toMatchObject({ missionId: 'MSN-A' });
    expect(target.since.toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(() => resolveExplainTarget('last week', NOW)).toThrow(/Unknown period/u);
  });
});

describe('runExplainCommand', () => {
  it('prints text by default and JSON with --json', async () => {
    const readSources = () => ({
      since: new Date('2026-12-02T00:00:00.000Z'),
      until: NOW,
      entries: [],
      missions: [],
    });
    const text: string[] = [];
    await runExplainCommand([], (value) => text.push(value), {
      locale: 'en',
      now: NOW,
      readSources,
    });
    expect(text[0]).toMatch(/^What happened \(2026-12-02 00:00 – 2026-12-02 09:30 UTC\)/u);
    const json: string[] = [];
    await runExplainCommand(['--json'], (value) => json.push(value), { now: NOW, readSources });
    expect(JSON.parse(json[0]).remaining).toEqual([]);
    const help: string[] = [];
    await runExplainCommand(['--help'], (value) => help.push(value));
    expect(help[0]).toBe(EXPLAIN_USAGE);
  });
});
