import { describe, expect, it, vi } from 'vitest';

vi.mock('@agent/core/knowledge/host-session-lessons', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent/core/knowledge/host-session-lessons')>();
  return { ...actual, recordHostSessionOpened: vi.fn(() => ({ recorded: 1 })) };
});

import { recordHostSessionOpened } from '@agent/core/knowledge/host-session-lessons';
import { recordClaudeKnowledgeRead } from './claude_code_hook.js';

describe('claude_code_hook PostToolUseRead (memory opened)', () => {
  it('hands the read path, session and cwd to the opened recorder', async () => {
    await recordClaudeKnowledgeRead({
      session_id: 'S1',
      cwd: '/repo',
      tool_name: 'Read',
      tool_input: { file_path: 'knowledge/product/a.md' },
    });
    expect(recordHostSessionOpened).toHaveBeenCalledWith({
      host: 'claude',
      hostSession: 'S1',
      filePaths: ['knowledge/product/a.md'],
      cwd: '/repo',
    });
  });

  it('never throws and skips a payload without a file path', async () => {
    vi.mocked(recordHostSessionOpened).mockClear();
    await expect(recordClaudeKnowledgeRead({ tool_input: 'x' })).resolves.toBeUndefined();
    expect(recordHostSessionOpened).not.toHaveBeenCalled();
    vi.mocked(recordHostSessionOpened).mockImplementationOnce(() => {
      throw new Error('ledger unreadable');
    });
    await expect(
      recordClaudeKnowledgeRead({ session_id: 'S1', tool_input: { file_path: 'knowledge/a.md' } })
    ).resolves.toBeUndefined();
  });
});
