import { describe, expect, it, vi } from 'vitest';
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

  it('reports the lane and why in JSON, full when the lane facts are missing', async () => {
    const out: string[] = [];
    await runNowCommand(['--json'], (text) => out.push(text), { readSources: sources });
    const parsed = JSON.parse(out[0]);
    expect(parsed.lane).toBe('full');
    expect(parsed.lane_reasons).toEqual(['lane_facts_unavailable']);
    const text: string[] = [];
    await runNowCommand([], (line) => text.push(line), {
      locale: 'en',
      readSources: () => ({
        ...sources(),
        lane_facts: {
          operations_halted: false,
          tenant_selected: true,
          active_missions: [],
          person_charters: [],
          escalations: [],
        },
      }),
    });
    expect(text[0]).toContain(
      'Lane: full — the mission gate applies (a tenant is selected, no personal charter in force)'
    );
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

describe('runNowCommand lessons hint (B2)', () => {
  const withLessons = (): OperatorNowSources => ({
    ...sources(),
    missions: [
      {
        mission_id: 'MSN-A',
        success_criteria: ['I can decide'],
        verification_method: 'human_acceptance',
        status: 'validating',
        last_event_at: '2026-12-02T04:00:00.000Z',
      },
    ],
    session_lessons_shown: 2,
  });

  it('shows the hint each time it applies, in text and JSON alike, and changes nothing', async () => {
    const out: string[] = [];
    await runNowCommand([], (text) => out.push(text), { locale: 'en', readSources: withLessons });
    await runNowCommand([], (text) => out.push(text), { locale: 'en', readSources: withLessons });
    await runNowCommand(['--json'], (text) => out.push(text), {
      locale: 'en',
      readSources: withLessons,
    });
    expect(out[0]).toContain('2 past lessons were shown in this session.');
    expect(out[1]).toContain('2 past lessons were shown in this session.');
    expect(JSON.parse(out[2]!).lessons_hint).toEqual(expect.objectContaining({ count: 2 }));
  });
});
