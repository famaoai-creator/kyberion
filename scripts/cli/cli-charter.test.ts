import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as pathResolver from '@agent/core/path-resolver';
import { safeRmSync } from '@agent/core/secure-io';
import { CHARTER_USAGE, runCharterCommand } from './cli-charter.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');

describe('runCharterCommand', () => {
  let rootDir = '';
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    rootDir = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `cli-charter-${randomUUID()}`
    );
    for (const key of ['KYBERION_BASE_ROLE', 'MISSION_ROLE']) saved[key] = process.env[key];
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.MISSION_ROLE = 'mission_controller';
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (rootDir) safeRmSync(rootDir, { recursive: true, force: true });
  });

  it('drafts the narrowest personal charter by default and shows the statement to sign', async () => {
    const out: string[] = [];
    const proposal = await runCharterCommand(
      ['propose', '--why', 'stop asking for reversible repo work', '--actor', 'claude-code'],
      (text) => out.push(text),
      { locale: 'en', now: NOW, rootDir }
    );
    expect(proposal).toMatchObject({
      tenant_slug: '',
      proposed_by: 'claude-code',
      proposed_by_kind: 'agent',
      form: expect.objectContaining({
        scope_kind: 'person',
        per_action: 0,
        per_day: 0,
        per_month: 0,
        allow_named_spend: false,
        allow_customer_outbound: false,
        expires_in_days: 30,
      }),
    });
    expect(out[0]).toMatch(/grants nothing until the accountable human signs/u);
    expect(out[0]).toContain('Why: stop asking for reversible repo work');
    expect(out[0]).toContain('Concierge');

    const shown: string[] = [];
    await runCharterCommand(['show', '--json'], (text) => shown.push(text), {
      now: NOW,
      rootDir,
    });
    expect(JSON.parse(shown[0]).proposal.proposed_by).toBe('claude-code');
  });

  it('drafts the reputational class the named operations need, and no more', async () => {
    const draft = async (...args: string[]) =>
      (await runCharterCommand(['propose', ...args], () => {}, { now: NOW, rootDir }))?.form
        .reputational_class_max;
    const repository = 'https://github.com/acme/widgets';
    expect(await draft()).toBe('A');
    expect(
      await draft(
        '--operation',
        JSON.stringify({ operation_id: 'vcs:pr_merge', repository, branch: 'main' })
      )
    ).toBe('A');
    expect(
      await draft('--operation', JSON.stringify({ operation_id: 'vcs:pr_create', repository }))
    ).toBe('B');
    expect(await draft('--decision', 'ingress_expose')).toBe('C');
  });

  it('refuses an invalid widening instead of drafting it', async () => {
    await expect(
      runCharterCommand(['propose', '--per-action', '9000', '--per-day', '100'], () => {}, {
        now: NOW,
        rootDir,
      })
    ).rejects.toThrow(/per_action <= per_day/u);
    await expect(
      runCharterCommand(['propose', '--per-day', 'lots'], () => {}, { now: NOW, rootDir })
    ).rejects.toThrow(/whole number/u);
  });

  it('prints usage without a subcommand', async () => {
    const out: string[] = [];
    await runCharterCommand([], (text) => out.push(text), { rootDir });
    expect(out[0]).toBe(CHARTER_USAGE);
  });
});
