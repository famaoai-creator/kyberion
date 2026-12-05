/**
 * MSN-MEMORY-REACH B1b: the tenant lane of prompt-time recall into a direct
 * host session. Tenant material lands in a third-party provider transcript,
 * so every uncertain fact must fail closed to the public lane or to no recall.
 */
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Fixture records are not canonical governed documents (same stance as the B1a suite).
vi.mock('./memory-provenance.js', async (original) => ({
  ...(await original<typeof import('./memory-provenance.js')>()),
  resolveMemoryEligibility: () => ({ eligible: true }),
  createMemoryEligibilityResolver: () => () => ({ eligible: true }),
}));
// The tenant lane reads inside the host_session_recall_reader grant, which
// admits only the real knowledge/confidential/<tenant>/ tree; this suite's
// fixture root lives under the shared tmp floor, so the grant is observed
// (name and binding) and passed through. tier-guard-host-session-recall-reader
// .test.ts proves what the grant itself admits.
vi.mock('../authority.js', async (original) => {
  const actual = await original<typeof import('../authority.js')>();
  return {
    ...actual,
    withStoreGrantAsync: vi.fn(
      async (_name: string, fn: () => Promise<unknown> | unknown) => await fn()
    ),
  };
});
// Observed (and, for the budget case, slowed) without changing what it ranks.
vi.mock('./promoted-knowledge-retrieval.js', async (original) => {
  const actual = await original<typeof import('./promoted-knowledge-retrieval.js')>();
  return { ...actual, findRelevantPromotedKnowledge: vi.fn(actual.findRelevantPromotedKnowledge) };
});
vi.mock('../daemon/ops-alert.js', async (original) => ({
  ...(await original<typeof import('../daemon/ops-alert.js')>()),
  sendOpsAlert: vi.fn(),
}));

import * as io from '../secure-io.js';
import { withExecutionContextAsync, withStoreGrantAsync } from '../authority.js';
import { sendOpsAlert } from '../daemon/ops-alert.js';
import { pathResolver } from '../path-resolver.js';
import { readTextFile } from '../foundation/text.js';
import { _resetProviderEgressPolicyCacheForTests } from '../provider/provider-egress-gate.js';
import {
  DEFAULT_HOST_SESSION_RECALL_POLICY,
  knowledgeSessionLedgerDir,
} from './knowledge-feedback-loop.js';
import { findRelevantPromotedKnowledge } from './promoted-knowledge-retrieval.js';
import {
  HOST_SESSION_RECALL_READER,
  hostSessionRecallAuditSummary,
  hostSessionRecallEndpointOverridden,
  hostSessionRecallHostClosure,
  hostSessionRecallHostIdentified,
  inTenantRecallLane,
  recallForHostPrompt,
  resolveHostSessionRecallBinding,
  summarizeHostSessionRecall,
  writeHostSessionLedger,
  type HostSessionLedger,
  type HostSessionRecallHost,
} from './host-session-recall.js';

const ROOT = pathResolver.sharedTmp(`host-session-recall-tenant-${process.pid}`);
const DELIVERY_DIR = pathResolver.sharedTmp(`host-session-recall-tenant-delivery-${process.pid}`);
const USAGE_FILE = pathResolver.sharedTmp(
  `host-session-recall-tenant-usage-${process.pid}/usage.json`
);
const FEEDBACK_DIR = pathResolver.sharedTmp(`host-session-recall-tenant-feedback-${process.pid}`);
const SCOPE_ENV = pathResolver.sharedTmp(`host-session-recall-tenant-scope-${process.pid}.env`);
const TENANT_A = 'tenant-alpha';
const TENANT_B = 'tenant-bravo';
const PUBLIC_RECORD = 'knowledge/product/evolution/wisdom/generated/mem-PUB-ZEPHYR.md';
const A_RECORD = `knowledge/confidential/${TENANT_A}/evolution/wisdom/mem-A-ZEPHYR.md`;
const A_RETIRED = `knowledge/confidential/${TENANT_A}/evolution/wisdom/mem-A-RETIRED.md`;
const A_UNVERIFIED = `knowledge/confidential/${TENANT_A}/evolution/operations/mem-A-SOP.md`;
const A_ORG = `knowledge/confidential/${TENANT_A}/organizations/org-x/evolution/wisdom/mem-A-ORG.md`;
const B_RECORD = `knowledge/confidential/${TENANT_B}/evolution/wisdom/mem-B-ZEPHYR.md`;
const COMMON_RECORD = 'knowledge/confidential/common/evolution/wisdom/mem-COMMON-ZEPHYR.md';
/** Words only the tenant-B / common / unverified / org / retired records hold. */
const FOREIGN_MARKERS = /bravoonly|commononly|unverifiedonly|orgonly|retiredonly|tenant-bravo/;
const PROMPT =
  'the zephyr ledger rotation lost quorum during failover alphaonly bravoonly commononly unverifiedonly orgonly retiredonly';
const ENV_KEYS = [
  'KYBERION_KNOWLEDGE_DELIVERY_DIR',
  'KYBERION_KNOWLEDGE_USAGE_PATH',
  'KYBERION_KNOWLEDGE_FEEDBACK_DIR',
  'KYBERION_TENANT',
  'KYBERION_SCOPE_ENV_PATH',
  'KYBERION_PROVIDER_EGRESS_POLICY_PATH',
  'MISSION_ID',
  'SYSTEM_ROLE',
  'MISSION_ROLE',
] as const;

function write(relPath: string, text: string): void {
  const abs = path.join(ROOT, relPath);
  io.safeMkdir(path.dirname(abs), { recursive: true });
  io.safeWriteFile(abs, text);
}

function record(relPath: string, heading: string, body: string, extra: string[] = []): void {
  write(
    relPath,
    [
      '---',
      'kind: knowledge_hint',
      'created_at: 2026-11-20T10:00:00.000Z',
      ...extra,
      '---',
      '',
      `# ${heading}`,
      '',
      body,
    ].join('\n')
  );
}

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

function writeTenant(
  slug: string,
  attestation?: Record<string, unknown>,
  providers: string[] = ['claude']
): void {
  write(
    `knowledge/personal/tenants/${slug}.json`,
    JSON.stringify({
      tenant_slug: slug,
      display_name: slug,
      status: 'active',
      assigned_role: 'owner',
      ...(attestation
        ? {
            provider_attestations: Object.fromEntries(
              providers.map((provider) => [provider, attestation])
            ),
          }
        : {}),
    })
  );
}

const ATTESTED = { training_use: 'none', attested_at: daysFromNow(-1) };

function writeCharter(tenant: string, processors: string[], read: string[]): void {
  const charterId = 'chr-recall-test';
  write(
    `knowledge/confidential/${tenant}/charters/${charterId}.json`,
    JSON.stringify({
      charter_id: charterId,
      scope: { kind: 'organization', tenant_slug: tenant },
      accountable: {
        actor: 'user:owner',
        authority_basis: { kind: 'owner', evidence_ref: 'test' },
        accepted_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2030-01-01T00:00:00.000Z',
        statement_sha256: 'a'.repeat(64),
        deputies: [],
      },
      envelope: {
        money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
        data_tier: { read, write: [] },
        external_effects: {},
        irreversible: 'forbid',
        information_flow: {
          purposes: [],
          recipient_classes: [],
          categories: [],
          max_attachments: 0,
          processor_ids: processors,
          processing_purposes: ['memory:host-session-recall'],
          processing_categories: ['unknown'],
        },
      },
      appetite: {
        max_loss_per_incident: 0,
        reputational_class_max: 'A',
        blast_radius_max: { recipients: 0, systems: 0 },
        tripwires: [],
      },
    })
  );
}

function removeCharter(tenant: string): void {
  io.safeRmSync(path.join(ROOT, `knowledge/confidential/${tenant}/charters`), {
    recursive: true,
    force: true,
  });
}

// A generous budget, so a loaded machine never turns a lane test into a deadline skip.
const policy = () => ({
  ...DEFAULT_HOST_SESSION_RECALL_POLICY,
  rare_term_max_df_ratio: 1,
  deadline_ms: 60_000,
});

/** The env Claude Code exports to its hook processes (a positively identified host). */
const CLAUDE_ENV = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' };
const DEVIN_ENV = { DEVIN_PROJECT_DIR: '/work', AI_AGENT: 'devin' };

function recall(
  session: string,
  prompt = PROMPT,
  options: {
    host?: HostSessionRecallHost;
    env?: Record<string, string>;
    startedAt?: number;
    deadlineAt?: number;
    now?: () => number;
  } = {}
) {
  return recallForHostPrompt({
    host: options.host ?? 'claude',
    hostSession: session,
    prompt,
    rootDir: ROOT,
    env: options.env ?? CLAUDE_ENV,
    policy: policy(),
    ...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
    ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

/** No tenant byte reached the agent, the receipts or the audit summary. */
function expectNoTenantMaterial(result: Awaited<ReturnType<typeof recall>>): void {
  expect(result.text ?? '').not.toMatch(/knowledge\/confidential\/|confidential \(|alphaonly/);
  expect(result.tenantInjected).toBeUndefined();
  expect(JSON.stringify(hostSessionRecallAuditSummary(result))).not.toContain(TENANT_A);
  for (const receipt of receiptsUnder(DELIVERY_DIR))
    for (const ref of receipt.refs as Array<{ path: string }>)
      expect(ref.path).not.toMatch(/^knowledge\/confidential\//);
}

/** Every file under a directory, recursively, as [path, text]. */
function filesUnder(dir: string): Array<[string, string]> {
  if (!io.safeExistsSync(dir)) return [];
  const out: Array<[string, string]> = [];
  for (const name of io.safeReaddir(dir)) {
    const file = path.join(dir, name);
    if (io.safeLstat(file).isDirectory()) out.push(...filesUnder(file));
    else out.push([file, readTextFile(file)]);
  }
  return out;
}

const tenantScope = (slug: string) => ({ tier: 'confidential' as const, tenant_slug: slug });

function ledgerAt(session: string, scope: Parameters<typeof knowledgeSessionLedgerDir>[0]) {
  const file = path.join(knowledgeSessionLedgerDir(scope), `claude-${session}.json`);
  return io.safeExistsSync(file) ? (JSON.parse(readTextFile(file)) as HostSessionLedger) : null;
}

function receiptsUnder(dir: string): Array<Record<string, unknown>> {
  return filesUnder(dir)
    .filter(([file]) => file.endsWith('.jsonl'))
    .flatMap(([, text]) =>
      text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    );
}

beforeAll(() => {
  record(
    PUBLIC_RECORD,
    'Zephyr ledger rotation public lesson about quorum',
    'Rotate the zephyr ledger before quorum is lost.'
  );
  record(
    A_RECORD,
    'Zephyr ledger rotation quorum alphaonly lesson',
    'Tenant alpha keeps one zephyr ledger witness per region during failover.'
  );
  record(
    A_RETIRED,
    'Zephyr ledger rotation quorum retiredonly lesson',
    'Retired tenant alpha zephyr ledger advice.',
    ['superseded_by: mem-A-ZEPHYR']
  );
  // Governed operations lane without a verified scoped publication.
  record(
    A_UNVERIFIED,
    'Zephyr ledger rotation quorum unverifiedonly SOP',
    'Unverified tenant alpha zephyr ledger SOP.'
  );
  record(
    A_ORG,
    'Zephyr ledger rotation quorum orgonly SOP',
    'Organization-scoped tenant alpha zephyr ledger SOP.'
  );
  record(
    B_RECORD,
    'Zephyr ledger rotation quorum bravoonly lesson',
    'Tenant bravo zephyr ledger detail.'
  );
  record(
    COMMON_RECORD,
    'Zephyr ledger rotation quorum commononly lesson',
    'Shared confidential zephyr ledger detail.'
  );
  writeTenant(TENANT_B, ATTESTED);
});
afterAll(() => {
  io.safeRmSync(ROOT, { recursive: true, force: true });
  io.safeRmSync(SCOPE_ENV, { force: true });
});

const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = DELIVERY_DIR;
  process.env.KYBERION_KNOWLEDGE_USAGE_PATH = USAGE_FILE;
  process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = FEEDBACK_DIR;
  process.env.KYBERION_TENANT = TENANT_A;
  writeTenant(TENANT_A, ATTESTED);
  removeCharter(TENANT_A);
  _resetProviderEgressPolicyCacheForTests();
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const dir of [DELIVERY_DIR, path.dirname(USAGE_FILE), FEEDBACK_DIR])
    io.safeRmSync(dir, { recursive: true, force: true });
  io.safeRmSync(SCOPE_ENV, { force: true });
  _resetProviderEgressPolicyCacheForTests();
  vi.mocked(withStoreGrantAsync).mockClear();
  vi.mocked(sendOpsAlert).mockClear();
  vi.mocked(findRelevantPromotedKnowledge).mockClear();
});

describe('tenant lane of host-session recall', () => {
  it('1. bound to A: only A and public records, in text, receipts, ledger and audit', async () => {
    const result = await recall('t1');
    expect(result.skipped).toBeUndefined();
    expect(result.lane).toBe('tenant');
    expect(result.text).toContain(A_RECORD);
    expect(result.text).toContain(PUBLIC_RECORD);
    expect(result.text).toContain(
      `confidential (${TENANT_A}) — do not copy into public files, commits or PRs`
    );
    expect(result.text).not.toMatch(FOREIGN_MARKERS);
    expect(result.tenantInjected).toBe(1);
    // The grant the tenant reads ran under, bound to the session's tenant.
    expect(withStoreGrantAsync).toHaveBeenCalledWith(
      HOST_SESSION_RECALL_READER,
      expect.any(Function),
      {
        tenantSlug: TENANT_A,
      }
    );

    const receipts = receiptsUnder(DELIVERY_DIR);
    expect(receipts).toHaveLength(1);
    // A session's public and tenant refs share the session's tenant scope.
    expect(receipts[0]).toMatchObject({ scope_context: tenantScope(TENANT_A) });
    const refPaths = (receipts[0]!.refs as Array<{ path: string }>).map((ref) => ref.path).sort();
    expect(refPaths).toEqual([A_RECORD, PUBLIC_RECORD].sort());

    const ledger = ledgerAt('t1', tenantScope(TENANT_A));
    expect(ledger?.lane).toBe('tenant');
    expect(ledger?.items.map((item) => item.path).sort()).toEqual([A_RECORD, PUBLIC_RECORD].sort());
    const everything = [
      result.text ?? '',
      ...filesUnder(DELIVERY_DIR).map(([, text]) => text),
      ...filesUnder(FEEDBACK_DIR).map(([, text]) => text),
      JSON.stringify(hostSessionRecallAuditSummary(result)),
    ].join('\n');
    expect(everything).not.toMatch(FOREIGN_MARKERS);
  });

  it('2. a cwd inside tenant B with binding A recalls no B record', async () => {
    const cwd = process.cwd();
    const inside = path.join(ROOT, `knowledge/confidential/${TENANT_B}`);
    process.chdir(inside);
    try {
      expect(resolveHostSessionRecallBinding()).toEqual({ kind: 'bound', tenantSlug: TENANT_A });
      const result = await recall('t2');
      expect(result.text).toContain(A_RECORD);
      expect(result.text).not.toMatch(FOREIGN_MARKERS);
    } finally {
      process.chdir(cwd);
    }
  });

  it('3. an invalid slug in scope.env, or execution scope A with env B, recalls nothing', async () => {
    delete process.env.KYBERION_TENANT;
    io.safeWriteFile(SCOPE_ENV, 'KYBERION_TENANT=Not A Slug\n');
    process.env.KYBERION_SCOPE_ENV_PATH = SCOPE_ENV;
    const invalid = await recall('t3a');
    expect(invalid).toMatchObject({ text: null, injected: 0, skipped: 'scope_invalid' });
    expect(invalid.lane).toBeUndefined();

    delete process.env.KYBERION_SCOPE_ENV_PATH;
    process.env.KYBERION_TENANT = TENANT_B;
    // Execution scope A, env B: the binding itself is invalid, and so is the recall.
    const { binding, split } = await withExecutionContextAsync(
      'software_developer',
      async () => ({ binding: resolveHostSessionRecallBinding(), split: await recall('t3b') }),
      undefined,
      TENANT_A
    );
    expect(binding).toEqual({ kind: 'invalid' });
    expect(split).toMatchObject({ text: null, injected: 0, skipped: 'scope_invalid' });
    expect(receiptsUnder(DELIVERY_DIR)).toHaveLength(0);
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
  });

  it('3c. a session whose first prompt saw an invalid binding never opens a tenant lane', async () => {
    delete process.env.KYBERION_TENANT;
    io.safeWriteFile(SCOPE_ENV, 'KYBERION_TENANT=Not A Slug\n');
    process.env.KYBERION_SCOPE_ENV_PATH = SCOPE_ENV;
    expect((await recall('t3c')).skipped).toBe('scope_invalid');
    expect(ledgerAt('t3c', { tier: 'public' })?.lane).toBe('public');

    delete process.env.KYBERION_SCOPE_ENV_PATH;
    process.env.KYBERION_TENANT = TENANT_A;
    const later = await recall('t3c', `${PROMPT} rotation witness`);
    expect(later.lane).toBe('public');
    expectNoTenantMaterial(later);
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
  });

  it('4. a binding that moves from A to B drops to public and never switches to B', async () => {
    const first = await recall('t4');
    expect(first.lane).toBe('tenant');
    expect(first.text).toContain(A_RECORD);

    process.env.KYBERION_TENANT = TENANT_B;
    const second = await recall('t4', `${PROMPT} rotation witness`);
    expect(second.lane).toBe('public');
    expect(second.text ?? '').not.toMatch(/knowledge\/confidential\//);
    expect(ledgerAt('t4', tenantScope(TENANT_B))).toBeNull();

    // Back to A: the session stays public for the rest of its life.
    process.env.KYBERION_TENANT = TENANT_A;
    const third = await recall('t4', `${PROMPT} rotation witness region`);
    expect(third.lane).toBe('public');
    expect(third.text ?? '').not.toMatch(/knowledge\/confidential\//);
    const pin = ledgerAt('t4', { tier: 'public' });
    expect(pin?.lane).toBe('public');
    // The pin carries counts only — never the tenant.
    expect(JSON.stringify(pin)).not.toContain(TENANT_A);
    expect(pin?.carried?.items).toBe(first.injected);
  });

  it('4a. a pin refresh that started before a lane drop never writes the tenant lane back', async () => {
    const first = await recall('t4a');
    expect(first.lane).toBe('tenant');
    vi.mocked(findRelevantPromotedKnowledge).mockImplementationOnce(async (input) => {
      // While this tenant-lane prompt ranks, another prompt drops the session
      // to the public lane and carries more counts than this one has.
      const pin = ledgerAt('t4a', { tier: 'public' })!;
      writeHostSessionLedger(
        { ...pin, lane: 'public', carried: { items: 9, last_ordinal: 2 } },
        { tier: 'public' }
      );
      const actual = await vi.importActual<typeof import('./promoted-knowledge-retrieval.js')>(
        './promoted-knowledge-retrieval.js'
      );
      return actual.findRelevantPromotedKnowledge(input);
    });
    await recall('t4a', `${PROMPT} rotation witness`);
    const pin = ledgerAt('t4a', { tier: 'public' });
    expect(pin?.lane).toBe('public');
    // Field by field, the larger count wins.
    expect(pin?.carried?.items).toBe(9);
    expect(pin?.carried?.last_ordinal).toBeGreaterThanOrEqual(first.injected);
  });

  it('4b. an unbound session stays public when a binding appears later', async () => {
    delete process.env.KYBERION_TENANT;
    expect((await recall('t4b')).lane).toBe('public');
    process.env.KYBERION_TENANT = TENANT_A;
    const later = await recall('t4b', `${PROMPT} rotation witness`);
    expect(later.lane).toBe('public');
    expect(later.text ?? '').not.toMatch(/knowledge\/confidential\//);
  });

  it('4c. an unreadable session pin never opens a tenant lane, on any later prompt', async () => {
    const pinDir = knowledgeSessionLedgerDir({ tier: 'public' });
    io.safeMkdir(pinDir, { recursive: true });
    io.safeWriteFile(path.join(pinDir, 'claude-t4c.json'), '{not json');
    // The first prompt runs out of budget before ranking: the public pin is saved anyway.
    const starved = await recall('t4c', PROMPT, {
      startedAt: 1000,
      deadlineAt: 1000,
      now: () => 1500,
    });
    expect(starved).toMatchObject({ lane: 'public', skipped: 'deadline' });
    expect(ledgerAt('t4c', { tier: 'public' })?.lane).toBe('public');

    // A second prompt that also hits the deadline stays public.
    const again = await recall('t4c', `${PROMPT} rotation`, {
      startedAt: 1000,
      deadlineAt: 1000,
      now: () => 1500,
    });
    expect(again).toMatchObject({ lane: 'public', skipped: 'deadline' });

    const ranked = await recall('t4c', `${PROMPT} rotation witness`);
    expect(ranked.lane).toBe('public');
    expectNoTenantMaterial(ranked);

    // A binding change to B cannot open B either.
    process.env.KYBERION_TENANT = TENANT_B;
    const moved = await recall('t4c', `${PROMPT} rotation witness region`);
    expect(moved.lane).toBe('public');
    expect(moved.text ?? '').not.toMatch(/knowledge\/confidential\//);
    expect(ledgerAt('t4c', tenantScope(TENANT_A))).toBeNull();
    expect(ledgerAt('t4c', tenantScope(TENANT_B))).toBeNull();
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['not attested', () => writeTenant(TENANT_A)],
    [
      'attestation expired',
      () =>
        writeTenant(TENANT_A, {
          training_use: 'none',
          attested_at: daysFromNow(-10),
          expires_at: daysFromNow(-1),
        }),
    ],
    [
      'charter processors exclude the host',
      () => writeCharter(TENANT_A, ['codex'], [`confidential:${TENANT_A}`]),
    ],
    ['charter does not read the tenant tier', () => writeCharter(TENANT_A, ['claude'], ['public'])],
    [
      'provider egress policy missing',
      () => {
        process.env.KYBERION_PROVIDER_EGRESS_POLICY_PATH = path.join(ROOT, 'missing-policy.json');
      },
    ],
  ])('5. %s: zero confidential bytes, the public lane still works', async (_label, arrange) => {
    arrange();
    _resetProviderEgressPolicyCacheForTests();
    const result = await recall('t5');
    expect(result.lane).toBe('tenant_denied');
    expect(result.text).toContain(PUBLIC_RECORD);
    expect(result.text).not.toMatch(/knowledge\/confidential\/|confidential \(/);
    expect(result.tenantInjected).toBeUndefined();
    expect(hostSessionRecallAuditSummary(result)).toMatchObject({ lane: 'tenant_denied' });
    for (const receipt of receiptsUnder(DELIVERY_DIR))
      for (const ref of receipt.refs as Array<{ path: string }>)
        expect(ref.path).not.toMatch(/^knowledge\/confidential\//);
  });

  it('5b. a charter that admits the host keeps the lane open', async () => {
    writeCharter(TENANT_A, ['claude'], [`confidential:${TENANT_A}`]);
    const result = await recall('t5b');
    expect(result.lane).toBe('tenant');
    expect(result.text).toContain(A_RECORD);
  });

  it('5c. an egress denial raises the deduplicated ops alert once per session', async () => {
    writeTenant(TENANT_A);
    await recall('t5c');
    await recall('t5c', `${PROMPT} rotation witness`);
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(sendOpsAlert).mock.calls)).not.toContain(TENANT_A);
  });

  it('6. an unverified publication, a retired record or an org SOP is never injected', async () => {
    const result = await recall('t6');
    expect(result.text).toContain(A_RECORD);
    for (const excluded of [A_UNVERIFIED, A_RETIRED, A_ORG])
      expect(result.text).not.toContain(excluded);
    expect(inTenantRecallLane({ path: A_ORG }, TENANT_A)).toBe(false);
    expect(inTenantRecallLane({ path: COMMON_RECORD }, TENANT_A)).toBe(false);
    expect(inTenantRecallLane({ path: B_RECORD }, TENANT_A)).toBe(false);
    expect(inTenantRecallLane({ path: A_RECORD }, TENANT_A)).toBe(true);
    expect(
      inTenantRecallLane({ path: `knowledge/confidential/${TENANT_A}/evolution/../x.md` }, TENANT_A)
    ).toBe(false);
  });

  it('7. health and audit carry counts and lane class only', async () => {
    const result = await recall('t7');
    const summary = hostSessionRecallAuditSummary(result);
    expect(Object.keys(summary).sort()).toEqual(
      ['considered', 'elapsed_ms', 'injected', 'lane', 'tenant_injected'].sort()
    );
    const channel = summarizeHostSessionRecall({ since: new Date(Date.now() - 60_000) });
    // The health line sums across tenant partitions without naming one.
    expect(channel).toMatchObject({ delivered: result.injected, prompts_considered: 1 });
    for (const text of [JSON.stringify(summary), JSON.stringify(channel)]) {
      expect(text).not.toContain(TENANT_A);
      expect(text).not.toMatch(/zephyr|knowledge\//i);
    }
  });

  it("8. receipts and ledger sit in A's partition; the public files hold no A content", async () => {
    await recall('t8');
    const tenantLedgerDir = knowledgeSessionLedgerDir(tenantScope(TENANT_A));
    const publicLedgerDir = knowledgeSessionLedgerDir({ tier: 'public' });
    expect(tenantLedgerDir).toContain(`tenants/${TENANT_A}`);
    expect(io.safeExistsSync(path.join(tenantLedgerDir, 'claude-t8.json'))).toBe(true);
    const receiptFiles = filesUnder(DELIVERY_DIR).map(([file]) => file);
    expect(receiptFiles.length).toBeGreaterThan(0);
    for (const file of receiptFiles) expect(file).toContain(`tenants/${TENANT_A}`);
    // Outside A's partitions: no tenant name, no tenant path, no tenant record text.
    const outside = [
      ...filesUnder(FEEDBACK_DIR),
      ...filesUnder(DELIVERY_DIR),
      ...filesUnder(path.dirname(USAGE_FILE)),
    ].filter(([file]) => !file.includes(`tenants/${TENANT_A}`));
    expect(outside.map(([file]) => file)).toContain(path.join(publicLedgerDir, 'claude-t8.json'));
    for (const [file, text] of outside) {
      expect(text, file).not.toContain(TENANT_A);
      expect(text, file).not.toContain('alphaonly');
    }
  });

  it.each([['devin', DEVIN_ENV]] as const)(
    '10. only claude attested: host %s gets no tenant record',
    async (host, env) => {
      const result = await recall(`t10-${host}`, PROMPT, { host, env: { ...env } });
      expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'egress_denied' });
      expect(result.text).toContain(PUBLIC_RECORD);
      expectNoTenantMaterial(result);
      expect(withStoreGrantAsync).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['attested', {}],
    [
      'attested, OPENAI_BASE_URL on the declared domain',
      { OPENAI_BASE_URL: 'https://api.openai.com/v1' },
    ],
    ['attested, OPENAI_BASE_URL proxy', { OPENAI_BASE_URL: 'https://llm-proxy.example.com/v1' }],
  ] as const)(
    '10b. codex (%s): its endpoint cannot be verified, so no tenant record',
    async (_label, env) => {
      // Codex picks its provider through config.toml / profiles / -c, which the hook cannot see.
      writeTenant(TENANT_A, ATTESTED, ['claude', 'codex']);
      const result = await recall('t10b', PROMPT, { host: 'codex', env: { ...env } });
      expect(result).toMatchObject({
        lane: 'tenant_denied',
        tenantClosure: 'endpoint_unverifiable',
      });
      expect(hostSessionRecallAuditSummary(result)).toMatchObject({
        tenant_closure: 'endpoint_unverifiable',
      });
      expect(result.text).toContain(PUBLIC_RECORD);
      expectNoTenantMaterial(result);
      expect(withStoreGrantAsync).not.toHaveBeenCalled();
      expect(sendOpsAlert).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['no host marker at all', 'claude', {}],
    ['devin named, only Claude markers', 'devin', CLAUDE_ENV],
    ['an AI_AGENT that is not claude-code', 'claude', { AI_AGENT: 'other-agent' }],
  ] as const)('11. an unidentified host (%s) gets no tenant record', async (_label, host, env) => {
    // Both hosts attested, so only the identification can close the lane.
    writeTenant(TENANT_A, ATTESTED, ['claude', 'devin']);
    const result = await recall('t11', PROMPT, { host, env: { ...env } });
    expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'host_unidentified' });
    expect(hostSessionRecallAuditSummary(result)).toMatchObject({
      tenant_closure: 'host_unidentified',
    });
    expectNoTenantMaterial(result);
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['claude', { ...CLAUDE_ENV, ...DEVIN_ENV }],
    ['devin', { ...CLAUDE_ENV, ...DEVIN_ENV }],
    ['claude', { AI_AGENT: 'claude-code_2-1-335_agent', DEVIN_PROJECT_DIR: '/work' }],
    ['devin', { CLAUDECODE: '1', CHISEL_SESSION_DB: '/tmp/chisel.db' }],
  ] as const)(
    '11a. nested hosts (%s named, Claude and Devin markers %j) are ambiguous: no tenant record',
    async (host, env) => {
      // Both hosts attested, so only the ambiguity can close the lane.
      writeTenant(TENANT_A, ATTESTED, ['claude', 'devin']);
      const result = await recall('t11a', PROMPT, { host, env: { ...env } });
      expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'host_ambiguous' });
      expect(hostSessionRecallAuditSummary(result)).toMatchObject({
        tenant_closure: 'host_ambiguous',
      });
      expect(result.text).toContain(PUBLIC_RECORD);
      expectNoTenantMaterial(result);
      expect(withStoreGrantAsync).not.toHaveBeenCalled();
    }
  );

  it('11b. host identification follows the host exported markers', () => {
    expect(hostSessionRecallHostClosure('claude', { ...CLAUDE_ENV, ...DEVIN_ENV })).toBe(
      'host_ambiguous'
    );
    expect(hostSessionRecallHostClosure('devin', { ...CLAUDE_ENV, ...DEVIN_ENV })).toBe(
      'host_ambiguous'
    );
    expect(hostSessionRecallHostClosure('codex', { ...CLAUDE_ENV, ...DEVIN_ENV })).toBeUndefined();
    expect(hostSessionRecallHostClosure('devin', CLAUDE_ENV)).toBe('host_unidentified');
    expect(hostSessionRecallHostIdentified('claude', { CLAUDECODE: '1' })).toBe(true);
    expect(hostSessionRecallHostIdentified('claude', { CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(true);
    expect(
      hostSessionRecallHostIdentified('claude', { AI_AGENT: 'claude-code_2-1-335_agent' })
    ).toBe(true);
    expect(hostSessionRecallHostIdentified('claude', { CLAUDECODE: '0' })).toBe(false);
    expect(hostSessionRecallHostIdentified('devin', DEVIN_ENV)).toBe(true);
    expect(hostSessionRecallHostIdentified('devin', {})).toBe(false);
    expect(hostSessionRecallHostIdentified('codex', {})).toBe(true);
  });

  it.each([
    ['claude', 'ANTHROPIC_BASE_URL', 'https://llm-proxy.example.com'],
    ['claude', 'ANTHROPIC_BASE_URL', 'http://api.anthropic.com'],
    ['claude', 'ANTHROPIC_BASE_URL', 'https://api.anthropic.com:8443'],
    ['claude', 'ANTHROPIC_BASE_URL', 'not a url'],
    ['claude', 'CLAUDE_CODE_USE_BEDROCK', '1'],
    ['claude', 'CLAUDE_CODE_USE_VERTEX', '1'],
    ['claude', 'CLAUDE_CODE_USE_FOUNDRY', '1'],
    ['claude', 'ANTHROPIC_BEDROCK_BASE_URL', 'https://bedrock.example.com'],
  ] as const)('12. %s with %s=%s gets no tenant record', async (host, name, value) => {
    writeTenant(TENANT_A, ATTESTED, ['claude', 'codex']);
    const result = await recall(`t12-${host}`, PROMPT, {
      host,
      env: { ...CLAUDE_ENV, [name]: value },
    });
    expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'endpoint_override' });
    expect(result.text).toContain(PUBLIC_RECORD);
    expectNoTenantMaterial(result);
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
  });

  it('12b. a base URL on the provider declared endpoint domain is bound, not an override', async () => {
    expect(
      hostSessionRecallEndpointOverridden(
        'claude',
        { ANTHROPIC_BASE_URL: 'https://api.anthropic.com/' },
        ['api.anthropic.com']
      )
    ).toBe(false);
    expect(
      hostSessionRecallEndpointOverridden(
        'claude',
        { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
        []
      )
    ).toBe(true);
    const result = await recall('t12b', PROMPT, {
      env: { ...CLAUDE_ENV, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
    });
    expect(result.lane).toBe('tenant');
    expect(result.text).toContain(A_RECORD);
  });

  describe('12c. the project Claude settings env', () => {
    const settingsDir = path.join(ROOT, '.claude');
    afterEach(() => io.safeRmSync(settingsDir, { recursive: true, force: true }));
    const settings = (file: string, text: string) => write(`.claude/${file}`, text);

    it.each([
      ['settings.json', { ANTHROPIC_BASE_URL: 'https://llm-proxy.example.com' }],
      ['settings.json', { CLAUDE_CODE_USE_BEDROCK: '1' }],
      ['settings.json', { CLAUDE_CODE_USE_VERTEX: 1 }],
      ['settings.local.json', { ANTHROPIC_VERTEX_BASE_URL: 'https://vertex.example.com' }],
    ] as const)('%s env %j closes the tenant lane as an override', async (file, env) => {
      settings(file, JSON.stringify({ hooks: {}, env }));
      const result = await recall('t12c', PROMPT);
      expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'endpoint_override' });
      expect(result.text).toContain(PUBLIC_RECORD);
      expectNoTenantMaterial(result);
      expect(withStoreGrantAsync).not.toHaveBeenCalled();
    });

    it.each([
      ['unparseable settings', '{not json'],
      ['an env that is not an object', JSON.stringify({ env: ['ANTHROPIC_BASE_URL'] })],
      ['a non-scalar env value', JSON.stringify({ env: { ANTHROPIC_BASE_URL: { url: 'x' } } })],
    ])('%s closes the tenant lane as unverifiable', async (_label, text) => {
      settings('settings.json', text);
      const result = await recall('t12c', PROMPT);
      expect(result).toMatchObject({
        lane: 'tenant_denied',
        tenantClosure: 'endpoint_unverifiable',
      });
      expectNoTenantMaterial(result);
    });

    it('settings without an endpoint override keep the lane open', async () => {
      settings(
        'settings.json',
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', OTHER_SETTING: 'x' },
          hooks: {},
        })
      );
      const result = await recall('t12c', PROMPT);
      expect(result.lane).toBe('tenant');
      expect(result.text).toContain(A_RECORD);
    });
  });

  it('13. an approved_providers exception is no evidence: the tenant lane stays closed', async () => {
    writeTenant(TENANT_A);
    const shipped = JSON.parse(
      readTextFile(pathResolver.knowledge('product/governance/provider-egress-policy.json'))
    ) as { tier_policy: { confidential: { approved_providers: string[] } } };
    shipped.tier_policy.confidential.approved_providers = ['claude'];
    // The schema reference is relative to the shipped file.
    const policyFile = path.join(ROOT, 'exception-policy.json');
    write('exception-policy.json', JSON.stringify({ ...shipped, $schema: undefined }));
    process.env.KYBERION_PROVIDER_EGRESS_POLICY_PATH = policyFile;
    _resetProviderEgressPolicyCacheForTests();
    const result = await recall('t13');
    expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'egress_exception' });
    expect(result.text).toContain(PUBLIC_RECORD);
    expectNoTenantMaterial(result);
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
    // Allowed by the gate, so no denial alert either.
    expect(sendOpsAlert).not.toHaveBeenCalled();
  });

  it('14. too little budget for the tenant scan: lane tenant_skipped, public records only', async () => {
    const budget = policy().deadline_ms;
    let clock = 1000;
    vi.mocked(findRelevantPromotedKnowledge).mockImplementationOnce(async (input) => {
      const actual = await vi.importActual<typeof import('./promoted-knowledge-retrieval.js')>(
        './promoted-knowledge-retrieval.js'
      );
      const ranked = await actual.findRelevantPromotedKnowledge(input);
      clock = 1000 + Math.ceil(budget * 0.6); // the public scan used 60% of the budget
      return ranked;
    });
    const result = await recall('t14', PROMPT, {
      startedAt: 1000,
      deadlineAt: 1000 + budget,
      now: () => clock,
    });
    expect(result.lane).toBe('tenant_skipped');
    expect(hostSessionRecallAuditSummary(result)).toMatchObject({ lane: 'tenant_skipped' });
    expect(result.text).toContain(PUBLIC_RECORD);
    expectNoTenantMaterial(result);
    expect(withStoreGrantAsync).not.toHaveBeenCalled();
  });

  it("15. an egress denial keeps the tenant name out of the hook's stderr", async () => {
    writeTenant(TENANT_A, {
      training_use: 'none',
      attested_at: daysFromNow(-10),
      expires_at: daysFromNow(-1),
    });
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const result = await recall('t15');
      expect(result).toMatchObject({ lane: 'tenant_denied', tenantClosure: 'egress_denied' });
    } finally {
      spy.mockRestore();
    }
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    expect(written.join('')).not.toContain(TENANT_A);
    // The denial is still logged, only without the tenant.
    expect(written.join('')).toContain('blocked confidential material');
  });
});
