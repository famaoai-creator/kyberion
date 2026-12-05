/**
 * MSN-MEMORY-REACH B2: what happens to the lessons prompt-time recall showed a
 * direct host session — opened (a read of a delivered record, once per
 * session) and used (only a person's confirmation in `kyberion done`).
 */
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as io from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import { readTextFile } from '../foundation/text.js';
import { getPlatformFacts } from '../platform-facts.js';
import {
  createKnowledgeDeliverySnapshot,
  knowledgeAttributionScopeKey,
} from './knowledge-delivery-snapshot.js';
import {
  knowledgeSessionLedgerDir,
  loadKnowledgeUsageAggregate,
  recordExplicitKnowledgeUse,
  recordKnowledgeDelivery,
} from './knowledge-feedback-loop.js';
import {
  HOST_SESSION_RECIPIENT_KIND,
  readHostSessionLedger,
  summarizeHostSessionRecall,
  writeHostSessionLedger,
  type HostSessionLedger,
  type HostSessionLedgerItem,
} from './host-session-recall.js';
import {
  applyHostSessionLessons,
  hostLessonSession,
  hostLessonSessionFromEnv,
  knowledgePathTails,
  lessonsCardSummary,
  LessonsRefusedError,
  lessonsSetDigest,
  matchDeliveredItems,
  parseLessonsUsed,
  pendingLessonsHint,
  planHostSessionLessons,
  recordHostSessionOpened,
  shellReadOperands,
} from './host-session-lessons.js';
import type { MemoryScopeEnvelope } from './memory-scope.js';

const DELIVERY_DIR = pathResolver.sharedTmp(`host-session-lessons-delivery-${process.pid}`);
const USAGE_FILE = pathResolver.sharedTmp(`host-session-lessons-usage-${process.pid}/usage.json`);
const FEEDBACK_DIR = pathResolver.sharedTmp(`host-session-lessons-feedback-${process.pid}`);
const FIXTURE_DIR = pathResolver.sharedTmp(`host-session-lessons-fixture-${process.pid}`);
const ENV_KEYS = [
  'KYBERION_KNOWLEDGE_DELIVERY_DIR',
  'KYBERION_KNOWLEDGE_USAGE_PATH',
  'KYBERION_KNOWLEDGE_FEEDBACK_DIR',
  'KYBERION_TENANT',
  'KYBERION_SCOPE_ENV_PATH',
  'MISSION_ID',
] as const;
const PUBLIC: MemoryScopeEnvelope = { tier: 'public' };
const TENANT = 'tenant-alpha';
const TENANT_SCOPE: MemoryScopeEnvelope = { tier: 'confidential', tenant_slug: TENANT };
const RECORDS = [
  'knowledge/product/evolution/wisdom/generated/mem-ZEPHYR-ROTATION.md',
  'knowledge/product/evolution/patterns/generated/mem-ZEPHYR-WITNESS.md',
  'knowledge/product/evolution/wisdom/generated/mem-ZEPHYR-QUORUM.md',
];
const TENANT_RECORD = `knowledge/confidential/${TENANT}/evolution/wisdom/mem-A-ZEPHYR.md`;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function clean(): void {
  for (const dir of [DELIVERY_DIR, path.dirname(USAGE_FILE), FEEDBACK_DIR, FIXTURE_DIR])
    if (io.safeExistsSync(dir)) io.safeRmSync(dir, { recursive: true, force: true });
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = DELIVERY_DIR;
  process.env.KYBERION_KNOWLEDGE_USAGE_PATH = USAGE_FILE;
  process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = FEEDBACK_DIR;
  clean();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterAll(clean);

/** Delivers `paths` to `claude-<session>` the way recall does, and writes its ledger. */
function seedSession(
  session: string,
  paths: readonly string[],
  scope: MemoryScopeEnvelope = PUBLIC
): HostSessionLedger {
  const key = `claude-${session}`;
  const at = new Date().toISOString();
  const items: HostSessionLedgerItem[] = paths.map((documentPath, index) => {
    const receipt = recordKnowledgeDelivery({
      missionId: `session:${key}`,
      taskId: key,
      recipientKind: HOST_SESSION_RECIPIENT_KIND,
      scope: { ...scope },
      refs: [
        {
          path: documentPath,
          title: `Lesson ${index + 1}`,
          snapshot: createKnowledgeDeliverySnapshot({
            text: `${index + 1}. Lesson ${index + 1}\n   ${documentPath}`,
            form: 'context_string',
          }),
        },
      ],
    })!;
    return {
      ordinal: index + 1,
      path: documentPath,
      title: index === 0 ? 'Zephyr ledger rotation keeps quorum' : `Lesson ${index + 1}`,
      delivery_id: receipt.refs[0]!.delivery_id!,
      snapshot_sha: receipt.refs[0]!.snapshot!.sha256,
      delivered_at: at,
    };
  });
  const tenant = scope.tenant_slug !== undefined;
  const ledger: HostSessionLedger = {
    version: 1,
    session_key: key,
    host: 'claude',
    scope_key: knowledgeAttributionScopeKey(scope),
    lane: tenant ? 'tenant' : 'public',
    created_at: at,
    updated_at: at,
    items,
    prompts: [],
  };
  writeHostSessionLedger(ledger, scope);
  if (tenant)
    writeHostSessionLedger(
      { ...ledger, scope_key: knowledgeAttributionScopeKey(PUBLIC), items: [] },
      PUBLIC
    );
  return ledger;
}

function ledgerOf(session: string, scope: MemoryScopeEnvelope = PUBLIC): HostSessionLedger {
  return readHostSessionLedger(`claude-${session}`, scope)!;
}

function aggregateEntry(documentPath: string, scope?: MemoryScopeEnvelope) {
  return loadKnowledgeUsageAggregate(scope).find((entry) => entry.document_path === documentPath);
}

function jsonl(file: string): Array<Record<string, unknown>> {
  if (!io.safeExistsSync(file)) return [];
  return readTextFile(file)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const ROOT = pathResolver.rootDir();
const darwin = getPlatformFacts('darwin');
const linux = getPlatformFacts('linux');

describe('opened path matching', () => {
  const ledger = { items: [{ path: RECORDS[0]! }] as HostSessionLedgerItem[] };

  it('matches an absolute path, a cwd-relative path and another worktree by their knowledge/ tail', () => {
    const absolute = path.join(ROOT, RECORDS[0]!);
    expect(matchDeliveredItems(ledger, knowledgePathTails(absolute))).toHaveLength(1);
    const relative = knowledgePathTails(
      path.relative(path.join(ROOT, 'knowledge'), absolute),
      path.join(ROOT, 'knowledge')
    );
    expect(matchDeliveredItems(ledger, relative)).toHaveLength(1);
    const otherWorktree = knowledgePathTails(`/elsewhere/kyberion-other/${RECORDS[0]}`);
    expect(matchDeliveredItems(ledger, otherWorktree)).toHaveLength(1);
    expect(
      matchDeliveredItems(ledger, knowledgePathTails(path.join(ROOT, 'src/knowledge.md')))
    ).toHaveLength(0);
  });

  it('follows a symlink to the record it points at', () => {
    const target = path.join(FIXTURE_DIR, RECORDS[0]!);
    io.safeMkdir(path.dirname(target), { recursive: true });
    io.safeWriteFile(target, '# lesson\n');
    const link = path.join(FIXTURE_DIR, 'link.md');
    io.safeSymlinkSync(target, link);
    expect(matchDeliveredItems(ledger, knowledgePathTails(link))).toHaveLength(1);
  });

  it('cuts only the realpath: a link named knowledge/… that points elsewhere never matches', () => {
    const target = path.join(FIXTURE_DIR, 'notes', 'scratch.md');
    io.safeMkdir(path.dirname(target), { recursive: true });
    io.safeWriteFile(target, '# not a lesson\n');
    const link = path.join(FIXTURE_DIR, RECORDS[0]!);
    io.safeMkdir(path.dirname(link), { recursive: true });
    io.safeSymlinkSync(target, link);
    expect(knowledgePathTails(link)).toEqual([]);
    expect(matchDeliveredItems(ledger, knowledgePathTails(link))).toHaveLength(0);
  });

  it('folds case only where the platform compares paths case-insensitively', () => {
    const shouting = `/repo/Knowledge/Product/Evolution/Wisdom/Generated/MEM-ZEPHYR-ROTATION.MD`;
    expect(
      matchDeliveredItems(ledger, knowledgePathTails(shouting, undefined, darwin), darwin)
    ).toHaveLength(1);
    expect(
      matchDeliveredItems(ledger, knowledgePathTails(shouting, undefined, linux), linux)
    ).toHaveLength(0);
  });
});

describe('recordHostSessionOpened', () => {
  it('records opened once per session and record, and never as used', () => {
    seedSession('sess-a', RECORDS);
    const read = () =>
      recordHostSessionOpened({
        host: 'claude',
        hostSession: 'sess-a',
        filePaths: [path.join(ROOT, RECORDS[1]!)],
      });
    expect(read()).toEqual({ recorded: 1 });
    expect(read()).toEqual({ recorded: 0, skipped: 'already_opened' });
    const entry = aggregateEntry(RECORDS[1]!);
    expect(entry).toMatchObject({ opened_count: 1, used_count: 0, not_used_count: 0 });
    expect(entry?.last_opened_at).toBeTruthy();
    const rows = jsonl(path.join(FEEDBACK_DIR, 'knowledge-opened.jsonl'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      mission_id: 'session:claude-sess-a',
      task_id: 'claude-sess-a',
      recipient_kind: 'host_session',
      document_path: RECORDS[1],
      snapshot_sha: ledgerOf('sess-a').items[1]!.snapshot_sha,
    });
    expect(ledgerOf('sess-a').items.map((item) => Boolean(item.opened_at))).toEqual([
      false,
      true,
      false,
    ]);
  });

  it('keys a retry on the row: a row without the ledger mark counts once, and a failed counter writes no row', () => {
    seedSession('sess-r', RECORDS);
    const read = () =>
      recordHostSessionOpened({
        host: 'claude',
        hostSession: 'sess-r',
        filePaths: [path.join(ROOT, RECORDS[0]!)],
      });
    // The counter cannot be saved (a directory where the aggregate file goes): no row.
    io.safeRmSync(USAGE_FILE, { force: true });
    io.safeMkdir(USAGE_FILE, { recursive: true });
    expect(read().recorded).toBe(0);
    expect(jsonl(path.join(FEEDBACK_DIR, 'knowledge-opened.jsonl'))).toHaveLength(0);
    expect(ledgerOf('sess-r').items[0]!.opened_at).toBeUndefined();
    io.safeRmSync(USAGE_FILE, { recursive: true, force: true });
    expect(read()).toEqual({ recorded: 1 });
    // The ledger mark was lost after row and counter were written: the row decides.
    const ledger = ledgerOf('sess-r');
    delete ledger.items[0]!.opened_at;
    writeHostSessionLedger(ledger, PUBLIC);
    expect(read().recorded).toBe(0);
    expect(jsonl(path.join(FEEDBACK_DIR, 'knowledge-opened.jsonl'))).toHaveLength(1);
    expect(aggregateEntry(RECORDS[0]!)).toMatchObject({ opened_count: 1 });
    expect(ledgerOf('sess-r').items[0]!.opened_at).toBeTruthy();
  });

  it('ignores records the session was not shown and sessions without a ledger', () => {
    seedSession('sess-b', [RECORDS[0]!]);
    expect(
      recordHostSessionOpened({
        host: 'claude',
        hostSession: 'sess-b',
        filePaths: [path.join(ROOT, RECORDS[2]!)],
      })
    ).toEqual({ recorded: 0, skipped: 'not_delivered' });
    expect(
      recordHostSessionOpened({
        host: 'claude',
        hostSession: 'sess-none',
        filePaths: [path.join(ROOT, RECORDS[0]!)],
      })
    ).toEqual({ recorded: 0, skipped: 'no_ledger' });
    expect(
      recordHostSessionOpened({ host: 'claude', hostSession: '../x', filePaths: [RECORDS[0]!] })
    ).toEqual({ recorded: 0, skipped: 'no_session' });
    expect(io.safeExistsSync(path.join(FEEDBACK_DIR, 'knowledge-opened.jsonl'))).toBe(false);
  });

  it("writes a tenant session's row only to its own partition", () => {
    process.env.KYBERION_TENANT = TENANT;
    seedSession('sess-t', [TENANT_RECORD], TENANT_SCOPE);
    expect(
      recordHostSessionOpened({
        host: 'claude',
        hostSession: 'sess-t',
        filePaths: [path.join(ROOT, TENANT_RECORD)],
      })
    ).toEqual({ recorded: 1 });
    expect(aggregateEntry(TENANT_RECORD, TENANT_SCOPE)).toMatchObject({ opened_count: 1 });
    expect(aggregateEntry(TENANT_RECORD)).toBeUndefined();
    expect(io.safeExistsSync(path.join(FEEDBACK_DIR, 'knowledge-opened.jsonl'))).toBe(false);
    // Another binding never reaches this partition.
    process.env.KYBERION_TENANT = 'tenant-bravo';
    expect(
      recordHostSessionOpened({
        host: 'claude',
        hostSession: 'sess-t',
        filePaths: [path.join(ROOT, TENANT_RECORD)],
      })
    ).toEqual({ recorded: 0, skipped: 'no_ledger' });
  });
});

describe('shellReadOperands (Codex shell reads)', () => {
  it('finds the operands of read commands through the shell normalizer', () => {
    expect(shellReadOperands(`cat ${RECORDS[0]}`)).toEqual([RECORDS[0]]);
    expect(shellReadOperands(`sed -n 1,40p ${RECORDS[0]} | head -5`)).toEqual([
      '1,40p',
      RECORDS[0],
    ]);
    expect(shellReadOperands(`bash -lc 'nl ${RECORDS[1]}'`)).toContain(RECORDS[1]);
    expect(shellReadOperands(`pnpm kyberion read ${RECORDS[2]}`)).toEqual([RECORDS[2]]);
    expect(shellReadOperands(['bash', '-lc', `tail -n 3 ${RECORDS[0]}`])).toContain(RECORDS[0]);
  });

  it('ignores commands that do not read', () => {
    expect(shellReadOperands(`rm ${RECORDS[0]}`)).toEqual([]);
    expect(shellReadOperands(`echo ${RECORDS[0]}`)).toEqual([]);
    expect(shellReadOperands('cat README.md')).toEqual([]);
    expect(shellReadOperands(42)).toEqual([]);
  });

  it('records a Codex session read once', () => {
    const key = 'codex-thread-1';
    const at = new Date().toISOString();
    const receipt = recordKnowledgeDelivery({
      missionId: `session:${key}`,
      taskId: key,
      recipientKind: HOST_SESSION_RECIPIENT_KIND,
      scope: { ...PUBLIC },
      refs: [{ path: RECORDS[0]!, title: 'Lesson' }],
    })!;
    writeHostSessionLedger(
      {
        version: 1,
        session_key: key,
        host: 'codex',
        scope_key: knowledgeAttributionScopeKey(PUBLIC),
        lane: 'public',
        created_at: at,
        updated_at: at,
        items: [
          {
            ordinal: 1,
            path: RECORDS[0]!,
            title: 'Lesson',
            delivery_id: receipt.refs[0]!.delivery_id!,
            snapshot_sha: '',
            delivered_at: at,
          },
        ],
        prompts: [],
      },
      PUBLIC
    );
    const read = () =>
      recordHostSessionOpened({
        host: 'codex',
        hostSession: 'thread-1',
        filePaths: shellReadOperands(`cat ${RECORDS[0]}`),
        cwd: ROOT,
      });
    expect(read()).toEqual({ recorded: 1 });
    expect(read().recorded).toBe(0);
  });
});

describe('confirmed used (kyberion done --lessons-used)', () => {
  const session = (id: string) => hostLessonSession('claude', id);
  const person = { member_id: 'user:owner', method: 'host_permission_prompt' as const };

  it('parses ordinals and none, and refuses duplicates and other words', () => {
    expect(parseLessonsUsed('1, 3')).toEqual({ kind: 'ordinals', ordinals: [1, 3] });
    expect(parseLessonsUsed('NONE')).toEqual({ kind: 'none' });
    expect(() => parseLessonsUsed('1,1')).toThrow(/duplicate_ordinal/u);
    expect(() => parseLessonsUsed('0')).toThrow(/invalid/u);
    expect(() => parseLessonsUsed('all')).toThrow(LessonsRefusedError);
  });

  it('refuses unknown ordinals, lessons without a delivery receipt, and a missing session', () => {
    seedSession('sess-c', RECORDS);
    expect(() => planHostSessionLessons(session('sess-c'), '4')).toThrow(/unknown_ordinal/u);
    expect(() => planHostSessionLessons(null, '1')).toThrow(/no_session/u);
    expect(() => planHostSessionLessons(session('sess-empty'), '1')).toThrow(/no_lessons/u);
    // A ledger line whose receipt is not in this session's delivery log.
    const ledger = ledgerOf('sess-c');
    ledger.items[2]!.snapshot_sha = 'f'.repeat(64);
    writeHostSessionLedger(ledger, PUBLIC);
    expect(() => planHostSessionLessons(session('sess-c'), '1,3')).toThrow(/not_delivered/u);
  });

  it('records the confirmed lessons as used by the person, once per session', () => {
    seedSession('sess-d', RECORDS);
    const plan = planHostSessionLessons(session('sess-d'), '1,3');
    expect(plan.items.map((item) => item.ordinal)).toEqual([1, 3]);
    expect(plan.digest).toBe(
      lessonsSetDigest(session('sess-d')!, plan.frozen.ledger.scope_key, plan.spec, plan.items)
    );
    expect(applyHostSessionLessons(plan, person)).toEqual({
      recorded: 2,
      status: 'used',
      failed: [],
      unconfirmed: [],
    });
    expect(aggregateEntry(RECORDS[0]!)).toMatchObject({ used_count: 1, confirmed_used_count: 1 });
    expect(aggregateEntry(RECORDS[2]!)).toMatchObject({ used_count: 1, confirmed_used_count: 1 });
    expect(aggregateEntry(RECORDS[1]!)?.used_count ?? 0).toBe(0);
    const receipts = jsonl(path.join(FEEDBACK_DIR, 'knowledge-usage.jsonl'));
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts)
      expect(receipt).toMatchObject({
        evidence: 'explicit_use',
        delivery: { recipientKind: 'host_session', taskId: 'claude-sess-d' },
        confirmed_by: person,
      });
    const ledger = ledgerOf('sess-d');
    expect(ledger.lessons_resolved_at).toBeTruthy();
    expect(ledger.items.map((item) => item.confirmed ?? null)).toEqual(['used', null, 'used']);
    // Repeating the same confirmation is idempotent; a new one is refused.
    expect(applyHostSessionLessons(plan, person).failed).toEqual([]);
    expect(aggregateEntry(RECORDS[0]!)).toMatchObject({ used_count: 1, confirmed_used_count: 1 });
    expect(() => planHostSessionLessons(session('sess-d'), '2')).toThrow(/already_resolved/u);
    // Ordinals stay the session's handles: the card names the same lessons.
    expect(lessonsCardSummary(session('sess-d'), '1')).toBeNull();
  });

  it('records `none` as not used for every lesson shown', () => {
    seedSession('sess-e', RECORDS.slice(0, 2));
    const outcome = applyHostSessionLessons(planHostSessionLessons(session('sess-e'), 'none'), {
      member_id: 'user:owner',
      method: 'terminal',
    });
    expect(outcome).toEqual({ recorded: 2, status: 'not_used', failed: [], unconfirmed: [] });
    expect(aggregateEntry(RECORDS[0]!)).toMatchObject({ used_count: 0, not_used_count: 1 });
    expect(aggregateEntry(RECORDS[1]!)).toMatchObject({ used_count: 0, not_used_count: 1 });
    const receipts = jsonl(path.join(FEEDBACK_DIR, 'knowledge-usage.jsonl'));
    expect(receipts.map((row) => row.evidence)).toEqual(['explicit_not_used', 'explicit_not_used']);
    expect(receipts[0]).toMatchObject({ confirmed_by: { method: 'terminal' } });
  });

  it('records `none` once even when a first attempt could not save the counter', () => {
    seedSession('sess-n', RECORDS.slice(0, 2));
    const plan = planHostSessionLessons(session('sess-n'), 'none');
    io.safeRmSync(USAGE_FILE, { force: true });
    io.safeMkdir(USAGE_FILE, { recursive: true });
    const failed = applyHostSessionLessons(plan, person);
    expect(failed.failed).toHaveLength(2);
    expect(jsonl(path.join(FEEDBACK_DIR, 'knowledge-usage.jsonl'))).toHaveLength(0);
    expect(ledgerOf('sess-n').lessons_resolved_at).toBeUndefined();
    io.safeRmSync(USAGE_FILE, { recursive: true, force: true });
    expect(applyHostSessionLessons(plan, person)).toMatchObject({ recorded: 2, failed: [] });
    expect(applyHostSessionLessons(plan, person)).toMatchObject({ recorded: 2, failed: [] });
    expect(jsonl(path.join(FEEDBACK_DIR, 'knowledge-usage.jsonl'))).toHaveLength(2);
    expect(aggregateEntry(RECORDS[0]!)).toMatchObject({ not_used_count: 1 });
  });

  it('never turns an earlier unconfirmed use into a confirmed one', () => {
    seedSession('sess-u', RECORDS);
    const ledger = ledgerOf('sess-u');
    // An agent's earlier report on lesson 1, without a person.
    recordExplicitKnowledgeUse({
      missionId: 'session:claude-sess-u',
      reportTaskId: 'claude-sess-u',
      scope: PUBLIC,
      delivery: { recipientKind: HOST_SESSION_RECIPIENT_KIND, taskId: 'claude-sess-u' },
      references: [`${RECORDS[0]}@${ledger.items[0]!.snapshot_sha}`],
    });
    const outcome = applyHostSessionLessons(
      planHostSessionLessons(session('sess-u'), '1,2'),
      person
    );
    expect(outcome).toEqual({
      recorded: 1,
      status: 'used',
      failed: [],
      unconfirmed: [`${RECORDS[0]}@${ledger.items[0]!.snapshot_sha}`],
    });
    expect(aggregateEntry(RECORDS[0]!)).toMatchObject({ used_count: 1 });
    expect(aggregateEntry(RECORDS[0]!)?.confirmed_used_count ?? 0).toBe(0);
    expect(aggregateEntry(RECORDS[1]!)).toMatchObject({ used_count: 1, confirmed_used_count: 1 });
    const after = ledgerOf('sess-u');
    expect(after.items.map((item) => item.confirmed ?? null)).toEqual([null, 'used', null]);
    expect(after.lessons_resolved_at).toBeTruthy();
    // The ledger channel and the aggregate agree: one confirmed use.
    const channel = summarizeHostSessionRecall({
      since: new Date(Date.now() - 60_000),
      ledgerDir: knowledgeSessionLedgerDir(PUBLIC),
    });
    expect(channel.confirmed_used).toBe(1);
  });

  it('builds the card line from ledger titles only, with the digest of the set it shows', () => {
    seedSession('sess-f', RECORDS);
    const plan = planHostSessionLessons(session('sess-f'), '1,3');
    expect(lessonsCardSummary(session('sess-f'), '1,3')).toEqual({
      kind: 'used',
      titles: ['Zephyr ledger rotation keeps quorum', 'Lesson 3'],
      digest: plan.digest,
    });
    expect(lessonsCardSummary(session('sess-f'), '3,1')?.digest).not.toBe(plan.digest);
    expect(lessonsCardSummary(session('sess-f'), 'none')).toEqual({
      kind: 'none',
      count: 3,
      digest: planHostSessionLessons(session('sess-f'), 'none').digest,
    });
    expect(lessonsCardSummary(session('sess-f'), '9')).toBeNull();
    expect(lessonsCardSummary(null, '1')).toBeNull();
  });
});

describe('`kyberion now` hint and the health channel', () => {
  it('offers the hint while the lessons are unresolved, read-only', () => {
    seedSession('sess-g', RECORDS);
    const env = { CLAUDE_CODE_SESSION_ID: 'sess-g' };
    expect(hostLessonSessionFromEnv(env)).toEqual({ host: 'claude', sessionKey: 'claude-sess-g' });
    expect(hostLessonSessionFromEnv({ KYBERION_HOST_SESSION: 'devin:abc' })).toEqual({
      host: 'devin',
      sessionKey: 'devin-abc',
    });
    expect(hostLessonSessionFromEnv({ CURSOR_CONVERSATION_ID: 'c1' })).toBeNull();
    const before = JSON.stringify(ledgerOf('sess-g'));
    expect(pendingLessonsHint(env)).toEqual({ count: 3 });
    expect(pendingLessonsHint(env)).toEqual({ count: 3 });
    expect(JSON.stringify(ledgerOf('sess-g'))).toBe(before);
    applyHostSessionLessons(planHostSessionLessons(hostLessonSession('claude', 'sess-g'), '1'), {
      member_id: 'user:owner',
      method: 'terminal',
    });
    expect(pendingLessonsHint(env)).toBeNull();
  });

  it("names a Codex or other session explicitly only from the person's own terminal", () => {
    expect(hostLessonSessionFromEnv({ KYBERION_HOST_SESSION: 'codex:thread-1' })).toEqual({
      host: 'codex',
      sessionKey: 'codex-thread-1',
    });
    expect(hostLessonSessionFromEnv({ KYBERION_HOST_SESSION: 'claude:abc' })).toEqual({
      host: 'claude',
      sessionKey: 'claude-abc',
    });
    // Inside an agent session only the host's own session counts.
    expect(
      hostLessonSessionFromEnv({ CLAUDECODE: '1', KYBERION_HOST_SESSION: 'codex:thread-1' })
    ).toBeNull();
    expect(hostLessonSessionFromEnv({ KYBERION_HOST_SESSION: 'cursor:x' })).toBeNull();
    expect(hostLessonSessionFromEnv({ KYBERION_HOST_SESSION: 'codex:../x' })).toBeNull();
  });

  it('counts opened and confirmed used in the direct-session channel', () => {
    seedSession('sess-h', RECORDS);
    recordHostSessionOpened({
      host: 'claude',
      hostSession: 'sess-h',
      filePaths: [path.join(ROOT, RECORDS[0]!), path.join(ROOT, RECORDS[1]!)],
    });
    applyHostSessionLessons(planHostSessionLessons(hostLessonSession('claude', 'sess-h'), '2'), {
      member_id: 'user:owner',
      method: 'host_permission_prompt',
    });
    const channel = summarizeHostSessionRecall({
      since: new Date(Date.now() - 60_000),
      ledgerDir: knowledgeSessionLedgerDir(PUBLIC),
    });
    expect(channel).toMatchObject({ delivered: 3, opened: 2, confirmed_used: 1 });
  });
});
