import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runBrowserAgentTask, runDocumentAgentTask, ShellClaudeCliBackend } = vi.hoisted(() => {
  const runBrowserAgentTask = vi.fn();
  const runDocumentAgentTask = vi.fn();
  const ShellClaudeCliBackend = vi.fn(function MockShellClaudeCliBackend(this: any) {
    this.runBrowserAgentTask = runBrowserAgentTask;
    this.runDocumentAgentTask = runDocumentAgentTask;
  });
  return { runBrowserAgentTask, runDocumentAgentTask, ShellClaudeCliBackend };
});

vi.mock('../governance/risky-op-registry.js', () => ({
  RISKY_OPS: {
    CLAUDE_BROWSER_INTERACTIVE: 'claude:browser_interactive',
    CLAUDE_DOCUMENT_GENERATION: 'claude:document_generation',
  },
  requireApprovalForOp: vi.fn(),
}));

const sandbox = vi.hoisted(() => ({ policy: undefined as Record<string, unknown> | undefined }));
const audit = vi.hoisted(() => ({ records: [] as Array<Record<string, unknown>> }));
vi.mock('../shell/sandbox-policy.js', () => ({ getActiveSandboxPolicy: () => sandbox.policy }));
vi.mock('../governance/audit-chain.js', () => ({
  auditChain: { record: (e: Record<string, unknown>) => audit.records.push(e) },
}));

vi.mock('../shell/shell-claude-cli-backend.js', () => ({
  buildClaudeCliOptionsFromEnv: vi.fn(() => ({ bin: 'claude', model: 'opus' })),
  probeShellClaudeCliAvailability: vi.fn(() => ({ available: true })),
  ShellClaudeCliBackend,
}));

import { requireApprovalForOp } from '../governance/risky-op-registry.js';
import {
  documentTaskIsContained,
  runApprovedClaudeBrowserTask,
  runApprovedClaudeDocumentTask,
} from './claude-task-runner.js';
import { ShellClaudeCliBackend } from '../shell/shell-claude-cli-backend.js';

describe('claude-task-runner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sandbox.policy = undefined;
    audit.records = [];
    runBrowserAgentTask.mockResolvedValue('browser-ok');
    runDocumentAgentTask.mockResolvedValue('document-ok');
  });

  it('blocks browser tasks until approval is granted', async () => {
    const gate = vi.mocked(requireApprovalForOp);
    gate.mockReturnValue({
      allowed: false,
      status: 'pending',
      message: 'approval required',
    } as any);

    await expect(
      runApprovedClaudeBrowserTask(
        { instruction: 'Open the page and inspect it', maxTurns: 5 },
        { agentId: 'mission_controller', channel: 'cli' }
      )
    ).rejects.toThrow('approval required');

    expect(ShellClaudeCliBackend).not.toHaveBeenCalled();
    expect(runBrowserAgentTask).not.toHaveBeenCalled();
  });

  it('runs browser tasks after approval', async () => {
    const gate = vi.mocked(requireApprovalForOp);
    gate.mockReturnValue({ allowed: true, status: 'approved' } as any);

    const result = await runApprovedClaudeBrowserTask(
      { instruction: 'Open the page and inspect it', maxTurns: 5 },
      { agentId: 'mission_controller', channel: 'cli', correlationId: 'abc123' }
    );

    expect(result).toBe('browser-ok');
    expect(ShellClaudeCliBackend).toHaveBeenCalledWith({ bin: 'claude', model: 'opus' });
    expect(runBrowserAgentTask).toHaveBeenCalledWith({
      instruction: 'Open the page and inspect it',
      maxTurns: 5,
    });
  });

  it('runs document tasks after approval', async () => {
    const gate = vi.mocked(requireApprovalForOp);
    gate.mockReturnValue({ allowed: true, status: 'approved' } as any);

    const result = await runApprovedClaudeDocumentTask(
      { instruction: 'Generate the report', context: 'use the latest notes', maxTurns: 7 },
      { agentId: 'mission_controller', channel: 'cli' }
    );

    expect(result).toBe('document-ok');
    expect(runDocumentAgentTask).toHaveBeenCalledWith({
      instruction: 'Generate the report',
      context: 'use the latest notes',
      maxTurns: 7,
    });
  });

  it('generates a document without asking inside a contained sandbox, and records why', async () => {
    const gate = vi.mocked(requireApprovalForOp);
    sandbox.policy = { mode: 'workspace-write', networkAccess: false, enforcement: 'full' };

    const result = await runApprovedClaudeDocumentTask(
      { instruction: 'Generate the report' },
      { agentId: 'mission_controller' }
    );

    expect(result).toBe('document-ok');
    expect(gate).not.toHaveBeenCalled();
    expect(audit.records).toEqual([
      expect.objectContaining({
        agentId: 'mission_controller',
        action: 'agent.rationale',
        operation: 'why:document_generation',
      }),
    ]);
  });

  it('keeps the approval when the agent is not contained', () => {
    expect(documentTaskIsContained(undefined)).toBe(false);
    for (const policy of [
      { mode: 'danger-full-access', networkAccess: false, enforcement: 'full' },
      { mode: 'workspace-write', networkAccess: true, enforcement: 'full' },
      { mode: 'workspace-write', networkAccess: false, enforcement: 'partial' },
    ])
      expect(documentTaskIsContained(policy as never)).toBe(false);
    expect(
      documentTaskIsContained({
        mode: 'read-only',
        networkAccess: false,
        enforcement: 'full',
      } as never)
    ).toBe(true);
  });
});
