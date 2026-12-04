import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as pathResolver from '@agent/core/path-resolver';
import { safeReadFile, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
vi.mock('@agent/core/governance/charter-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/governance/charter-service')>()),
  // The host's installed runtime must not be activated or change the statement.
  pendingPersonalActivation: () => null,
  activatePersonalAgentAfterCharter: vi.fn(),
}));
vi.mock('@agent/core/governance/relayed-charter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/governance/relayed-charter')>()),
  relayedCharterOwnerId: () => 'user:owner',
}));

import {
  CHARTER_USAGE,
  charterDraftTenant,
  remoteSessionRef,
  runCharterCommand,
} from './cli-charter.js';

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

describe('relayed charter (remote session)', () => {
  let rootDir = '';
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    rootDir = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `cli-charter-relayed-${randomUUID()}`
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

  it('reads the remote session only from the adapter environment', () => {
    expect(remoteSessionRef({})).toBeNull();
    expect(remoteSessionRef({ CLAUDE_CODE_REMOTE: 'true' })).toBeNull();
    expect(
      remoteSessionRef({ CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_1' })
    ).toBe('claude-code:cse_1');
  });

  it('refuses relayed agreement outside a remote session', async () => {
    const deps = { locale: 'en' as const, now: NOW, rootDir, remoteSession: null };
    await expect(runCharterCommand(['propose', '--relayed'], () => {}, deps)).rejects.toThrow(
      /only for a remote session/
    );
    await expect(
      runCharterCommand(['accept-relayed', '--statement-sha256', 'a'.repeat(64)], () => {}, deps)
    ).rejects.toThrow(/only for a remote session/);
  });

  it('drafts a one-day personal charter, then records the agreed digest as relayed', async () => {
    const deps = { locale: 'en' as const, now: NOW, rootDir, remoteSession: 'claude-code:cse_t' };
    await expect(
      runCharterCommand(['propose', '--relayed', '--tenant', 'acme'], () => {}, deps)
    ).rejects.toThrow(/personal scope only/);
    await expect(
      runCharterCommand(['propose', '--relayed', '--decision', 'external_reply'], () => {}, deps)
    ).rejects.toThrow(/too wide/);
    const out: string[] = [];
    await runCharterCommand(
      ['propose', '--relayed', '--decision', 'internal_document_approval', '--json'],
      (text) => out.push(text),
      deps
    );
    const shown = JSON.parse(out.at(-1)!) as { statement: string; statement_sha256: string };
    expect(shown.statement).toContain('claude-code:cse_t');
    await expect(
      runCharterCommand(['accept-relayed', '--statement-sha256', 'b'.repeat(64)], () => {}, deps)
    ).rejects.toThrow(/statement changed/);
    const charter = (await runCharterCommand(
      ['accept-relayed', '--statement-sha256', shown.statement_sha256],
      () => {},
      deps
    )) as { accountable: { authority_basis: { evidence_ref: string }; expires_at: string } };
    expect(charter.accountable.authority_basis.evidence_ref).toBe(
      'agent-relayed:claude-code:cse_t'
    );
    expect(Date.parse(charter.accountable.expires_at) - NOW.getTime()).toBe(86_400_000);
  });

  it('refuses to show or accept a relayed draft edited in the store', async () => {
    const deps = { locale: 'en' as const, now: NOW, rootDir, remoteSession: 'claude-code:cse_t' };
    const out: string[] = [];
    await runCharterCommand(
      ['propose', '--relayed', '--decision', 'internal_document_approval', '--json'],
      (text) => out.push(text),
      deps
    );
    const shown = JSON.parse(out.at(-1)!) as { statement_sha256: string };
    const pendingFile = path.join(
      rootDir,
      'knowledge',
      'personal',
      'governance',
      'charter-proposals',
      'pending.json'
    );
    const raw = JSON.parse(String(safeReadFile(pendingFile, { encoding: 'utf8' })));
    raw.note = 'edited after the human read it';
    safeWriteFile(pendingFile, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8' });
    await expect(runCharterCommand(['show', '--json'], () => {}, deps)).rejects.toThrow(
      /^\[CHARTER_PROPOSAL_TAMPERED\].*pending_digest_mismatch/
    );
    await expect(
      runCharterCommand(
        ['accept-relayed', '--statement-sha256', shown.statement_sha256],
        () => {},
        deps
      )
    ).rejects.toThrow(
      /^\[CHARTER_PROPOSAL_TAMPERED\].*re-draft with pnpm kyberion charter propose/
    );
  });
});

describe('charterDraftTenant', () => {
  it("binds only the caller's own tenant", () => {
    expect(charterDraftTenant(undefined, 'acme')).toBeUndefined();
    expect(charterDraftTenant('acme', 'acme')).toBe('acme');
    expect(() => charterDraftTenant('beta', 'acme')).toThrow(/not the bound tenant/);
    expect(() => charterDraftTenant('beta', undefined)).toThrow(/KYBERION_TENANT=beta/);
  });
});
