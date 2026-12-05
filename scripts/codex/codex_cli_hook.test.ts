import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agent/core/knowledge/host-session-recall', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/knowledge/host-session-recall')>();
  return { ...actual, recallForHostPrompt: vi.fn(actual.recallForHostPrompt) };
});

vi.mock('@agent/core/knowledge/host-session-lessons', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent/core/knowledge/host-session-lessons')>();
  return { ...actual, recordHostSessionOpened: vi.fn(() => ({ recorded: 1 })) };
});

vi.mock('@agent/core/provider/co-session-hook', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/provider/co-session-hook')>();
  return { ...actual, coSessionHookDrain: vi.fn(actual.coSessionHookDrain) };
});

import { recallForHostPrompt } from '@agent/core/knowledge/host-session-recall';
import { coSessionHookDrain } from '@agent/core/provider/co-session-hook';
import { recordHostSessionOpened } from '@agent/core/knowledge/host-session-lessons';
import {
  acquireCoSessionLease,
  clearCoSessionNamespace,
  clearCoSessionStore,
  createCoSessionHandoff,
  getCoSessionLease,
  listCoSessionHandoffs,
  listCoSessionPresence,
  setCoSessionNamespace,
  startCoSession,
} from '@agent/core/co-session';
import type { PendingHandoffDigest } from '@agent/core/provider/co-session-hook';
import { handleCodexHookEvent } from './codex_cli_hook.js';

beforeEach(() => {
  setCoSessionNamespace(`codex-hook-test-${process.pid}`);
  clearCoSessionStore();
});
afterEach(() => {
  clearCoSessionStore();
  clearCoSessionNamespace();
});

describe('Codex co-session hooks', () => {
  it('stays silent with no active session or stable CLI identity', async () => {
    expect(await handleCodexHookEvent('SessionStart', { session_id: 'a' })).toBeUndefined();
    startCoSession({ goal: 'shared checkout', provider: 'claude', session_id: 'cos-codex' });
    for (const session_id of [undefined, 1, {}, '']) {
      expect(await handleCodexHookEvent('UserPromptSubmit', { session_id })).toBeUndefined();
    }
  });

  it('joins with stable identity and injects only newly received handoffs at safe points', async () => {
    startCoSession({ goal: 'shared checkout', provider: 'claude', session_id: 'cos-codex' });
    const payload = { session_id: 'thread-a' };
    expect(await handleCodexHookEvent('SessionStart', payload)).toContain('codex-thread-a');
    expect(listCoSessionPresence().some((p) => p.participant_id === 'codex-thread-a')).toBe(true);
    const handoff = createCoSessionHandoff({
      kind: 'review.request',
      from_provider: 'claude',
      to_provider: 'codex',
      body: 'Review this',
      subject: 'one review',
    });
    const output = JSON.parse((await handleCodexHookEvent('PostToolUse', payload))!);
    expect(output.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(output.hookSpecificOutput.additionalContext).toContain(handoff.handoff_id);
    for (let i = 0; i < 5; i++) {
      expect(await handleCodexHookEvent('PostToolUse', payload)).toBeUndefined();
      expect(await handleCodexHookEvent('UserPromptSubmit', payload)).toBeUndefined();
    }
    expect(listCoSessionHandoffs(undefined, { pendingOnly: true })).toHaveLength(1);
    // Another instance of the same CLI still receives the provider broadcast.
    expect(await handleCodexHookEvent('UserPromptSubmit', { session_id: 'thread-b' })).toContain(
      handoff.handoff_id
    );
  });

  it('does not echo own messages or receive another participant request', async () => {
    startCoSession({ goal: 'x', provider: 'claude', session_id: 'cos-codex' });
    createCoSessionHandoff({
      kind: 'notification.publish',
      from_provider: 'codex',
      from_participant_id: 'codex-a',
      body: 'self',
    });
    createCoSessionHandoff({
      kind: 'review.request',
      from_provider: 'claude',
      to_provider: 'codex',
      to_participant_id: 'codex-b',
      body: 'other instance',
    });
    expect(await handleCodexHookEvent('UserPromptSubmit', { session_id: 'a' })).toBeUndefined();
  });

  it('does not lose overflow when receipt batches are bounded', async () => {
    startCoSession({ goal: 'x', provider: 'claude', session_id: 'cos-codex' });
    const ids = Array.from(
      { length: 12 },
      (_, i) =>
        createCoSessionHandoff({
          kind: 'review.request',
          from_provider: 'claude',
          to_provider: 'codex',
          subject: `review ${i}`,
          body: 'x',
        }).handoff_id
    );
    const first = (await handleCodexHookEvent('UserPromptSubmit', { session_id: 'a' }))!;
    const second = (await handleCodexHookEvent('PostToolUse', { session_id: 'a' }))!;
    for (const id of ids) expect(Number(first.includes(id)) + Number(second.includes(id))).toBe(1);
    expect(await handleCodexHookEvent('PostToolUse', { session_id: 'a' })).toBeUndefined();
  });

  it('keeps Stop inert and releases leases only on SessionEnd', async () => {
    startCoSession({ goal: 'x', provider: 'claude', session_id: 'cos-codex' });
    acquireCoSessionLease({
      provider: 'codex',
      participant_id: 'codex-a',
      path: 'scripts/codex/codex_cli_hook.ts',
    });
    for (const stop_hook_active of [false, true])
      expect(
        await handleCodexHookEvent('Stop', { session_id: 'a', stop_hook_active })
      ).toBeUndefined();
    expect(getCoSessionLease(undefined, 'scripts/codex/codex_cli_hook.ts').lease?.status).toBe(
      'active'
    );
    expect(await handleCodexHookEvent('SessionEnd', { session_id: 'a' })).toBeUndefined();
    expect(getCoSessionLease(undefined, 'scripts/codex/codex_cli_hook.ts').lease?.status).toBe(
      'released'
    );
  });
});

describe('Codex prompt-time memory recall', () => {
  afterEach(() => vi.mocked(recallForHostPrompt).mockClear());

  it('does nothing without a session id', async () => {
    for (const session_id of [undefined, '', 3])
      expect(
        await handleCodexHookEvent('UserPromptSubmit', {
          session_id,
          prompt: 'fix the zephyr ledger rotation quorum failover bug',
        })
      ).toBeUndefined();
    expect(recallForHostPrompt).not.toHaveBeenCalled();
  });

  it('appends recall text to UserPromptSubmit with the codex host and session', async () => {
    vi.mocked(recallForHostPrompt).mockResolvedValueOnce({
      text: 'RECALL BLOCK',
      injected: 1,
      considered: 2,
      elapsedMs: 5,
    });
    const output = await handleCodexHookEvent(
      'UserPromptSubmit',
      { session_id: 'thread-r', prompt: 'fix the zephyr ledger rotation quorum failover bug' },
      { startedAt: 42 }
    );
    expect(JSON.parse(output!).hookSpecificOutput).toEqual({
      hookEventName: 'UserPromptSubmit',
      additionalContext: 'RECALL BLOCK',
    });
    expect(recallForHostPrompt).toHaveBeenCalledWith({
      host: 'codex',
      hostSession: 'thread-r',
      prompt: 'fix the zephyr ledger rotation quorum failover bug',
      startedAt: 42,
    });
  });

  it('keeps recall when the co-session drain fails, and co-session when recall throws', async () => {
    vi.mocked(coSessionHookDrain).mockImplementationOnce(() => {
      throw new Error('co-session store broke');
    });
    vi.mocked(recallForHostPrompt).mockResolvedValueOnce({
      text: 'RECALL AFTER DRAIN FAILURE',
      injected: 1,
      considered: 1,
      elapsedMs: 3,
    });
    const output = await handleCodexHookEvent('UserPromptSubmit', {
      session_id: 'thread-t',
      prompt: 'fix the zephyr ledger rotation quorum failover bug',
    });
    expect(JSON.parse(output!).hookSpecificOutput.additionalContext).toBe(
      'RECALL AFTER DRAIN FAILURE'
    );

    // Recall throws: the pending-handoff block from co-session still arrives.
    vi.mocked(coSessionHookDrain).mockReturnValueOnce({
      session_id: 'cos-codex',
      participant_id: 'codex-thread-t',
      handoffs: [
        {
          handoff_id: 'HO-KEEP-1',
          kind: 'review.request',
          from_provider: 'claude',
          subject: 'kept despite recall failure',
        } as unknown as PendingHandoffDigest['handoffs'][number],
      ],
    });
    vi.mocked(recallForHostPrompt).mockRejectedValueOnce(new Error('recall broke'));
    const kept = await handleCodexHookEvent('UserPromptSubmit', {
      session_id: 'thread-t',
      prompt: 'fix the zephyr ledger rotation quorum failover bug',
    });
    const context = JSON.parse(kept!).hookSpecificOutput.additionalContext as string;
    expect(context).toContain('HO-KEEP-1');
    expect(context).toContain('kept despite recall failure');
    expect(recallForHostPrompt).toHaveBeenCalledTimes(2);
  });

  it('never recalls on other events and stays silent when recall skips', async () => {
    vi.mocked(recallForHostPrompt).mockResolvedValueOnce({
      text: null,
      injected: 0,
      considered: 0,
      skipped: 'trivial_prompt',
      elapsedMs: 0,
    });
    expect(
      await handleCodexHookEvent('UserPromptSubmit', { session_id: 'thread-s', prompt: 'ok' })
    ).toBeUndefined();
    expect(
      await handleCodexHookEvent('PostToolUse', { session_id: 'thread-s', prompt: 'x' })
    ).toBeUndefined();
    expect(recallForHostPrompt).toHaveBeenCalledTimes(1);
  });
});

describe('Codex shell reads of recalled lessons (opened)', () => {
  const record = 'knowledge/product/evolution/wisdom/generated/mem-ZEPHYR.md';
  beforeEach(() => vi.mocked(recordHostSessionOpened).mockClear());

  it('marks a delivered record opened when a read command names it', async () => {
    await handleCodexHookEvent('PostToolUse', {
      session_id: 'thread-r',
      cwd: '/repo',
      tool_input: { command: `sed -n 1,40p ${record} | head -5` },
    });
    expect(recordHostSessionOpened).toHaveBeenCalledWith({
      host: 'codex',
      hostSession: 'thread-r',
      filePaths: ['1,40p', record],
      cwd: '/repo',
    });
  });

  it('ignores commands that do not read and events other than PostToolUse', async () => {
    await handleCodexHookEvent('PostToolUse', {
      session_id: 'thread-r',
      tool_input: { command: `rm ${record}` },
    });
    await handleCodexHookEvent('PostToolUse', {
      session_id: 'thread-r',
      tool_input: { command: 'cat README.md' },
    });
    vi.mocked(recallForHostPrompt).mockResolvedValueOnce({
      text: null,
      injected: 0,
      considered: 0,
      skipped: 'trivial_prompt',
      elapsedMs: 0,
    });
    await handleCodexHookEvent('UserPromptSubmit', {
      session_id: 'thread-r',
      prompt: `cat ${record}`,
      tool_input: { command: `cat ${record}` },
    });
    expect(recordHostSessionOpened).not.toHaveBeenCalled();
  });
});
