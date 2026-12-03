import { describe, expect, it } from 'vitest';
import { NOW_USAGE, runNowCommand } from './cli-now.js';
import type { OperatorNowSources } from '@agent/core/governance/operator-now';

const sources = (): OperatorNowSources => ({
  now: new Date('2026-12-02T05:00:00.000Z'),
  identity_name: 'Owner',
  operations_halted: false,
  charters: [],
  missions: [],
});

describe('runNowCommand', () => {
  it('prints plain text by default', async () => {
    const out: string[] = [];
    const snapshot = await runNowCommand([], (text) => out.push(text), {
      locale: 'en',
      readSources: sources,
    });
    expect(snapshot?.mode).toBe('safe');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^Now \(2026-12-02 05:00\)/u);
    expect(() => JSON.parse(out[0])).toThrow();
  });

  it('prints the same facts as JSON with --json', async () => {
    const out: string[] = [];
    await runNowCommand(['--json'], (text) => out.push(text), { readSources: sources });
    const parsed = JSON.parse(out[0]);
    expect(parsed.mode).toBe('safe');
    expect(parsed.responsible).toEqual({ actor: null, name: 'Owner', basis: 'identity' });
  });

  it('prints usage for --help and rejects unknown arguments', async () => {
    const out: string[] = [];
    await runNowCommand(['--help'], (text) => out.push(text), { readSources: sources });
    expect(out[0]).toBe(NOW_USAGE);
    await expect(runNowCommand(['--bogus'], () => {}, { readSources: sources })).rejects.toThrow(
      /Unknown argument: --bogus/u
    );
  });
});
