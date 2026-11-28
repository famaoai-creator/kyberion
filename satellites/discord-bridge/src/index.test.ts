import { runWithReplyLocale } from '@agent/core/locale';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from 'discord.js';
import {
  approvalRequestLogicalPath,
  approvalStoreRoots,
  loadApprovalRequest,
} from '@agent/core/governance/approval-store';
import { createSurfaceApprovalRequest } from '@agent/core/surface/channel-surface';
import { resolveOperatorLocale } from '@agent/core/surface/operator-identity';
import { t } from '@agent/core/t';
import type {
  SurfaceConversationMessageInput,
  SurfaceConversationResult,
} from '@agent/core/surface/channel-surface-types';
import { withExecutionContext } from '@agent/core/authority';
import * as pathResolver from '@agent/core/path-resolver';
import { safeReadFile, safeRmSync, safeSymlinkSync, safeWriteFile } from '@agent/core/secure-io';

vi.mock('discord.js', () => ({
  Client: class MockClient {},
  GatewayIntentBits: {},
  Events: {},
}));

const captured = vi.hoisted(() => ({
  conversationInputs: [] as { threadContext?: string; text: string; locale?: string }[],
}));

vi.mock('@agent/core/surface/channel-surface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/surface/channel-surface')>();
  return {
    ...actual,
    runSurfaceMessageConversation: async (input: SurfaceConversationMessageInput) => {
      captured.conversationInputs.push({
        threadContext: input.threadContext,
        text: input.text,
        locale: input.locale,
      });
      return {
        text: 'ok',
        a2uiMessages: [],
        a2aMessages: [],
        delegationResults: [],
        approvalRequests: [],
      } satisfies SurfaceConversationResult;
    },
  };
});

import {
  buildDiscordThreadContextFromEntries,
  handleDiscordInteraction,
  handleDiscordMessage,
  parseDiscordThreadHistoryEntry,
  resolveDiscordThreadHistoryPath,
  type DiscordThreadHistoryEntry,
} from './index.js';

const RUN_ID = `${process.pid}-${Date.now()}`;
const historyChannelId = `dc-m1-${RUN_ID}`;
let approvalId: string | undefined;

afterEach(() => {
  captured.conversationInputs.length = 0;
  withExecutionContext('surface_runtime', () => {
    if (approvalId) {
      safeRmSync(approvalRequestLogicalPath('discord', approvalId), { force: true });
      approvalId = undefined;
    }
    safeRmSync(
      pathResolver.resolve(
        `active/shared/runtime/discord-bridge/thread-history/${historyChannelId}.jsonl`
      ),
      { force: true }
    );
  });
  delete process.env.KYBERION_SURFACE_ALLOWLISTS;
});

afterAll(() => {
  // The test approval store is per Vitest pool: clear the channels this file
  // writes so the next file in the pool does not read them (operations-hygiene-runbook §5).
  withExecutionContext('surface_runtime', () => {
    for (const root of Object.values(approvalStoreRoots())) {
      for (const channel of ['discord']) {
        safeRmSync(pathResolver.rootResolve(`${root}/${channel}`), {
          recursive: true,
          force: true,
        });
      }
    }
  });
});

describe('discord bridge thread context', () => {
  it('uses the shared exit-code convention instead of terminating the host process', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('satellites/discord-bridge/src/index.ts'), {
        encoding: 'utf8',
      })
    );
    expect(source).not.toContain('process.exit(');
    expect(source).toContain(
      "import { defineScript, isDirectScript } from '@agent/core/script-harness'"
    );
    expect(source).toContain("name: 'discord-bridge'");
    expect(source).toContain(
      "await main(['node', 'satellites/discord-bridge/src/index.ts', ...argv])"
    );
    expect(source).not.toContain('args: string[] = process.argv');
    expect(source).not.toContain('main().catch(');
  });

  it('uses localized vocabulary for interaction rejection replies', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('satellites/discord-bridge/src/index.ts'), {
        encoding: 'utf8',
      })
    );
    expect(source).toContain('bridge:operation_not_allowed');
    expect(source).toContain('bridge:operation_unsupported');
    expect(source).not.toContain('この操作は許可されていません。');
    expect(source).not.toContain('未対応の操作です。');
  });

  it('rejects malformed persisted thread history entries', () => {
    expect(parseDiscordThreadHistoryEntry(['invalid'])).toBeNull();
    expect(parseDiscordThreadHistoryEntry({ role: 'system' })).toBeNull();
    expect(
      parseDiscordThreadHistoryEntry({
        role: 'assistant',
        authorLabel: 'discord-surface-agent',
        text: '了解しました',
        messageId: '2',
        threadTs: 'channel-1',
        channelId: 'channel-1',
        receivedAt: '2026-05-15T00:01:00.000Z',
      })
    ).toMatchObject({ role: 'assistant', text: '了解しました' });
  });

  it('rejects a symlinked persisted thread history path before reading it', () => {
    const threadTs = `symlink-${RUN_ID}`;
    const linkedPath = resolveDiscordThreadHistoryPath(threadTs);
    const targetPath = pathResolver.resolve(
      `active/shared/tmp/discord-thread-history-target-${RUN_ID}.jsonl`
    );
    withExecutionContext('surface_runtime', () => {
      safeWriteFile(targetPath, '{"role":"assistant"}\n');
      safeSymlinkSync(targetPath, linkedPath);
      try {
        expect(() => resolveDiscordThreadHistoryPath(threadTs)).toThrow('[RESOURCE_PATH_SYMLINK]');
      } finally {
        safeRmSync(linkedPath, { force: true });
        safeRmSync(targetPath, { force: true });
      }
    });
  });

  it('formats recent user and assistant entries', () => {
    const entries: DiscordThreadHistoryEntry[] = [
      {
        role: 'user',
        authorLabel: 'alice#0001',
        text: '最初の相談',
        messageId: '1',
        threadTs: 'channel-1',
        channelId: 'channel-1',
        receivedAt: '2026-05-15T00:00:00.000Z',
      },
      {
        role: 'assistant',
        authorLabel: 'discord-surface-agent',
        text: '確認しました',
        messageId: '2',
        threadTs: 'channel-1',
        channelId: 'channel-1',
        receivedAt: '2026-05-15T00:01:00.000Z',
      },
    ];

    const context = buildDiscordThreadContextFromEntries(entries);

    const locale = resolveOperatorLocale();
    expect(context).toContain(t('bridge:thread_context', { channel: 'Discord' }, locale));
    expect(context).toContain(
      t('bridge:thread_user', { author: 'alice#0001', text: '最初の相談' }, locale)
    );
    expect(context).toContain(t('bridge:thread_assistant', { text: '確認しました' }, locale));
  });

  it('returns undefined for empty history', () => {
    expect(buildDiscordThreadContextFromEntries([])).toBeUndefined();
  });

  it('never leaks the incoming message into its own fallback thread context', async () => {
    // m1: the fallback path (no gateway history available) re-read the persisted
    // history AFTER the user entry was appended, so the message appeared in its
    // own context and evicted a real prior turn from the window.
    process.env.KYBERION_SURFACE_ALLOWLISTS = JSON.stringify({ discord: ['actor-m1'] });
    const send = (id: string, content: string) =>
      handleDiscordMessage({
        author: { bot: false, id: 'actor-m1', tag: 'alice#0001' },
        content,
        id,
        channelId: historyChannelId,
        createdAt: new Date(`2026-05-15T00:0${id}:00.000Z`),
        // No `channel.messages.fetch` — force the persisted-history fallback.
        channel: {},
        reply: vi.fn().mockResolvedValue(undefined),
      } as unknown as Message);

    await send('1', '最初の相談');
    await send('2', 'それで、どうなりましたか');

    expect(captured.conversationInputs).toHaveLength(2);
    expect(captured.conversationInputs[0].threadContext).toBeUndefined();
    // No explicit turn locale: the orchestrator derives it (user text > scope > operator),
    // and the Japanese input makes the thread context Japanese on every host locale.
    expect(captured.conversationInputs.map((input) => input.locale)).toEqual([
      undefined,
      undefined,
    ]);
    expect(captured.conversationInputs[1].threadContext).toContain(
      t('bridge:thread_user', { author: 'alice#0001', text: '最初の相談' }, 'ja')
    );
    expect(captured.conversationInputs[1].threadContext).not.toContain('それで、どうなりましたか');
  });

  it('routes a Discord button interaction through the shared approval decision API', async () => {
    process.env.KYBERION_SURFACE_ALLOWLISTS = JSON.stringify({ discord: ['actor-42'] });
    const record = createSurfaceApprovalRequest({
      surface: 'discord',
      channel: 'channel-approval',
      threadTs: 'channel-approval',
      correlationId: `discord-bridge-test-${RUN_ID}`,
      requestedBy: 'discord-surface-agent',
      draft: { title: 'Deploy', summary: 'Deploy the reviewed change.' },
    });
    approvalId = record.id;
    const reply = vi.fn().mockResolvedValue(undefined);

    // A button press carries no text, so pin the reply locale instead of
    // inheriting the host's.
    await runWithReplyLocale('ja', () =>
      handleDiscordInteraction({
        isButton: () => true,
        user: { id: 'actor-42' },
        channelId: 'channel-approval',
        customId: `appr:${record.id}:approve`,
        reply,
      })
    );

    expect(reply).toHaveBeenCalledWith({ content: '承認しました: Deploy', ephemeral: true });
    expect(loadApprovalRequest('discord', record.id)).toMatchObject({ status: 'approved' });
  });
});

vi.mock('@agent/core/execution-feedback', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/execution-feedback')>()),
  recordExecutionFeedback: () => {
    throw new Error('Feedback store is outside the bridge fixture');
  },
}));
