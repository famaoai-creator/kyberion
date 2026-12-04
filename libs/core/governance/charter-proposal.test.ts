import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as pathResolver from '../path-resolver.js';
import { readTextFile } from '../foundation/text.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import { auditChain } from './audit-chain.js';
import { GENESIS_HASH, computeLedgerEntryHash } from './chain-integrity.js';
import {
  CHARTER_PROPOSAL_AUDIT_ACTION,
  charterProposalDigest,
  clearCharterProposal,
  readPendingProposal,
  readPendingProposalForAcceptance,
  submitCharterProposal,
  verifyCharterProposalStore,
} from './charter-proposal.js';

const form = {
  tenant_slug: 'acme',
  per_action: 1000,
  per_day: 5000,
  per_month: 20000,
  max_loss_per_incident: 1000,
  expires_in_days: 30,
};

describe('charter proposals', () => {
  let rootDir = '';
  let savedPersona: string | undefined;
  let savedRole: string | undefined;
  beforeAll(() => {
    rootDir = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `charter-proposal-${randomUUID()}`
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
    if (rootDir) safeRmSync(rootDir, { recursive: true, force: true });
  });

  it('stores a validated draft and replaces it with a newer one', () => {
    const first = submitCharterProposal(
      { form, proposedBy: 'user:ap', proposedByName: 'Ap', note: ' hi ' },
      { rootDir }
    );
    expect(first.ok).toBe(true);
    const second = submitCharterProposal(
      { form: { ...form, per_day: 6000 }, proposedBy: 'user:ap', proposedByName: 'Ap' },
      { rootDir }
    );
    expect(second.ok).toBe(true);
    const pending = readPendingProposal('acme', { rootDir });
    expect(pending?.form.per_day).toBe(6000);
    expect(pending?.note).toBe('');
  });

  it('rejects an invalid form and never writes', () => {
    const bad = submitCharterProposal(
      {
        form: { ...form, tenant_slug: 'bad-one', per_action: 99999 },
        proposedBy: 'user:ap',
        proposedByName: 'Ap',
      },
      { rootDir }
    );
    expect(bad.ok).toBe(false);
    expect(readPendingProposal('bad-one', { rootDir })).toBeNull();
  });

  it('clears on dismiss/accept and reports whether one existed', () => {
    submitCharterProposal(
      { form: { ...form, tenant_slug: 'clear-me' }, proposedBy: 'user:ap', proposedByName: 'Ap' },
      { rootDir }
    );
    expect(clearCharterProposal('clear-me', 'dismissed', 'user:ow', { rootDir })).toBe(true);
    expect(clearCharterProposal('clear-me', 'dismissed', 'user:ow', { rootDir })).toBe(false);
    expect(readPendingProposal('clear-me', { rootDir })).toBeNull();
  });
  it('stores an agent draft for the personal scope in the personal tier', () => {
    const result = submitCharterProposal(
      {
        form: { ...form, scope_kind: 'person', tenant_slug: '' },
        proposedBy: 'claude-code',
        proposedByName: 'claude-code',
        proposedByKind: 'agent',
        note: 'Needs no money; only to stop asking for reversible repo work',
      },
      { rootDir }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal).toMatchObject({ tenant_slug: '', proposed_by_kind: 'agent' });
    expect(readPendingProposal('', { rootDir })?.proposed_by).toBe('claude-code');
    expect(readPendingProposal('acme', { rootDir })?.proposed_by).not.toBe('claude-code');
    expect(clearCharterProposal('', 'dismissed', 'user:owner', { rootDir })).toBe(true);
    expect(readPendingProposal('', { rootDir })).toBeNull();
  });

  describe('tamper evidence', () => {
    const storeDir = (tenant: string) =>
      path.join(rootDir, 'knowledge', 'confidential', tenant, 'charter-proposals');
    const pendingPath = (tenant: string) => path.join(storeDir(tenant), 'pending.json');
    const ledgerPath = (tenant: string) => path.join(storeDir(tenant), 'proposals.ledger.jsonl');
    const write = (file: string, content: string) => {
      safeMkdir(path.dirname(file), { recursive: true });
      safeWriteFile(file, content, { encoding: 'utf8' });
    };
    const lines = (tenant: string) =>
      readTextFile(ledgerPath(tenant))
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const writeLines = (tenant: string, entries: Record<string, unknown>[]) =>
      write(ledgerPath(tenant), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const submit = (tenant: string, over: Record<string, unknown> = {}) => {
      const result = submitCharterProposal(
        {
          form: { ...form, tenant_slug: tenant, ...over },
          proposedBy: 'agent',
          proposedByName: 'a',
        },
        { rootDir }
      );
      expect(result.ok).toBe(true);
    };
    const lockId = (tenant: string) =>
      `charter-proposal:${path.relative(pathResolver.rootDir(), storeDir(tenant)).split(path.sep).join('/')}`;
    /** Whether another holder could take the store lock right now (zero wait). */
    const lockIsFree = (tenant: string) => {
      try {
        return withLockSync(lockId(tenant), () => true, 0);
      } catch (error) {
        if (String(error).includes('LOCK_TIMEOUT')) return false;
        throw error;
      }
    };
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const kinds = (tenant: string) =>
      verifyCharterProposalStore(tenant, { rootDir }).issues.map((issue) => issue.kind);
    const expectRefused = (
      tenant: string,
      kind: string,
      code: 'TAMPERED' | 'UNVERIFIABLE' = 'TAMPERED'
    ) => {
      expect(kinds(tenant)).toContain(kind);
      expect(readPendingProposal(tenant, { rootDir })).toBeNull();
      const forAcceptance = readPendingProposalForAcceptance(tenant, { rootDir });
      expect(forAcceptance.ok).toBe(false);
      if (forAcceptance.ok !== false) return;
      expect(forAcceptance.error.startsWith(`[CHARTER_PROPOSAL_${code}]`)).toBe(true);
      expect(forAcceptance.error).toContain('next: re-draft with pnpm kyberion charter propose');
    };

    it('chains every event, binds the draft digest and records each on the audit chain', () => {
      submit('chain-ok');
      submit('chain-ok', { per_day: 6000 });
      const ledger = lines('chain-ok');
      expect(ledger).toHaveLength(2);
      expect(ledger[0].parent_hash).toBe(GENESIS_HASH);
      expect(ledger[1].parent_hash).toBe(ledger[0].hash);
      expect(ledger[1].proposal_digest).toBe(
        charterProposalDigest(JSON.parse(readTextFile(pendingPath('chain-ok'))))
      );
      expect(verifyCharterProposalStore('chain-ok', { rootDir })).toEqual({
        ok: true,
        issues: [],
        legacy: false,
      });
      expect(readPendingProposalForAcceptance('chain-ok', { rootDir })).toMatchObject({
        ok: true,
        proposal: { form: { per_day: 6000 } },
      });
      expect(clearCharterProposal('chain-ok', 'accepted', 'user:ow', { rootDir })).toBe(true);
      const audited = auditChain
        .loadAll()
        .filter(
          (entry) =>
            entry.action === CHARTER_PROPOSAL_AUDIT_ACTION &&
            lines('chain-ok').some((line) => line.hash === entry.metadata?.ledger_hash)
        );
      expect(audited.map((entry) => entry.operation)).toEqual([
        'submitted',
        'submitted',
        'accepted',
      ]);
      expect(audited[1].metadata?.proposal_digest).toBe(ledger[1].proposal_digest);
      expect(verifyCharterProposalStore('chain-ok', { rootDir }).ok).toBe(true);
    });

    it('refuses a pending draft edited after it was submitted', () => {
      submit('edit-pending');
      const raw = JSON.parse(readTextFile(pendingPath('edit-pending')));
      raw.form.per_action = 9000;
      write(pendingPath('edit-pending'), JSON.stringify(raw, null, 2) + '\n');
      expectRefused('edit-pending', 'pending_digest_mismatch');
    });

    it('refuses a pending draft put back after a dismissal', () => {
      submit('after-clear');
      const kept = readTextFile(pendingPath('after-clear'));
      clearCharterProposal('after-clear', 'dismissed', 'user:ow', { rootDir });
      write(pendingPath('after-clear'), kept);
      expectRefused('after-clear', 'pending_after_clear');
    });

    it('detects an edited ledger line as a chain break', () => {
      submit('broken');
      submit('broken', { per_day: 6000 });
      const ledger = lines('broken');
      ledger[0].by = 'user:someone-else';
      writeLines('broken', ledger);
      expectRefused('broken', 'chain_broken');
    });

    it('detects a recomputed chain against the audit chain', () => {
      submit('rechained');
      const raw = JSON.parse(readTextFile(pendingPath('rechained')));
      raw.form.per_action = 9000;
      write(pendingPath('rechained'), JSON.stringify(raw, null, 2) + '\n');
      const [line] = lines('rechained');
      const { hash: _hash, ...rest } = line;
      const forged = { ...rest, proposal_digest: charterProposalDigest(raw) };
      writeLines('rechained', [{ ...forged, hash: computeLedgerEntryHash(forged) }]);
      expect(kinds('rechained')).toEqual(['audit_mismatch']);
      expectRefused('rechained', 'audit_mismatch');
    });

    it('detects a truncated ledger that restores an older draft', () => {
      submit('truncated');
      const first = readTextFile(pendingPath('truncated'));
      submit('truncated', { per_day: 6000 });
      writeLines('truncated', lines('truncated').slice(0, 1));
      write(pendingPath('truncated'), first);
      expect(kinds('truncated')).toEqual(['audit_mismatch']);
      expectRefused('truncated', 'audit_mismatch');
    });

    it('detects an unchained line after the chain started and a malformed line', () => {
      submit('unchained');
      const ledger = lines('unchained');
      writeLines('unchained', [...ledger, { ts: 'x', event: 'submitted', by: 'agent' }]);
      expectRefused('unchained', 'unchained_after_chain');
      write(ledgerPath('unchained'), readTextFile(ledgerPath('unchained')) + 'not json\n');
      expect(kinds('unchained')).toContain('ledger_malformed');
    });

    it('refuses a draft whose chained ledger was removed', () => {
      submit('wiped');
      writeLines('wiped', []);
      expectRefused('wiped', 'pending_unanchored', 'UNVERIFIABLE');
    });

    it('refuses a legacy or hand-written draft with no ledger proof, and a re-draft anchors it', () => {
      const legacy = {
        tenant_slug: 'legacy-co',
        form: { ...form, tenant_slug: 'legacy-co' },
        proposed_by: 'user:ap',
        proposed_by_name: 'Ap',
        proposed_at: '2026-01-01T00:00:00.000Z',
        note: '',
      };
      write(pendingPath('legacy-co'), JSON.stringify(legacy, null, 2) + '\n');
      writeLines('legacy-co', [
        { ts: '2026-01-01T00:00:00.000Z', event: 'submitted', by: 'user:ap' },
      ]);
      expect(verifyCharterProposalStore('legacy-co', { rootDir })).toMatchObject({
        ok: false,
        legacy: true,
      });
      expectRefused('legacy-co', 'pending_unanchored', 'UNVERIFIABLE');
      submit('legacy-co', { per_day: 6000 });
      const ledger = lines('legacy-co');
      expect(ledger[0].hash).toBeUndefined();
      expect(ledger[1]).toMatchObject({ reseal: true, parent_hash: GENESIS_HASH });
      expect(verifyCharterProposalStore('legacy-co', { rootDir })).toMatchObject({
        ok: true,
        legacy: false,
      });
      expect(readPendingProposal('legacy-co', { rootDir })?.form.per_day).toBe(6000);
    });

    it('keeps legacy ledger lines without a pending draft valid and chains from the next event', () => {
      writeLines('legacy-lines', [
        { ts: '2026-01-01T00:00:00.000Z', event: 'submitted', by: 'user:ap' },
        { ts: '2026-01-02T00:00:00.000Z', event: 'dismissed', by: 'user:ow' },
      ]);
      expect(verifyCharterProposalStore('legacy-lines', { rootDir })).toEqual({
        ok: true,
        issues: [],
        legacy: true,
      });
      submit('legacy-lines');
      const ledger = lines('legacy-lines');
      expect(ledger[2].parent_hash).toBe(GENESIS_HASH);
      expect(ledger[2].reseal).toBeUndefined();
      expect(verifyCharterProposalStore('legacy-lines', { rootDir }).ok).toBe(true);
    });

    it('makes no store change when the audit chain does not take the record', () => {
      const durable = vi.spyOn(auditChain, 'recordDurable').mockImplementation(() => {
        throw new Error('[AUDIT_CHAIN_PERSIST_FAILED] disk full');
      });
      const record = vi.spyOn(auditChain, 'record');
      expect(() =>
        submitCharterProposal(
          { form: { ...form, tenant_slug: 'no-audit' }, proposedBy: 'agent', proposedByName: 'a' },
          { rootDir }
        )
      ).toThrow(/AUDIT_CHAIN_PERSIST_FAILED/);
      expect(durable).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(readPendingProposalForAcceptance('no-audit', { rootDir })).toEqual({
        ok: true,
        proposal: null,
      });
      expect(verifyCharterProposalStore('no-audit', { rootDir })).toEqual({
        ok: true,
        issues: [],
        legacy: true,
      });
      vi.restoreAllMocks();
      submit('no-audit');
      vi.spyOn(auditChain, 'recordDurable').mockImplementation(() => {
        throw new Error('[AUDIT_CHAIN_PERSIST_FAILED] disk full');
      });
      expect(() => clearCharterProposal('no-audit', 'dismissed', 'user:ow', { rootDir })).toThrow(
        /AUDIT_CHAIN_PERSIST_FAILED/
      );
      vi.restoreAllMocks();
      expect(lines('no-audit')).toHaveLength(1);
      expect(readPendingProposal('no-audit', { rootDir })).not.toBeNull();
    });

    it('writes and reads under one store lock', () => {
      submit('locked');
      const original = auditChain.recordDurable.bind(auditChain);
      const heldDuringWrite: boolean[] = [];
      vi.spyOn(auditChain, 'recordDurable').mockImplementation((entry, persistence) => {
        heldDuringWrite.push(!lockIsFree('locked'));
        return original(entry, persistence);
      });
      const originalLoad = auditChain.loadSince.bind(auditChain);
      const heldDuringRead: boolean[] = [];
      vi.spyOn(auditChain, 'loadSince').mockImplementation((since) => {
        heldDuringRead.push(!lockIsFree('locked'));
        return originalLoad(since);
      });
      submit('locked', { per_day: 6000 });
      expect(readPendingProposalForAcceptance('locked', { rootDir }).ok).toBe(true);
      clearCharterProposal('locked', 'dismissed', 'user:ow', { rootDir });
      expect(heldDuringWrite).toEqual([true, true]);
      expect(heldDuringRead.length).toBeGreaterThan(0);
      expect(heldDuringRead.every(Boolean)).toBe(true);
      expect(lockIsFree('locked')).toBe(true);
    });

    it('fails closed with its own reason when the audit anchor is past retention', () => {
      submit('archived');
      const [line] = lines('archived');
      const { hash: _hash, ...rest } = line;
      const old = { ...rest, ts: '2001-01-01T00:00:00.000Z' };
      writeLines('archived', [{ ...old, hash: computeLedgerEntryHash(old) }]);
      expect(kinds('archived')).toEqual(['audit_anchor_archived']);
      expectRefused('archived', 'audit_anchor_archived', 'UNVERIFIABLE');
    });

    it('a fresh draft reseals a tampered store', () => {
      submit('reseal');
      const ledger = lines('reseal');
      ledger[0].by = 'user:forged';
      writeLines('reseal', ledger);
      expect(kinds('reseal')).toContain('chain_broken');
      submit('reseal', { per_day: 6000 });
      expect(lines('reseal')[1]).toMatchObject({ reseal: true, parent_hash: GENESIS_HASH });
      expect(verifyCharterProposalStore('reseal', { rootDir }).ok).toBe(true);
      expect(readPendingProposal('reseal', { rootDir })?.form.per_day).toBe(6000);
    });
  });
});
