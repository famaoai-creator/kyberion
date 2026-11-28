import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appendDotInboxEntry: vi.fn(),
  recordFeedback: vi.fn(),
  submitFeedback: vi.fn(),
}));
// The wake lane is a durable runtime file — runChannelTurn's emit is asserted
// through the mock instead of leaking rows into the real inbox during tests.
vi.mock('../dot/dot-inbox.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dot/dot-inbox.js')>()),
  appendDotInboxEntry: mocks.appendDotInboxEntry,
}));

vi.mock('../knowledge/execution-feedback.js', async (load) => ({
  ...(await load<typeof import('../knowledge/execution-feedback.js')>()),
  recordExecutionFeedback: mocks.recordFeedback,
  submitExecutionFeedback: mocks.submitFeedback,
}));

import {
  formatChannelTurnText,
  formatChannelThreadContext,
  runChannelTurn,
  type ChannelAdapter,
} from './channel-adapter.js';
import { isSurfaceAsyncChannel } from './channel-surface-types.js';
import { t } from '../localization/t.js';

describe('SurfaceAsyncChannel registry', () => {
  it('accepts manifest channels and rejects unregistered values', () => {
    expect(isSurfaceAsyncChannel('slack')).toBe(true);
    expect(isSurfaceAsyncChannel('terminal')).toBe(true);
    expect(isSurfaceAsyncChannel('unknown-surface')).toBe(false);
  });
});

describe('formatChannelThreadContext', () => {
  it('normalizes recent provider messages while preserving speaker labels', () => {
    expect(
      formatChannelThreadContext('Slack', [
        { role: 'user', authorLabel: 'alice', text: 'Hello' },
        { role: 'assistant', authorLabel: 'bot', text: 'Hi there' },
      ])
    ).toBe('Recent Slack thread context:\nUser (alice): Hello\nAssistant: Hi there');
  });

  it('returns no context for empty or whitespace-only history', () => {
    expect(
      formatChannelThreadContext('Slack', [{ role: 'user', authorLabel: 'alice', text: '   ' }])
    ).toBeUndefined();
  });

  it('renders thread context using the requested operator locale', () => {
    expect(
      formatChannelThreadContext(
        'Slack',
        [
          { role: 'user', authorLabel: 'alice', text: 'こんにちは' },
          { role: 'assistant', authorLabel: 'bot', text: '確認しました' },
        ],
        'ja'
      )
    ).toBe(
      'Slack スレッドの最近の文脈:\nユーザー（alice）: こんにちは\nアシスタント: 確認しました'
    );
  });

  it('uses an explicit locale when projecting a text-only contract', () => {
    const formatted = formatChannelTurnText(
      {
        text: '⟦reply⟧',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
        intentResolution: {
          request_id: 'ir_qps',
          normalized_intent: 'send_message',
          missing_inputs: [],
          resolution_shape: 'task_session',
          outcome_kind: 'service_change',
          authority_level: 'approval_required',
          next_action: {
            kind: 'request_approval',
            label: '⟦approve⟧',
            consequence: '⟦wait⟧',
          },
          rationale: 'approval',
        },
      },
      { locale: 'qps-ploc' }
    );

    expect(formatted).toContain(t('bridge:contract_authority', undefined, 'qps-ploc'));
    expect(formatted).not.toContain('Authority:');
  });
});

describe('runChannelTurn', () => {
  it('does not append contract labels to autonomous replies', () => {
    expect(
      formatChannelTurnText({
        text: '了解しました。',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
        intentResolution: {
          request_id: 'ir_auto',
          normalized_intent: 'answer_question',
          missing_inputs: [],
          resolution_shape: 'direct_answer',
          outcome_kind: 'answer',
          authority_level: 'autonomous',
          next_action: { kind: 'continue', label: 'continue', consequence: 'none' },
          rationale: 'autonomous',
        },
      })
    ).toBe('了解しました。');
  });

  it('can suppress contract labels for spoken delivery', () => {
    expect(
      formatChannelTurnText(
        {
          text: '承認待ちです。',
          a2uiMessages: [],
          a2aMessages: [],
          delegationResults: [],
          approvalRequests: [],
          intentResolution: {
            request_id: 'ir_voice',
            normalized_intent: 'send_message',
            missing_inputs: [],
            resolution_shape: 'task_session',
            outcome_kind: 'service_change',
            authority_level: 'approval_required',
            next_action: {
              kind: 'request_approval',
              label: '承認してください',
              consequence: '実行待ち',
            },
            rationale: 'approval',
          },
        },
        { includeContract: false }
      )
    ).toBe('承認待ちです。');
  });

  it('localizes contract labels to the spoken reply language', () => {
    const formatted = formatChannelTurnText({
      text: '承認が必要です。',
      a2uiMessages: [],
      a2aMessages: [],
      delegationResults: [],
      approvalRequests: [],
      intentResolution: {
        request_id: 'ir_ja',
        normalized_intent: 'send_message',
        missing_inputs: [],
        resolution_shape: 'task_session',
        outcome_kind: 'service_change',
        authority_level: 'approval_required',
        next_action: {
          kind: 'request_approval',
          label: '承認してください',
          consequence: '実行待ち',
        },
        rationale: 'approval',
      },
    });
    expect(formatted).toContain('理解: send_message');
    expect(formatted).toContain('権限: 人間の承認が必要');
    expect(formatted).toContain('結果: サービス変更');
    expect(formatted).not.toContain('approval_required');
    expect(formatted).not.toContain('service_change');
    expect(formatted).not.toContain('Understanding:');
  });

  it('keeps authority and outcome user-facing in English contract text', () => {
    const formatted = formatChannelTurnText({
      text: 'Approval is required.',
      a2uiMessages: [],
      a2aMessages: [],
      delegationResults: [],
      approvalRequests: [],
      intentResolution: {
        request_id: 'ir_en',
        normalized_intent: 'send_message',
        missing_inputs: [],
        resolution_shape: 'task_session',
        outcome_kind: 'service_change',
        authority_level: 'approval_required',
        next_action: {
          kind: 'request_approval',
          label: 'Approve the request',
          consequence: 'Execution remains paused until approval.',
        },
        rationale: 'approval',
      },
    });

    expect(formatted).toContain('Authority: human approval required');
    expect(formatted).toContain('Outcome: service change');
    expect(formatted).not.toContain('approval_required');
    expect(formatted).not.toContain('service_change');
  });

  it('does not duplicate an already rendered Japanese contract', () => {
    const text = ['理解: send_message', '不足入力: なし', '次の操作: 承認してください'].join('\n');
    const result = {
      text,
      a2uiMessages: [],
      a2aMessages: [],
      delegationResults: [],
      approvalRequests: [],
      intentResolution: {
        request_id: 'ir_ja_existing',
        normalized_intent: 'send_message',
        missing_inputs: [],
        resolution_shape: 'task_session' as const,
        outcome_kind: 'service_change',
        authority_level: 'approval_required' as const,
        next_action: {
          kind: 'request_approval' as const,
          label: '承認してください',
          consequence: '実行待ち',
        },
        rationale: 'approval',
      },
    };

    expect(formatChannelTurnText(result)).toBe(text);
  });

  it('does not treat a single Japanese prose label as a rendered contract', () => {
    const formatted = formatChannelTurnText({
      text: '結果: 承認待ちです。',
      a2uiMessages: [],
      a2aMessages: [],
      delegationResults: [],
      approvalRequests: [],
      intentResolution: {
        request_id: 'ir_ja_prose',
        normalized_intent: 'send_message',
        missing_inputs: [],
        resolution_shape: 'task_session',
        outcome_kind: 'service_change',
        authority_level: 'approval_required',
        next_action: {
          kind: 'request_approval',
          label: '承認してください',
          consequence: '実行待ち',
        },
        rationale: 'approval',
      },
    });

    expect(formatted).toContain('理解: send_message');
    expect(formatted).toContain('結果: 承認待ちです。');
  });

  it('keeps thread context, typing, conversation, delivery, and cleanup ordered', async () => {
    const calls: string[] = [];
    const adapter: ChannelAdapter = {
      channel: 'telegram',
      actorId: 'operator-1',
      threadContext: () => {
        calls.push('thread');
        return 'previous';
      },
      typing: () => {
        calls.push('typing:start');
        return { stop: () => calls.push('typing:stop') };
      },
      send: (message) => calls.push(`send:${message.text}`),
    };
    const result = await runChannelTurn(
      adapter,
      { text: 'hello', channel: 'c', threadTs: 't' },
      (input) => {
        calls.push(`conversation:${input.threadContext}:${input.actorId}`);
        return {
          text: 'reply',
          a2uiMessages: [],
          a2aMessages: [],
          delegationResults: [],
          approvalRequests: [],
        };
      }
    );

    expect(result.text).toBe('reply');
    expect(calls).toEqual([
      'thread',
      'typing:start',
      'conversation:previous:operator-1',
      'send:reply',
      'typing:stop',
    ]);
  });

  it('emits a dot-inbox wake row before the conversation on wake channels', async () => {
    mocks.appendDotInboxEntry.mockClear();
    const adapter: ChannelAdapter = {
      channel: 'slack',
      actorId: 'operator-9',
      send: () => undefined,
    };
    await runChannelTurn(
      adapter,
      {
        text: 'ping',
        channel: 'C123',
        threadTs: 'ts-1',
        scope: { tier: 'confidential', tenant_slug: 'acme' },
      },
      () => ({
        text: 'ok',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
      })
    );
    expect(mocks.appendDotInboxEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'slack',
        source: 'channel-turn',
        scope: { tier: 'confidential', tenant_slug: 'acme' },
        text: 'ping',
        payload: { channel: 'C123', thread_ts: 'ts-1', actor_id: 'operator-9' },
      })
    );
  });

  it('turn succeeds even when the inbox append throws', async () => {
    mocks.appendDotInboxEntry.mockClear();
    mocks.appendDotInboxEntry.mockImplementationOnce(() => {
      throw new Error('lane full');
    });
    const result = await runChannelTurn(
      { channel: 'slack', actorId: 'op', send: () => undefined },
      { text: 'ping', channel: 'c', threadTs: 't' },
      () => ({
        text: 'ok',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
      })
    );
    expect(result.text).toBe('ok');
  });

  it('stops typing even when conversation fails', async () => {
    const calls: string[] = [];
    await expect(
      runChannelTurn(
        {
          channel: 'discord',
          actorId: 'operator-1',
          typing: () => ({ stop: () => calls.push('stop') }),
          send: () => undefined,
        },
        { text: 'hello', channel: 'c', threadTs: 't' },
        () => Promise.reject(new Error('failed'))
      )
    ).rejects.toThrow('failed');
    expect(calls).toEqual(['stop']);
  });

  it('never starts typing when thread context resolution fails', async () => {
    // M3g-ii: iMessage arms its "処理中です" note inside typing.start, so a
    // thread-context failure must leave no armed timer behind.
    const calls: string[] = [];
    await expect(
      runChannelTurn(
        {
          channel: 'imessage',
          actorId: 'operator-1',
          threadContext: () => {
            throw new Error('history unavailable');
          },
          typing: () => {
            calls.push('typing:start');
            return { stop: () => calls.push('typing:stop') };
          },
          send: () => calls.push('send'),
        },
        { text: 'hello', channel: 'c', threadTs: 't' },
        () => {
          calls.push('conversation');
          return {
            text: 'reply',
            a2uiMessages: [],
            a2aMessages: [],
            delegationResults: [],
            approvalRequests: [],
          };
        }
      )
    ).rejects.toThrow('history unavailable');
    expect(calls).toEqual([]);
  });

  it('keeps typing alive until a bridge has posted its post-turn envelopes', async () => {
    // M3g-iii: shouldSend withholds delivery exactly on the proposal/approval
    // paths, so stopping typing before afterTurn would clear the indicator
    // while the operator-visible work is still pending.
    const calls: string[] = [];
    await runChannelTurn(
      {
        channel: 'slack',
        actorId: 'operator-1',
        typing: () => {
          calls.push('typing:start');
          return { stop: () => calls.push('typing:stop') };
        },
        shouldSend: ({ result }) => !result.missionProposals?.length,
        send: (message) => calls.push(`send:${message.text}`),
      },
      { text: 'make it a mission', channel: 'c', threadTs: 't' },
      () => ({
        text: 'proposal',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
        missionProposals: [{ mission_id: 'm1' } as never],
      }),
      {
        afterTurn: (result) => {
          calls.push(`afterTurn:${result.text}`);
        },
      }
    );

    expect(calls).toEqual(['typing:start', 'afterTurn:proposal', 'typing:stop']);
  });

  it('stops typing when a post-turn envelope send fails', async () => {
    const calls: string[] = [];
    await expect(
      runChannelTurn(
        {
          channel: 'telegram',
          actorId: 'operator-1',
          typing: () => ({ stop: () => calls.push('typing:stop') }),
          send: () => calls.push('send'),
        },
        { text: 'hello', channel: 'c', threadTs: 't' },
        () => ({
          text: 'reply',
          a2uiMessages: [],
          a2aMessages: [],
          delegationResults: [],
          approvalRequests: [],
        }),
        {
          afterTurn: () => {
            throw new Error('envelope post failed');
          },
        }
      )
    ).rejects.toThrow('envelope post failed');
    expect(calls).toEqual(['send', 'typing:stop']);
  });

  it('lets a bridge defer delivery for proposal and approval envelopes', async () => {
    const sent: string[] = [];
    await runChannelTurn(
      {
        channel: 'slack',
        actorId: 'operator-1',
        shouldSend: ({ result }) => !result.missionProposals?.length,
        send: (message) => sent.push(message.text),
      },
      { text: 'make it a mission', channel: 'c', threadTs: 't' },
      () => ({
        text: 'proposal',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
        missionProposals: [{ mission_id: 'm1' } as never],
      })
    );
    expect(sent).toEqual([]);
  });

  it('surfaces approval next action and consequence on text-only channels', async () => {
    const sent: string[] = [];
    const result = await runChannelTurn(
      {
        channel: 'slack',
        actorId: 'operator-1',
        send: (message) => sent.push(message.text),
      },
      { text: 'send it', channel: 'c', threadTs: 't' },
      () => ({
        text: 'The plan is ready.',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
        intentResolution: {
          request_id: 'ir_12345678',
          normalized_intent: 'send_message',
          missing_inputs: [],
          resolution_shape: 'task_session',
          outcome_kind: 'service_change',
          authority_level: 'approval_required',
          next_action: {
            kind: 'request_approval',
            label: 'Approve this plan to continue.',
            consequence: 'The action waits for approval.',
          },
          rationale: 'approval is required',
        },
      })
    );

    expect(sent[0]).toContain('Understanding: send_message');
    expect(sent[0]).toContain('Missing input: none');
    expect(sent[0]).toContain('Next action: Approve this plan to continue.');
    expect(sent[0]).toContain('Authority: human approval required');
    expect(sent[0]).toContain('Consequence: The action waits for approval.');
    expect(sent[0]).toContain('Outcome: service change');
    expect(sent[0]).not.toContain('service_change');
    expect(result.text).toBe(sent[0]);
  });
});

it('binds a shared chat rating to the original sender and thread before recording it', async () => {
  const replyId = '3ed71e20-c4d4-4cae-b905-0dab2bf78ce2';
  const send = vi.fn();
  const adapter = { channel: 'slack' as const, actorId: 'alice', send };
  const input = { text: 'Question', channel: 'room', threadTs: 'thread', locale: 'en' as const };
  const conversation = vi.fn(() => ({
    text: 'Reply',
    a2uiMessages: [],
    a2aMessages: [],
    delegationResults: [],
    approvalRequests: [],
  }));
  mocks.recordFeedback.mockReturnValueOnce({ feedback_id: replyId });
  await runChannelTurn(adapter, input, conversation);
  expect(send.mock.calls[0]?.[0].text).toContain(`feedback satisfied ${replyId}`);
  const receipt = { ...mocks.recordFeedback.mock.lastCall?.[0], feedback_id: replyId };
  const persisted = vi.fn();
  mocks.submitFeedback.mockImplementation((feedback, _review, check) => {
    check([receipt]);
    persisted(feedback);
  });
  const rating = { ...input, text: `feedback satisfied ${replyId}` };
  await runChannelTurn({ ...adapter, actorId: 'bob' }, rating, conversation);
  await runChannelTurn(adapter, { ...rating, threadTs: 'other-thread' }, conversation);
  expect(persisted).not.toHaveBeenCalled();
  await runChannelTurn(adapter, rating, conversation);
  expect(persisted).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: 'satisfied', correlation_id: replyId })
  );
  expect(conversation).toHaveBeenCalledTimes(1);
});
