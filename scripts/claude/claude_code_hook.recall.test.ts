import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agent/core/knowledge/host-session-recall', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/knowledge/host-session-recall')>();
  return { ...actual, recallForHostPrompt: vi.fn() };
});
// The governance builder writes audit rows; its content is covered in
// claude-code-hook.test.ts. Here only the adapter's ordering and output.
vi.mock('@agent/core/provider/claude-code-hook', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/provider/claude-code-hook')>();
  return { ...actual, buildUserPromptSubmitContext: vi.fn(() => 'GOVERNANCE') };
});

import { recallForHostPrompt } from '@agent/core/knowledge/host-session-recall';
import { buildUserPromptSubmitContext } from '@agent/core/provider/claude-code-hook';
import { claudeCodeHook } from './claude_code_hook.js';

const PAYLOAD = {
  session_id: 'sess-adapter',
  prompt: 'fix the zephyr ledger rotation quorum failover bug',
  cwd: '/repo',
};

async function runHook(event: string): Promise<string[]> {
  const input = vi
    .spyOn(process.stdin, Symbol.asyncIterator)
    .mockImplementation(async function* (): AsyncGenerator<Buffer, undefined> {
      yield Buffer.from(JSON.stringify(PAYLOAD));
      return undefined;
    });
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await claudeCodeHook([event]);
    return output.mock.calls.map(([chunk]) => String(chunk));
  } finally {
    input.mockRestore();
    output.mockRestore();
  }
}

afterEach(() => {
  vi.mocked(recallForHostPrompt).mockReset();
  vi.mocked(buildUserPromptSubmitContext).mockClear();
});

describe('claude_code_hook UserPromptSubmit memory recall', () => {
  it('recalls first, passes the counts to the governance builder, then appends the text', async () => {
    vi.mocked(recallForHostPrompt).mockResolvedValueOnce({
      text: 'RECALL BLOCK',
      injected: 1,
      considered: 2,
      elapsedMs: 7,
    });
    const writes = await runHook('UserPromptSubmit');
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!).hookSpecificOutput).toEqual({
      hookEventName: 'UserPromptSubmit',
      additionalContext: 'GOVERNANCE\n\nRECALL BLOCK',
    });
    expect(recallForHostPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'claude',
        hostSession: 'sess-adapter',
        prompt: PAYLOAD.prompt,
        startedAt: expect.any(Number),
      })
    );
    expect(buildUserPromptSubmitContext).toHaveBeenCalledWith(PAYLOAD, {
      memoryRecall: { considered: 2, injected: 1, elapsed_ms: 7 },
    });
    expect(vi.mocked(recallForHostPrompt).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(buildUserPromptSubmitContext).mock.invocationCallOrder[0]!
    );
  });

  it('writes the governance context alone when recall injects nothing', async () => {
    vi.mocked(recallForHostPrompt).mockResolvedValueOnce({
      text: null,
      injected: 0,
      considered: 0,
      skipped: 'trivial_prompt',
      elapsedMs: 1,
    });
    const writes = await runHook('UserPromptSubmit');
    expect(JSON.parse(writes[0]!).hookSpecificOutput.additionalContext).toBe('GOVERNANCE');
    expect(buildUserPromptSubmitContext).toHaveBeenCalledWith(PAYLOAD, {
      memoryRecall: { considered: 0, injected: 0, skipped: 'trivial_prompt', elapsed_ms: 1 },
    });
  });

  it('never loses the governance context when recall throws', async () => {
    vi.mocked(recallForHostPrompt).mockRejectedValueOnce(new Error('recall broke'));
    const writes = await runHook('UserPromptSubmit');
    expect(JSON.parse(writes[0]!).hookSpecificOutput.additionalContext).toBe('GOVERNANCE');
    expect(buildUserPromptSubmitContext).toHaveBeenCalledWith(PAYLOAD, {});
  });

  it('does not recall on tool-use events', async () => {
    await runHook('PostToolUse');
    expect(recallForHostPrompt).not.toHaveBeenCalled();
  });
});
