/**
 * MSN-MEMORY-REACH B2: `done … --lessons-used` end to end through the real
 * dialog ticket — the PreToolUse hook's card records the ticket with the digest of the
 * lesson set it showed, and the CLI claims it and records lessons only when
 * its own plan has the same digest. Only the audit chain's storage is held in
 * memory; finding, claiming and recording run for real.
 */
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chain = vi.hoisted(() => ({ entries: [] as Array<Record<string, unknown>> }));
vi.mock('@agent/core/governance/audit-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/governance/audit-chain')>();
  return {
    ...actual,
    auditChain: {
      ...actual.auditChain,
      record: (input: Record<string, unknown>) => {
        const entry = {
          ...input,
          id: `audit-${chain.entries.length + 1}`,
          timestamp: new Date().toISOString(),
        };
        chain.entries.push(entry);
        return entry;
      },
      loadAll: () => chain.entries,
    },
  };
});

import * as io from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import {
  loadKnowledgeUsageAggregate,
  recordKnowledgeDelivery,
} from '@agent/core/knowledge/knowledge-feedback-loop';
import {
  HOST_SESSION_RECIPIENT_KIND,
  readHostSessionLedger,
  writeHostSessionLedger,
  type HostSessionLedger,
} from '@agent/core/knowledge/host-session-recall';
import { evaluatePreToolUseShellDeny } from '@agent/core/claude-code-hook';
import { ACCEPTANCE_HOST_PROMPT_USED_ACTION } from '@agent/core/governance/approval-host-prompt';
import { runDoneCommand } from './cli-acceptance.js';

const TMP = pathResolver.sharedTmp(`cli-acceptance-lessons-ticket-${process.pid}`);
const ENV_KEYS = [
  'KYBERION_KNOWLEDGE_DELIVERY_DIR',
  'KYBERION_KNOWLEDGE_USAGE_PATH',
  'KYBERION_KNOWLEDGE_FEEDBACK_DIR',
  'KYBERION_TENANT',
  'KYBERION_SCOPE_ENV_PATH',
  'MISSION_ID',
] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const RECORDS = [
  'knowledge/product/evolution/wisdom/generated/mem-TICKET-ONE.md',
  'knowledge/product/evolution/wisdom/generated/mem-TICKET-TWO.md',
  'knowledge/product/evolution/wisdom/generated/mem-TICKET-THREE.md',
  'knowledge/product/evolution/wisdom/generated/mem-TICKET-FOUR.md',
];
const KEY = 'claude-S1';
const COMMAND = 'pnpm kyberion done ok --mission MSN-A --decided-by user:owner --lessons-used 1,3';
const ARGV = ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', '1,3'];
const AGENT_ENV = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv;
/** The PreToolUse hook on the agent's Bash call: records the ticket, returns the card. */
function hookAsks(): { reason: string; command: string } {
  const out = evaluatePreToolUseShellDeny({
    session_id: 'S1',
    tool_name: 'Bash',
    tool_input: { command: COMMAND },
  });
  return {
    reason: String(out?.hookSpecificOutput.permissionDecisionReason ?? ''),
    command: String(
      (out?.hookSpecificOutput as { updatedInput?: { command?: string } } | undefined)?.updatedInput
        ?.command ?? ''
    ),
  };
}

beforeEach(() => {
  chain.entries = [];
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = path.join(TMP, 'delivery');
  process.env.KYBERION_KNOWLEDGE_USAGE_PATH = path.join(TMP, 'usage', 'usage.json');
  process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = path.join(TMP, 'feedback');
  if (io.safeExistsSync(TMP)) io.safeRmSync(TMP, { recursive: true, force: true });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterAll(() => {
  if (io.safeExistsSync(TMP)) io.safeRmSync(TMP, { recursive: true, force: true });
});

/** Delivers every record to the session the way recall does; the ledger lists the first `shown`. */
function seedSession(shown: number): HostSessionLedger {
  const at = new Date().toISOString();
  const items = RECORDS.map((documentPath, index) => {
    const receipt = recordKnowledgeDelivery({
      missionId: `session:${KEY}`,
      taskId: KEY,
      recipientKind: HOST_SESSION_RECIPIENT_KIND,
      scope: { tier: 'public' },
      refs: [{ path: documentPath, title: `Lesson ${index + 1}` }],
    })!;
    return {
      ordinal: index + 1,
      path: documentPath,
      title: `Lesson ${index + 1}`,
      delivery_id: receipt.refs[0]!.delivery_id!,
      snapshot_sha: '',
      delivered_at: at,
    };
  });
  const ledger: HostSessionLedger = {
    version: 1,
    session_key: KEY,
    host: 'claude',
    scope_key: JSON.stringify(['public', '', '', '', '', '', '']),
    lane: 'public',
    created_at: at,
    updated_at: at,
    items: items.slice(0, shown),
    prompts: [],
  };
  writeHostSessionLedger(ledger, { tier: 'public' });
  return { ...ledger, items };
}

const recorded = async () => ({
  verdict: 'accepted',
  at: 'x',
  recorded_by: 'agent',
  source: 'human',
});
const claims = () =>
  chain.entries.filter((entry) => entry.action === ACCEPTANCE_HOST_PROMPT_USED_ACTION);
const confirmed = (documentPath: string) =>
  loadKnowledgeUsageAggregate({ tier: 'public' }).find(
    (entry) => entry.document_path === documentPath
  )?.confirmed_used_count ?? 0;

describe('done --lessons-used through the real dialog ticket', () => {
  it('records the lessons the card showed: digest → claim → lessons', async () => {
    seedSession(3);
    const asked = hookAsks();
    expect(asked.reason).toContain('Lesson 1; Lesson 3');
    // The titles stay in the dialog: the command the audit chain records carries none.
    expect(asked.command).toContain(COMMAND);
    expect(asked.command).not.toMatch(/Lesson [13]/u);
    const record = vi.fn(recorded);
    const out: string[] = [];
    await runDoneCommand(ARGV, (text) => out.push(text), {
      locale: 'en',
      env: AGENT_ENV,
      record: record as never,
    });
    expect(record).toHaveBeenCalledTimes(1);
    expect(claims()).toHaveLength(1);
    expect(out[0]).toContain('Confirmed by the person: 2 past lesson(s) helped.');
    expect([confirmed(RECORDS[0]!), confirmed(RECORDS[1]!), confirmed(RECORDS[2]!)]).toEqual([
      1, 0, 1,
    ]);
    expect(readHostSessionLedger(KEY, { tier: 'public' })?.lessons_resolved_at).toBeTruthy();
  });

  it('refuses the whole command, leaving the ticket unclaimed, when the card showed another set', async () => {
    const full = seedSession(3);
    hookAsks();
    // After the dialog, lesson 3 names another delivered record.
    writeHostSessionLedger(
      { ...full, items: [full.items[0]!, full.items[1]!, { ...full.items[3]!, ordinal: 3 }] },
      { tier: 'public' }
    );
    const record = vi.fn(recorded);
    await expect(
      runDoneCommand(ARGV, () => {}, { env: AGENT_ENV, record: record as never })
    ).rejects.toThrow(/LESSONS_USED_REFUSED.*did not show this exact set.*showed another set/su);
    expect(record).not.toHaveBeenCalled();
    expect(claims()).toHaveLength(0);
    expect(RECORDS.map(confirmed)).toEqual([0, 0, 0, 0]);
  });

  it('refuses the whole command when the card could not show lessons (Allow on it confirms none)', async () => {
    // No ledger when the dialog was shown: the card says lessons cannot be confirmed there.
    expect(hookAsks().reason).toContain('Past lessons cannot be confirmed here');
    seedSession(3);
    const record = vi.fn(recorded);
    await expect(
      runDoneCommand(ARGV, () => {}, { env: AGENT_ENV, record: record as never })
    ).rejects.toThrow(/LESSONS_USED_REFUSED.*showed no lessons/su);
    expect(record).not.toHaveBeenCalled();
    expect(claims()).toHaveLength(0);
    expect(RECORDS.map(confirmed)).toEqual([0, 0, 0, 0]);
  });
});
