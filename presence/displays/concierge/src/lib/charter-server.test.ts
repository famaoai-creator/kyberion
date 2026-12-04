import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const members = vi.hoisted(() => ({
  byMember: {} as Record<string, { id: string; display_name: string; role?: 'owner' | 'approver' }>,
}));

vi.mock('./front-desk-member', () => ({
  resolveConciergeDecidedBy: vi.fn((viewer: { memberId?: string }) =>
    viewer.memberId ? (members.byMember[viewer.memberId] ?? null) : null
  ),
}));
vi.mock('@agent/core/organization/tenant-registry', () => ({
  listTenantProfileSlugs: vi.fn(() => ['acme', 'other-co']),
}));
vi.mock('@agent/core/organization/member-registry', () => ({ ensureOwnerMember: vi.fn() }));
const activation = vi.hoisted(() => ({
  pending: null as { agentId: string } | null,
  activated: [] as string[],
}));
vi.mock('@agent/core/governance/charter-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/governance/charter-service')>()),
  pendingPersonalActivation: vi.fn((signer: string) =>
    signer === 'user:owner' ? activation.pending : null
  ),
  activatePersonalAgentAfterCharter: vi.fn((agentId: string) => {
    activation.activated.push(agentId);
  }),
}));

import * as pathResolver from '@agent/core/path-resolver';
import { safeReadFile, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { submitCharterProposal } from '@agent/core/governance/charter-proposal';
import { findActiveCharter } from '@agent/core/governance/accountability-charter-registry';
import {
  PERSONAL_CHARTER_KEY,
  acceptPendingProposal,
  actOnCharter,
  actOnPersonalCharter,
  acceptCharterForViewer,
  dismissPersonalProposal,
  previewPendingProposal,
  readPersonalCharterEntry,
  charterTenants,
  dismissCharterProposal,
  previewCharter,
  proposeCharter,
  readCharterOverview,
} from './charter-server';

const NOW = new Date('2026-10-01T09:00:00.000Z');
const viewer = (memberId: string, tenants: string[] | 'all' = ['acme']) =>
  ({ tenantSlugs: tenants, source: 'token', memberId, role: 'localadmin' }) as never;
const form = (over: Record<string, unknown> = {}) => ({
  tenant_slug: 'acme',
  per_action: 100_000,
  per_day: 200_000,
  per_month: 1_000_000,
  max_loss_per_incident: 100_000,
  allow_named_spend: true,
  supersedes_decision_rights: false,
  deputies: ['user:carol'],
  expires_in_days: 90,
  ...over,
});

describe('charter-server', () => {
  let root = '';
  let savedPersona: string | undefined;
  let savedRole: string | undefined;
  const opts = () => ({ rootDir: root });

  beforeAll(() => {
    root = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `charter-srv-${randomUUID()}`
    );
    savedPersona = process.env.KYBERION_BASE_ROLE;
    savedRole = process.env.MISSION_ROLE;
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.MISSION_ROLE = 'mission_controller';
  });
  afterAll(() => {
    if (savedPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
    else process.env.KYBERION_BASE_ROLE = savedPersona;
    if (savedRole === undefined) delete process.env.MISSION_ROLE;
    else process.env.MISSION_ROLE = savedRole;
    if (root) safeRmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    members.byMember = {
      owner: { id: 'user:owner', display_name: 'Owner', role: 'owner' },
      carol: { id: 'user:carol', display_name: 'Carol', role: 'approver' },
      mallory: { id: 'user:mallory', display_name: 'Mallory', role: 'approver' },
    };
  });

  it('the tenant list is the viewer scope; a requested tenant only narrows', () => {
    expect(charterTenants(viewer('owner', 'all'))).toEqual(['acme', 'other-co']);
    expect(charterTenants(viewer('owner', ['acme']))).toEqual(['acme']);
    expect(charterTenants(viewer('owner', ['acme']), 'other-co')).toEqual([]);
    expect(charterTenants(viewer('owner', 'all'), 'other-co')).toEqual(['other-co']);
  });

  it('preview: owner gets the statement and digest; everyone else is refused with a reason', () => {
    const ok = previewCharter(viewer('owner'), form(), opts(), NOW);
    expect(ok).toMatchObject({ ok: true, replaces: null });
    expect(ok.ok && ok.statement).toContain('user:owner');
    expect(ok.ok && ok.statement_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(previewCharter(viewer('carol'), form(), opts(), NOW)).toMatchObject({
      ok: false,
      status: 403,
      error: 'owner_required',
    });
    expect(previewCharter(viewer('nobody'), form(), opts(), NOW)).toMatchObject({
      ok: false,
      status: 403,
      error: 'member_required',
    });
    expect(previewCharter(viewer('owner', ['other-co']), form(), opts(), NOW)).toMatchObject({
      ok: false,
      status: 403,
      error: 'tenant_out_of_scope',
    });
    expect(previewCharter(viewer('owner'), form({ per_action: 1.5 }), opts(), NOW)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it('accept binds the statement the human saw: a different digest is a 409 and writes nothing', () => {
    const shown = previewCharter(viewer('owner'), form(), opts(), NOW);
    if (!shown.ok) throw new Error('preview failed');
    const wrong = previewCharter(viewer('owner'), form({ per_action: 1 }), opts(), NOW);
    if (!wrong.ok) throw new Error('preview failed');
    expect(
      acceptCharterForViewer(viewer('owner'), form(), wrong.statement_sha256, opts(), NOW)
    ).toMatchObject({ ok: false, status: 409, error: 'statement_changed' });
    expect(acceptCharterForViewer(viewer('owner'), form(), 'nothex', opts(), NOW)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(readCharterOverview(viewer('owner'), null, opts(), NOW).tenants[0].charter).toBeNull();
    const done = acceptCharterForViewer(
      viewer('owner'),
      form(),
      shown.statement_sha256,
      opts(),
      NOW
    );
    expect(done).toMatchObject({
      ok: true,
      charter_id: expect.stringMatching(/^chr-acme-20261001-/),
    });
  });

  it('non-owners cannot accept even with a valid digest', () => {
    const shown = previewCharter(viewer('owner'), form({ per_action: 5 }), opts(), NOW);
    if (!shown.ok) throw new Error('x');
    expect(
      acceptCharterForViewer(
        viewer('carol'),
        form({ per_action: 5 }),
        shown.statement_sha256,
        opts(),
        NOW
      )
    ).toMatchObject({ ok: false, status: 403, error: 'owner_required' });
  });

  it('overview: who can create, who can stop; the active charter is shown with limits', () => {
    const asOwner = readCharterOverview(viewer('owner'), null, opts(), NOW);
    expect(asOwner.member).toEqual({ id: 'user:owner', display_name: 'Owner' });
    expect(asOwner.tenants[0]).toMatchObject({
      tenant_slug: 'acme',
      role: 'owner',
      can_create: true,
      can_stop: true,
    });
    expect(asOwner.tenants[0].charter?.money.per_action).toBe(100_000);
    const asDeputy = readCharterOverview(viewer('carol'), null, opts(), NOW).tenants[0];
    expect(asDeputy).toMatchObject({ role: 'approver', can_create: false, can_stop: true });
    const asOther = readCharterOverview(viewer('mallory'), null, opts(), NOW).tenants[0];
    expect(asOther).toMatchObject({ can_create: false, can_stop: false });
  });

  it('amending replaces the charter (preview reports which one)', () => {
    const f = form({ per_action: 60_000 });
    const shown = previewCharter(viewer('owner'), f, opts(), NOW);
    if (!shown.ok) throw new Error('x');
    expect(shown.replaces).toMatch(/^chr-acme-/);
    const done = acceptCharterForViewer(viewer('owner'), f, shown.statement_sha256, opts(), NOW);
    expect(done.ok).toBe(true);
    expect(
      readCharterOverview(viewer('owner'), null, opts(), NOW).tenants[0].charter?.money.per_action
    ).toBe(60_000);
  });

  it('stop / resume / retire: accountable human or deputy only', () => {
    expect(actOnCharter(viewer('mallory'), 'acme', 'stop', opts(), NOW)).toMatchObject({
      ok: false,
      status: 403,
      error: 'not_responsible',
    });
    expect(actOnCharter(viewer('owner', ['other-co']), 'acme', 'stop', opts(), NOW)).toMatchObject({
      ok: false,
      error: 'tenant_out_of_scope',
    });
    expect(actOnCharter(viewer('owner'), 'acme', 'stop', opts(), NOW)).toMatchObject({ ok: true });
    expect(
      readCharterOverview(viewer('owner'), null, opts(), NOW).tenants[0].charter?.report
        .tripwires_standing
    ).toEqual(['manual-stop']);
    expect(actOnCharter(viewer('carol'), 'acme', 'clear', opts(), NOW)).toMatchObject({ ok: true });
    expect(
      readCharterOverview(viewer('owner'), null, opts(), NOW).tenants[0].charter?.report
        .tripwires_standing
    ).toEqual([]);
    expect(actOnCharter(viewer('owner'), 'acme', 'retire', opts(), NOW)).toMatchObject({
      ok: true,
    });
    expect(readCharterOverview(viewer('owner'), null, opts(), NOW).tenants[0].charter).toBeNull();
    expect(actOnCharter(viewer('owner'), 'acme', 'stop', opts(), NOW)).toMatchObject({
      ok: false,
      status: 404,
      error: 'no_active_charter',
    });
  });
  describe('approver proposals', () => {
    const v = (id: string) => viewer(id, ['other-co']);
    const f = (over: Record<string, unknown> = {}) => form({ tenant_slug: 'other-co', ...over });

    it('only an approver can propose; the owner and others are refused', () => {
      expect(proposeCharter(v('carol'), f(), 'n', opts(), NOW)).toMatchObject({ ok: true });
      expect(proposeCharter(v('owner'), f(), '', opts(), NOW)).toMatchObject({
        ok: false,
        status: 403,
        error: 'approver_required',
      });
      expect(proposeCharter(v('nobody'), f(), '', opts(), NOW)).toMatchObject({
        ok: false,
        error: 'member_required',
      });
      expect(proposeCharter(viewer('carol', ['acme']), f(), '', opts(), NOW)).toMatchObject({
        ok: false,
        error: 'tenant_out_of_scope',
      });
      expect(proposeCharter(v('carol'), f({ per_action: -1 }), '', opts(), NOW)).toMatchObject({
        ok: false,
        status: 400,
      });
    });

    it('the draft is shown to owner and approvers with no authority, and accepting clears it', () => {
      proposeCharter(v('carol'), f({ per_action: 7 }), 'please', opts(), NOW);
      const owner = readCharterOverview(v('owner'), null, opts(), NOW).tenants[0];
      expect(owner.draft).toMatchObject({ proposed_by: 'user:carol', note: 'please' });
      expect(owner.can_propose).toBe(false);
      const approver = readCharterOverview(v('carol'), null, opts(), NOW).tenants[0];
      expect(approver).toMatchObject({ can_create: false, can_propose: true });
      expect(approver.charter).toBeNull();
      // The draft alone activates nothing.
      const shown = previewCharter(v('owner'), f({ per_action: 7 }), opts(), NOW);
      if (!shown.ok) throw new Error('x');
      expect(
        acceptCharterForViewer(
          v('owner'),
          f({ per_action: 7 }),
          shown.statement_sha256,
          opts(),
          NOW
        )
      ).toMatchObject({ ok: true });
      expect(readCharterOverview(v('owner'), null, opts(), NOW).tenants[0].draft).toBeNull();
    });

    it('only the owner can dismiss', () => {
      proposeCharter(v('carol'), f(), '', opts(), NOW);
      expect(dismissCharterProposal(v('carol'), 'other-co', opts(), NOW)).toMatchObject({
        ok: false,
        error: 'owner_required',
      });
      expect(dismissCharterProposal(v('owner'), 'other-co', opts(), NOW)).toEqual({
        ok: true,
        dismissed: true,
      });
    });
  });
  describe('signing a pending draft as proposed (agent drafts, personal scope)', () => {
    const OWNER = { id: 'user:owner', display_name: 'Owner' };
    const pushGrant = {
      operation_id: 'vcs:push',
      repository: 'https://github.com/famaoai-creator/kyberion',
      branch_pattern: 'claude/*',
    };
    const agentDraft = (over: Record<string, unknown> = {}) =>
      submitCharterProposal(
        {
          form: {
            scope_kind: 'person',
            tenant_slug: '',
            per_action: 0,
            per_day: 0,
            per_month: 0,
            max_loss_per_incident: 0,
            expires_in_days: 30,
            external_operations: [pushGrant],
            ...over,
          },
          proposedBy: 'claude-code',
          proposedByName: 'claude-code',
          proposedByKind: 'agent',
          note: 'push to claude/* without asking each time',
          now: NOW,
        },
        opts()
      );

    it('the personal scope needs the installation owner from the gate', () => {
      agentDraft();
      expect(
        previewPendingProposal(viewer('owner'), PERSONAL_CHARTER_KEY, null, opts(), NOW)
      ).toMatchObject({
        ok: false,
        error: 'installation_owner_required',
      });
      expect(
        acceptPendingProposal(
          viewer('owner'),
          PERSONAL_CHARTER_KEY,
          'a'.repeat(64),
          undefined,
          opts(),
          NOW
        )
      ).toMatchObject({ ok: false, error: 'installation_owner_required' });
      expect(dismissPersonalProposal(null, opts(), NOW)).toMatchObject({ ok: false });
      expect(actOnPersonalCharter(undefined, 'stop', opts(), NOW)).toMatchObject({ ok: false });
    });

    it('signs exactly what was proposed, keeping fields the form cannot edit', () => {
      agentDraft();
      const entry = readPersonalCharterEntry(OWNER, opts(), NOW);
      expect(entry).toMatchObject({
        tenant_slug: 'personal',
        can_create: false,
        can_sign_draft: true,
      });
      expect(entry.draft).toMatchObject({ proposed_by_kind: 'agent' });
      const shown = previewPendingProposal(
        viewer('owner'),
        PERSONAL_CHARTER_KEY,
        OWNER,
        opts(),
        NOW
      );
      if (!shown.ok) throw new Error(shown.error);
      expect(shown.statement).toContain('vcs:push');
      expect(shown.statement).toContain('claude/*');
      // A digest that does not match what was shown is refused and writes nothing.
      expect(
        acceptPendingProposal(
          viewer('owner'),
          PERSONAL_CHARTER_KEY,
          'b'.repeat(64),
          OWNER,
          opts(),
          NOW
        )
      ).toMatchObject({ ok: false, error: 'statement_changed' });
      expect(findActiveCharter({ kind: 'person' }, NOW, opts())).toBeNull();
      const signed = acceptPendingProposal(
        viewer('owner'),
        PERSONAL_CHARTER_KEY,
        shown.statement_sha256,
        OWNER,
        opts(),
        NOW
      );
      expect(signed).toMatchObject({ ok: true });
      const charter = findActiveCharter({ kind: 'person' }, NOW, opts());
      expect(charter?.accountable.actor).toBe('user:owner');
      expect(charter?.envelope.external_operations).toEqual([pushGrant]);
      expect(readPersonalCharterEntry(OWNER, opts(), NOW)).toMatchObject({
        draft: null,
        can_stop: true,
      });
      expect(actOnPersonalCharter(OWNER, 'retire', opts(), NOW)).toMatchObject({ ok: true });
    });

    it('a tenant draft is signed as proposed by its owner only', () => {
      proposeCharter(viewer('carol', ['acme']), form({ per_action: 9 }), 'x', opts(), NOW);
      expect(previewPendingProposal(viewer('carol'), 'acme', null, opts(), NOW)).toMatchObject({
        ok: false,
        error: 'owner_required',
      });
      const shown = previewPendingProposal(viewer('owner'), 'acme', null, opts(), NOW);
      if (!shown.ok) throw new Error(shown.error);
      const accepted = acceptPendingProposal(
        viewer('owner'),
        'acme',
        shown.statement_sha256,
        null,
        opts(),
        NOW
      );
      expect(accepted.ok ? 'ok' : accepted.error).toBe('ok');
      expect(previewPendingProposal(viewer('owner'), 'acme', null, opts(), NOW)).toMatchObject({
        ok: false,
        error: 'no_pending_draft',
      });
    });

    it('a draft edited in the store after it was shown is neither offered nor accepted', () => {
      proposeCharter(viewer('carol', ['acme']), form({ per_action: 9 }), 'x', opts(), NOW);
      const shown = previewPendingProposal(viewer('owner'), 'acme', null, opts(), NOW);
      if (!shown.ok) throw new Error(shown.error);
      const pendingFile = path.join(
        root,
        'knowledge',
        'confidential',
        'acme',
        'charter-proposals',
        'pending.json'
      );
      const raw = JSON.parse(String(safeReadFile(pendingFile, { encoding: 'utf8' })));
      raw.form.per_action = 90_000;
      safeWriteFile(pendingFile, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8' });
      const before = findActiveCharter({ kind: 'organization', tenant_slug: 'acme' }, NOW, opts());
      const accepted = acceptPendingProposal(
        viewer('owner'),
        'acme',
        shown.statement_sha256,
        null,
        opts(),
        NOW
      );
      expect(accepted).toMatchObject({ ok: false, status: 409 });
      expect(accepted.ok ? '' : accepted.error).toMatch(/^\[CHARTER_PROPOSAL_TAMPERED\]/);
      expect(previewPendingProposal(viewer('owner'), 'acme', null, opts(), NOW)).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(
        findActiveCharter({ kind: 'organization', tenant_slug: 'acme' }, NOW, opts())?.charter_id
      ).toBe(before?.charter_id);
      const listed = readCharterOverview(viewer('owner'), null, opts(), NOW);
      const acme = listed.tenants.find((entry) => entry.tenant_slug === 'acme');
      expect(acme?.draft).toBeNull();
      expect(acme?.draft_issue).toMatch(/^\[CHARTER_PROPOSAL_TAMPERED\].*pending_digest_mismatch/);
      expect(dismissCharterProposal(viewer('owner'), 'acme', opts(), NOW)).toMatchObject({
        ok: true,
        dismissed: true,
      });
      expect(
        readCharterOverview(viewer('owner'), null, opts(), NOW).tenants.find(
          (entry) => entry.tenant_slug === 'acme'
        )
      ).toMatchObject({ draft: null, draft_issue: null });
    });
  });
  describe('one signature also activates the provisioned personal identity', () => {
    const OWNER = { id: 'user:owner', display_name: 'Owner' };
    const draft = () =>
      submitCharterProposal(
        {
          form: {
            scope_kind: 'person',
            tenant_slug: '',
            per_action: 0,
            per_day: 0,
            per_month: 0,
            max_loss_per_incident: 0,
            expires_in_days: 30,
          },
          proposedBy: 'claude-code',
          proposedByName: 'claude-code',
          proposedByKind: 'agent',
          now: NOW,
        },
        opts()
      );
    beforeEach(() => {
      activation.pending = { agentId: 'nhi:person:owner:agent-1' };
      activation.activated = [];
    });

    it('names the identity in the signed text and activates it only after acceptance', () => {
      const head = findActiveCharter({ kind: 'person' }, NOW, opts());
      if (head) actOnPersonalCharter(OWNER, 'retire', opts(), NOW);
      draft();
      const shown = previewPendingProposal(
        viewer('owner'),
        PERSONAL_CHARTER_KEY,
        OWNER,
        opts(),
        NOW
      );
      if (!shown.ok) throw new Error(shown.error);
      expect(shown.statement).toContain(
        'activates the execution identity nhi:person:owner:agent-1'
      );
      expect(activation.activated).toEqual([]);
      const signed = acceptPendingProposal(
        viewer('owner'),
        PERSONAL_CHARTER_KEY,
        shown.statement_sha256,
        OWNER,
        opts(),
        NOW
      );
      expect(signed).toMatchObject({ ok: true, activated_agent: 'nhi:person:owner:agent-1' });
      expect(activation.activated).toEqual(['nhi:person:owner:agent-1']);
      actOnPersonalCharter(OWNER, 'retire', opts(), NOW);
    });

    it('refuses when the identity changed between preview and acceptance', () => {
      draft();
      const shown = previewPendingProposal(
        viewer('owner'),
        PERSONAL_CHARTER_KEY,
        OWNER,
        opts(),
        NOW
      );
      if (!shown.ok) throw new Error(shown.error);
      activation.pending = { agentId: 'nhi:person:owner:agent-2' };
      expect(
        acceptPendingProposal(
          viewer('owner'),
          PERSONAL_CHARTER_KEY,
          shown.statement_sha256,
          OWNER,
          opts(),
          NOW
        )
      ).toMatchObject({ ok: false, error: 'statement_changed' });
      expect(activation.activated).toEqual([]);
    });
  });
});
