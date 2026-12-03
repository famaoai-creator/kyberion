import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';

// The approval store is the source of truth for "did the human say yes" — mock it
// at the boundary so the tests flip approval state without a real approval queue.
const approvals = vi.hoisted(() => ({
  records: new Map<string, { id: string; status: string }>(),
  created: [] as Array<Record<string, unknown>>,
}));
vi.mock('@agent/core/governance/approval-store', () => ({
  createApprovalRequest: vi.fn((_role: string, input: Record<string, unknown>) => {
    const id = `APR-${approvals.records.size + 1}`;
    approvals.records.set(id, { id, status: 'pending' });
    approvals.created.push(input);
    return { id };
  }),
}));
vi.mock('@agent/core/governance/approval-store-reader', () => ({
  loadApprovalRequest: vi.fn((_channel: string, id: string) => approvals.records.get(id) ?? null),
}));
vi.mock('@agent/core/governance/cli-operator-principal', () => ({
  resolveCliApprovalRequester: vi.fn(({ legacy }: { legacy: string }) => ({
    requestedBy: legacy,
    actorId: legacy,
    source: 'legacy',
  })),
}));

import {
  BROWSER_TASK_MANDATE_ROOT,
  browserMandateMaxTtlMinutes,
  getBrowserTaskMandate,
  listActiveBrowserTaskMandates,
  mandateAllowsOrigin,
  mintSessionForMandate,
  requestBrowserTaskMandate,
  revokeBrowserTaskMandate,
} from './browser-task-mandate.js';
import {
  BROWSER_CONTROL_SESSION_ROOT,
  listBrowserControlSessions,
} from './browser-control-sessions.js';

const MANDATE_ROOT = pathResolver.rootResolve(BROWSER_TASK_MANDATE_ROOT);
const SESSION_ROOT = pathResolver.rootResolve(BROWSER_CONTROL_SESSION_ROOT);
const T0 = new Date('2026-12-03T00:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const actor = { actor_id: 'agent:test', mission_id: 'MSN-TEST-1' };
const PORTAL = 'https://portal.example.com';
const WWW = 'https://www.example.com';

function request(overrides: Partial<Parameters<typeof requestBrowserTaskMandate>[0]> = {}) {
  return requestBrowserTaskMandate({ origins: [PORTAL, WWW], actor, now: T0, ...overrides });
}
function approve(approvalId: string) {
  approvals.records.set(approvalId, { id: approvalId, status: 'approved' });
}

beforeEach(() => {
  approvals.records.clear();
  approvals.created.length = 0;
});
afterEach(() => {
  safeRmSync(MANDATE_ROOT, { recursive: true, force: true });
  safeRmSync(SESSION_ROOT, { recursive: true, force: true });
});

describe('requestBrowserTaskMandate', () => {
  it('creates ONE approval covering every origin and stores a pending mandate', () => {
    const out = request({ payees: ['Acme'], max_amount_jpy: 5000, label: 'invoice run' });
    expect(approvals.created).toHaveLength(1);
    const created = approvals.created[0] as {
      channel: string;
      correlationId: string;
      draft: { severity: string; details: string };
      justification: { requestedEffects: string[] };
    };
    expect(created.channel).toBe('browser-mandate');
    expect(created.correlationId).toBe(`browser-mandate:${out.mandate_id}`);
    expect(created.draft.severity).toBe('high');
    expect(created.draft.details).toContain(PORTAL);
    expect(created.draft.details).toContain(WWW);
    expect(created.justification.requestedEffects).toEqual([
      `browser-mandate-origin:${PORTAL}`,
      `browser-mandate-origin:${WWW}`,
    ]);
    const stored = getBrowserTaskMandate(out.mandate_id, at(1));
    expect(stored?.status).toBe('pending');
    expect(stored?.payees).toEqual(['Acme']);
    expect(stored?.max_amount_jpy).toBe(5000);
    expect(out.expires_at).toBe(at(60 * 60_000).toISOString());
  });

  it('uses medium severity for a convenience mandate without an amount', () => {
    request();
    expect((approvals.created[0] as { draft: { severity: string } }).draft.severity).toBe('medium');
  });

  it('canonicalizes and deduplicates origins; rejects bad or too many', () => {
    const out = request({ origins: [`${PORTAL}/path?x=1`, PORTAL, WWW] });
    expect(out.origins).toEqual([PORTAL, WWW]);
    expect(() => request({ origins: ['ftp://x.example.com'] })).toThrow(/BROWSER_MANDATE_INVALID/);
    expect(() => request({ origins: [] })).toThrow(/BROWSER_MANDATE_INVALID/);
    const many = Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`);
    expect(() => request({ origins: many })).toThrow(/1\.\.10 origins/);
  });

  it('applies profile TTL defaults/maxima and validates amounts and payees', () => {
    expect(browserMandateMaxTtlMinutes('convenience')).toBe(60);
    expect(browserMandateMaxTtlMinutes('financial_strict')).toBe(30);
    const strict = request({ risk_profile: 'financial_strict' });
    expect(strict.expires_at).toBe(at(30 * 60_000).toISOString());
    expect(() => request({ risk_profile: 'financial_strict', ttl_min: 31 })).toThrow(/maximum/);
    expect(() => request({ ttl_min: 121 })).toThrow(/maximum/);
    expect(() => request({ max_amount_jpy: 0 })).toThrow(/positive integer/);
    expect(() => request({ max_amount_jpy: 1.5 })).toThrow(/positive integer/);
    expect(() => request({ payees: ['x'.repeat(121)] })).toThrow(/120/);
    expect(() => request({ payees: Array.from({ length: 21 }, (_, i) => `p${i}`) })).toThrow(/20/);
  });

  it('rejects a malformed mandate id on every path', () => {
    expect(() => getBrowserTaskMandate('../../etc/passwd')).toThrow(/BROWSER_MANDATE_INVALID/);
    expect(() => revokeBrowserTaskMandate('MND-../x')).toThrow(/BROWSER_MANDATE_INVALID/);
  });
});

describe('effective status', () => {
  it('follows the approval store without writing to it', () => {
    const out = request();
    expect(getBrowserTaskMandate(out.mandate_id, at(1))?.status).toBe('pending');
    approvals.records.set(out.approval_request_id, {
      id: out.approval_request_id,
      status: 'rejected',
    });
    expect(getBrowserTaskMandate(out.mandate_id, at(1))?.status).toBe('pending');
    approve(out.approval_request_id);
    expect(getBrowserTaskMandate(out.mandate_id, at(1))?.status).toBe('active');
    expect(getBrowserTaskMandate(out.mandate_id, at(60 * 60_000))?.status).toBe('expired');
  });

  it('lists only active mandates and skips corrupt files', () => {
    const a = request();
    request({ origins: ['https://other.example.com'] });
    approve(a.approval_request_id);
    safeMkdir(MANDATE_ROOT, { recursive: true });
    safeWriteFile(`${MANDATE_ROOT}/MND-11111111-2222-3333-4444-555555555555.json`, '{not json');
    safeWriteFile(`${MANDATE_ROOT}/garbage.json`, '{}');
    expect(listActiveBrowserTaskMandates(at(1)).map((m) => m.mandate_id)).toEqual([a.mandate_id]);
    expect(listActiveBrowserTaskMandates(at(60 * 60_000))).toEqual([]);
  });
});

describe('mintSessionForMandate', () => {
  it('denies a pending (unapproved) mandate', () => {
    const out = request();
    expect(() =>
      mintSessionForMandate({ mandate_id: out.mandate_id, origin: PORTAL, actor, now: at(1) })
    ).toThrow(/\[BROWSER_MANDATE_DENIED\].*not approved/);
    expect(listBrowserControlSessions()).toEqual([]);
  });

  it('mints a session bound to the requested origin once approved', () => {
    const out = request();
    approve(out.approval_request_id);
    const session = mintSessionForMandate({
      mandate_id: out.mandate_id,
      origin: `${PORTAL}/inbox`,
      actor,
      now: at(1_000),
    });
    expect(session.origin).toBe(PORTAL);
    expect(session.approval_request_id).toBe(out.approval_request_id);
    expect(session.mandate_id).toBe(out.mandate_id);
    expect(session.risk_ceiling).toBe('low');
    expect(session.label).toBe(`mandate:${out.mandate_id}`);
    // Lifetime is capped by the remaining mandate lifetime.
    expect(session.expires_at).toBe(at(60 * 60_000).toISOString());
  });

  it('caps the session at the remaining mandate lifetime', () => {
    const out = request({ ttl_min: 10 });
    approve(out.approval_request_id);
    const session = mintSessionForMandate({
      mandate_id: out.mandate_id,
      origin: PORTAL,
      actor,
      now: at(4 * 60_000),
    });
    expect(session.expires_at).toBe(at(10 * 60_000).toISOString());
  });

  it('denies an origin that is not in the mandate', () => {
    const out = request();
    approve(out.approval_request_id);
    expect(() =>
      mintSessionForMandate({
        mandate_id: out.mandate_id,
        origin: 'https://evil.example.com',
        actor,
        now: at(1),
      })
    ).toThrow(/\[BROWSER_MANDATE_DENIED\].*not in mandate/);
  });

  it('denies once expired or revoked', () => {
    const out = request();
    approve(out.approval_request_id);
    expect(() =>
      mintSessionForMandate({
        mandate_id: out.mandate_id,
        origin: PORTAL,
        actor,
        now: at(61 * 60_000),
      })
    ).toThrow(/\[BROWSER_MANDATE_DENIED\].*expired/);

    const revoked = revokeBrowserTaskMandate(out.mandate_id, at(2));
    expect(revoked?.status).toBe('revoked');
    expect(revoked?.revoked_at).toBe(at(2).toISOString());
    expect(() =>
      mintSessionForMandate({ mandate_id: out.mandate_id, origin: PORTAL, actor, now: at(3) })
    ).toThrow(/\[BROWSER_MANDATE_DENIED\].*revoked/);
    expect(getBrowserTaskMandate(out.mandate_id, at(3))?.status).toBe('revoked');
  });

  it('mints a separate session for a second origin under the same approval', () => {
    const out = request();
    approve(out.approval_request_id);
    const first = mintSessionForMandate({
      mandate_id: out.mandate_id,
      origin: PORTAL,
      actor,
      now: at(1),
    });
    const second = mintSessionForMandate({
      mandate_id: out.mandate_id,
      origin: WWW,
      actor,
      now: at(2),
    });
    expect(second.session_id).not.toBe(first.session_id);
    expect(second.origin).toBe(WWW);
    expect(first.origin).toBe(PORTAL);
    expect(second.approval_request_id).toBe(first.approval_request_id);
  });

  it('denies an unknown mandate', () => {
    expect(() =>
      mintSessionForMandate({
        mandate_id: 'MND-11111111-2222-3333-4444-555555555555',
        origin: PORTAL,
        actor,
      })
    ).toThrow(/\[BROWSER_MANDATE_DENIED\].*not found/);
  });
});

describe('mandateAllowsOrigin', () => {
  it('matches the exact canonical origin only (no subdomain or family matching)', () => {
    const out = request({ origins: [PORTAL] });
    approve(out.approval_request_id);
    const mandate = getBrowserTaskMandate(out.mandate_id, at(1))!;
    expect(mandateAllowsOrigin(mandate, PORTAL, at(1))).toBe(true);
    expect(mandateAllowsOrigin(mandate, `${PORTAL}/deep/path`, at(1))).toBe(true);
    expect(mandateAllowsOrigin(mandate, WWW, at(1))).toBe(false);
    expect(mandateAllowsOrigin(mandate, 'https://example.com', at(1))).toBe(false);
    expect(mandateAllowsOrigin(mandate, 'https://a.portal.example.com', at(1))).toBe(false);
    expect(mandateAllowsOrigin(mandate, 'http://portal.example.com', at(1))).toBe(false);
    expect(mandateAllowsOrigin(mandate, PORTAL, at(60 * 60_000))).toBe(false);
  });

  it('is false for a mandate that is not active', () => {
    const out = request({ origins: [PORTAL] });
    const pending = getBrowserTaskMandate(out.mandate_id, at(1))!;
    expect(mandateAllowsOrigin(pending, PORTAL, at(1))).toBe(false);
  });
});
