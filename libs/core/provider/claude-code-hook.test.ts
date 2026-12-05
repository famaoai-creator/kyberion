import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../tier-guard.js', () => ({
  detectTier: (p: string) =>
    p.includes('knowledge/personal')
      ? 'personal'
      : p.includes('knowledge/confidential')
        ? 'confidential'
        : 'public',
  validateWritePermission: (p: string) =>
    p.includes('knowledge/personal')
      ? { allowed: false, reason: 'persona not authorized for personal tier' }
      : { allowed: true },
}));

const recordSpy = vi.fn((entry: any) => ({ id: 'AUD-TEST-1', ...entry }));
vi.mock('../governance/audit-chain.js', () => ({
  auditChain: { record: (e: any) => recordSpy(e) },
}));
// The marker-cleared cases below simulate a real hook process; the nudge
// counter writes through secure-io and would land in live state — mock it out
// like the audit chain so nothing resolves outside the test sandbox.
vi.mock('./session-length-nudge.js', () => ({
  recordSessionPromptForNudge: () => null,
  recordSessionToolEventForNudge: () => undefined,
}));
// The approval card the hook shows is built from the approval store; the
// ticket itself is covered in approval-decision-prompt.test.ts.
vi.mock('./approval-decision-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./approval-decision-prompt.js')>();
  return {
    ...actual,
    prepareApprovalHostPrompt: (
      d: { decision: string; requestId: string },
      host: { session: string }
    ) => ({
      reason: `CARD ${d.decision} ${d.requestId} session=${host.session}`,
      title: `TITLE ${d.requestId}`,
      comment: `# CARD ${d.requestId}`,
    }),
  };
});
vi.mock('./acceptance-decision-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acceptance-decision-prompt.js')>();
  return {
    ...actual,
    prepareAcceptanceHostPrompt: (s: { command: string }, host: { session: string }) => ({
      reason: `ACCEPT ${s.command} session=${host.session}`,
      title: `TITLE ${s.command}`,
      comment: `# ACCEPT ${s.command}`,
    }),
  };
});
// Conversational acceptance capture is covered in acceptance-candidate-capture.test.ts;
// here only the hook wiring (host session, best-effort, context line) is checked.
const captureSpy = vi.fn((..._args: unknown[]): string | null => null);
vi.mock('./acceptance-candidate-capture.js', () => ({
  captureAcceptanceCandidate: (...args: unknown[]) => captureSpy(...args),
}));
vi.mock('../shell/shell-command-policy.js', () => ({
  evaluateShellCommandPolicy: (command: string) =>
    command.startsWith('pdftotext')
      ? {
          verdict: 'deny',
          command,
          executable: 'pdftotext',
          args: [],
          matchedRuleId: 'document-hand-extraction',
          reason:
            'Reading office / PDF files by hand is blocked — use `pnpm kyberion read <file>`.',
        }
      : command.includes('pnpm install')
        ? {
            verdict: 'require_approval',
            command,
            executable: 'pnpm',
            args: ['install'],
            reason: 'Shell command requires approval under Kyberion governance.',
          }
        : command.startsWith('malformed-decision')
          ? {
              verdict: '',
              command,
              executable: 'malformed-decision',
              args: [],
              reason: 'Simulated malformed evaluator output.',
            }
          : {
              verdict: 'allow',
              command,
              executable: 'ls',
              args: [],
              reason: 'Allowed by shell command policy.',
            },
}));

import { isPolicyDecisionEnvelope } from '../governance/policy-decision.js';
import {
  clearCoSessionNamespace,
  clearCoSessionStore,
  setCoSessionNamespace,
} from '../workforce/co-session.js';
import {
  buildPostCompactionContext,
  buildSessionEndContext,
  buildSessionStartContext,
  buildStopContext,
  buildUserPromptSubmitContext,
  evaluatePreToolUse,
  evaluatePreToolUseShellDeny,
  recordPostToolUse,
  recordPreToolUseDenial,
  resolveHookHostProvider,
} from './claude-code-hook.js';
import { ALL_TEST_RUN_MARKER_ENV_KEYS } from '../foundation/env.js';
import { isSessionHookAuditRow } from './session-hook-provenance.js';

// Hermeticity: the co-session bridge joins/drains/releases against the real
// store — keep every case in a throwaway namespace. Devin host markers are
// also neutralized so tests see the `claude` host unless they opt in.
const HOST_ENV_KEYS = ['DEVIN_PROJECT_DIR', 'CHISEL_SESSION_DB', 'AI_AGENT'] as const;
let savedHostEnv: Record<(typeof HOST_ENV_KEYS)[number], string | undefined>;
beforeEach(() => {
  setCoSessionNamespace(`claude-hook-test-${process.pid}`);
  clearCoSessionStore();
  savedHostEnv = Object.fromEntries(
    HOST_ENV_KEYS.map((k) => [k, process.env[k]])
  ) as typeof savedHostEnv;
  for (const k of HOST_ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  clearCoSessionStore();
  clearCoSessionNamespace();
  for (const k of HOST_ENV_KEYS) {
    if (savedHostEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedHostEnv[k];
  }
});

describe('claude-code-hook — PreToolUse tier-guard', () => {
  it('policy-gates Bash commands', () => {
    const out = evaluatePreToolUse({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(out.hookSpecificOutput.permissionDecision).toBe('allow');

    const denied = evaluatePreToolUse({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm install' },
    });
    expect(denied.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(denied.hookSpecificOutput.permissionDecisionReason).toContain('approval');
  });

  it('deny-only Bash gate blocks hand-rolled document extraction and stays silent otherwise', () => {
    const denied = evaluatePreToolUseShellDeny({
      tool_name: 'Bash',
      tool_input: { command: 'pdftotext -layout active/shared/tmp/job/final.pdf -' },
    });
    expect(denied?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(denied?.hookSpecificOutput.permissionDecisionReason).toContain('pnpm kyberion read');
    // Not allowlisted, but not denied either: defer to Claude Code's own prompts.
    expect(
      evaluatePreToolUseShellDeny({ tool_name: 'Bash', tool_input: { command: 'pnpm install' } })
    ).toBeNull();
    expect(
      evaluatePreToolUseShellDeny({ tool_name: 'Write', tool_input: { file_path: 'a.ts' } })
    ).toBeNull();
  });

  it('asks the person in the host dialog before an approval decision runs', () => {
    const out = evaluatePreToolUseShellDeny({
      tool_name: 'Bash',
      session_id: 'sess-1',
      tool_input: { command: 'pnpm -s kyberion approvals --approve 1f6f5104-cab9' },
    });
    expect(out?.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(out?.hookSpecificOutput.permissionDecisionReason).toBe(
      'CARD approve 1f6f5104-cab9 session=sess-1'
    );
    expect(out?.hookSpecificOutput.updatedInput).toEqual({
      command: '# CARD 1f6f5104-cab9\npnpm -s kyberion approvals --approve 1f6f5104-cab9',
      description: 'TITLE 1f6f5104-cab9',
    });
  });

  it('asks the person before a verdict names them, not before a relayed one', () => {
    const command = 'pnpm kyberion done ok --decided-by user:owner';
    const out = evaluatePreToolUseShellDeny({
      tool_name: 'Bash',
      session_id: 'sess-1',
      tool_input: { command },
    });
    expect(out?.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(out?.hookSpecificOutput.permissionDecisionReason).toBe('ACCEPT done session=sess-1');
    expect(out?.hookSpecificOutput.updatedInput).toEqual({
      command: `# ACCEPT done\n${command}`,
      description: 'TITLE done',
    });
    expect(
      evaluatePreToolUseShellDeny({
        tool_name: 'Bash',
        tool_input: { command: 'pnpm kyberion done ok' },
      })
    ).toBeNull();
  });

  it('rewrites devin exec input without description and binds the namespaced session in env', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    const out = evaluatePreToolUseShellDeny({
      tool_name: 'exec',
      session_id: 'striped-nephew',
      tool_input: { command: 'pnpm kyberion approvals --approve 1f6f5104-cab9', timeout: 5000 },
    });
    expect(out?.hookSpecificOutput.permissionDecision).toBe('ask');
    // The ticket is recorded against the namespaced devin session, so a slug
    // can never collide with a Claude Code session id.
    expect(out?.hookSpecificOutput.permissionDecisionReason).toBe(
      'CARD approve 1f6f5104-cab9 session=devin:striped-nephew'
    );
    // Devin's exec input has no description field — merging one fails tool
    // validation before the command runs — so the session binding travels in
    // env instead, and the card stays in the command's comment lines.
    expect(out?.hookSpecificOutput.updatedInput).toEqual({
      command: '# CARD 1f6f5104-cab9\npnpm kyberion approvals --approve 1f6f5104-cab9',
      timeout: 5000,
      env: { KYBERION_HOST_SESSION: 'devin:striped-nephew' },
    });
    expect(out?.hookSpecificOutput.updatedInput).not.toHaveProperty('description');
    // No top-level decision: Devin has no 'ask' verdict, so its own permission
    // prompt flow decides — forced by the project ask rules in .devin/config.json.
    expect(out?.decision).toBeUndefined();
  });

  it('allows writes to ordinary source paths (public tier — not gated)', () => {
    const out = evaluatePreToolUse({
      tool_name: 'Write',
      tool_input: { file_path: 'libs/core/foo.ts' },
    });
    expect(out.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('denies writes into a protected knowledge tier, surfacing the tier + reason', () => {
    const out = evaluatePreToolUse({
      tool_name: 'Edit',
      tool_input: { file_path: 'knowledge/personal/secret.md' },
    });
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('personal tier');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('not authorized');
  });
});

describe('claude-code-hook — PreToolUse denial audit', () => {
  const denials = () =>
    recordSpy.mock.calls.map((c) => c[0]).filter((e) => e.action === 'claude_code_tool_denied');
  beforeEach(() => recordSpy.mockClear());

  it('records a shell-policy deny with rule id and no command text', () => {
    const cmd = 'pdftotext -layout knowledge/confidential/acme/secret.pdf -';
    evaluatePreToolUseShellDeny({ tool_name: 'Bash', tool_input: { command: cmd } });
    expect(denials()).toHaveLength(1);
    const row = denials()[0];
    expect(row).toMatchObject({
      agentId: 'claude-code',
      action: 'claude_code_tool_denied',
      operation: 'Bash',
      result: 'denied',
      metadata: {
        tool: 'Bash',
        reason_category: 'shell_policy',
        rule_id: 'document-hand-extraction',
      },
    });
    expect(JSON.stringify(row)).not.toContain('pdftotext');
    expect(JSON.stringify(row)).not.toContain('confidential');
    const envelope = row.metadata.policy_decision;
    expect(isPolicyDecisionEnvelope(envelope)).toBe(true);
    expect(envelope).toMatchObject({
      policy_id: 'shell-command-policy',
      raw_verdict: 'deny',
      verdict: 'deny',
      matched_rule_id: 'document-hand-extraction',
    });
    // Contract: no reason text and no subject in the hook audit record.
    expect(envelope).not.toHaveProperty('reason');
    expect(envelope).not.toHaveProperty('subject');
  });

  it('records a strict-gate shell deny but nothing for allowed commands', () => {
    evaluatePreToolUse({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(denials()).toHaveLength(0);
    evaluatePreToolUse({ tool_name: 'Bash', tool_input: { command: 'pnpm install' } });
    expect(denials()).toHaveLength(1);
    expect(denials()[0].metadata.reason_category).toBe('shell_policy');
    expect(JSON.stringify(denials()[0])).not.toContain('pnpm install');
    const envelope = denials()[0].metadata.policy_decision;
    expect(isPolicyDecisionEnvelope(envelope)).toBe(true);
    expect(envelope).toMatchObject({
      policy_id: 'shell-command-policy',
      raw_verdict: 'require_approval',
      verdict: 'require_approval',
    });
  });

  it('degrades to a legacy envelope-less denial record on malformed evaluator output', () => {
    evaluatePreToolUse({ tool_name: 'Bash', tool_input: { command: 'malformed-decision x' } });
    expect(denials()).toHaveLength(1);
    const row = denials()[0];
    expect(row.metadata.reason_category).toBe('shell_policy');
    expect('policy_decision' in row.metadata).toBe(false);
    expect(JSON.stringify(row)).not.toContain('malformed-decision');
  });

  it('records a tier-guard deny with the tier only, never the protected path', () => {
    evaluatePreToolUse({
      tool_name: 'Write',
      tool_input: { file_path: 'knowledge/personal/secret.md', content: 'TOP-SECRET' },
    });
    expect(denials()).toHaveLength(1);
    expect(denials()[0].metadata).toEqual({
      tool: 'Write',
      reason_category: 'tier_guard',
      tier: 'personal',
    });
    expect(JSON.stringify(denials()[0])).not.toMatch(/secret\.md|TOP-SECRET/);
  });

  it('keeps the deny when the audit append throws', () => {
    recordSpy.mockImplementationOnce(() => {
      throw new Error('audit down');
    });
    const out = evaluatePreToolUse({
      tool_name: 'Edit',
      tool_input: { file_path: 'knowledge/personal/secret.md' },
    });
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(recordPreToolUseDenial({ tool_name: 'Bash' }, { category: 'hook_error' })).toBe(true);
  });
});

describe('claude-code-hook — PostToolUse audit', () => {
  it('records Write into the audit chain with tier metadata', () => {
    recordSpy.mockClear();
    const res = recordPostToolUse({
      tool_name: 'Write',
      tool_input: { file_path: 'knowledge/public/x.md' },
      cwd: '/repo',
    });
    expect(res.recorded).toBe(true);
    expect(res.entryId).toBe('AUD-TEST-1');
    const entry = recordSpy.mock.calls[0][0];
    expect(entry).toMatchObject({ agentId: 'claude-code', operation: 'Write' });
    expect(entry.metadata).toMatchObject({ file_path: 'knowledge/public/x.md', tier: 'public' });
  });

  it('records Bash with a truncated command', () => {
    recordSpy.mockClear();
    const res = recordPostToolUse({ tool_name: 'Bash', tool_input: { command: 'pnpm test' } });
    expect(res.recorded).toBe(true);
    expect(recordSpy.mock.calls[0][0].metadata.command).toBe('pnpm test');
  });

  it('does not audit untracked tools', () => {
    recordSpy.mockClear();
    const res = recordPostToolUse({ tool_name: 'Read', tool_input: { file_path: 'x' } });
    expect(res.recorded).toBe(false);
    expect(recordSpy).not.toHaveBeenCalled();
  });
});

describe('claude-code-hook — session-hook provenance stamp', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stamps rows a hook process records for a host session (leak-guard attribution)', () => {
    // A real hook process runs outside Vitest. Only store-free paths run while
    // VITEST is cleared (the audit chain is mocked; the UserPromptSubmit path
    // also drains the co-session store, which would then resolve to live state).
    for (const key of ALL_TEST_RUN_MARKER_ENV_KEYS) vi.stubEnv(key, '');
    recordSpy.mockClear();
    recordPostToolUse({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 'sess-1' });
    buildStopContext({ reason: 'done', session_id: 'sess-1' });
    vi.unstubAllEnvs();
    const rows = recordSpy.mock.calls.map((call) => call[0]);
    expect(rows.map((row) => [row.action, row.metadata.session_hook])).toEqual([
      ['claude_code_tool', { host: 'claude', event: 'PostToolUse', session_id: 'sess-1' }],
      ['claude_code_stop', { host: 'claude', event: 'Stop', session_id: 'sess-1' }],
    ]);
    expect(rows.every((row) => isSessionHookAuditRow(row))).toBe(true);
  });

  it('never stamps from a Vitest process or without a host session id', () => {
    recordSpy.mockClear();
    recordPostToolUse({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 'sess-1' });
    for (const key of ALL_TEST_RUN_MARKER_ENV_KEYS) vi.stubEnv(key, '');
    recordPostToolUse({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    for (const [row] of recordSpy.mock.calls) {
      expect(row.metadata).not.toHaveProperty('session_hook');
      expect(isSessionHookAuditRow(row)).toBe(false);
    }
  });
});

describe('claude-code-hook — SessionStart', () => {
  it('mentions tier-guard, audit, and the lifecycle commands', () => {
    const ctx = buildSessionStartContext();
    expect(ctx).toContain('tier-guard');
    expect(ctx).toContain('audit chain');
    expect(ctx).toContain('/ky-baseline');
  });
});

describe('claude-code-hook — UserPromptSubmit and Stop', () => {
  it('summarizes the prompt and suggests the next Kyberion step', () => {
    const ctx = buildUserPromptSubmitContext({
      prompt: 'Presentation deck for a proposal. Please validate the slides and open a mission.',
      cwd: '/repo',
    });

    expect(ctx).toContain('Prompt summary');
    expect(ctx).toContain('presentation preference profile');
    expect(ctx).toContain('mission');
  });

  it('keeps a stated condition or verdict as an unconfirmed candidate and says so', () => {
    captureSpy.mockClear();
    captureSpy.mockReturnValueOnce('AUD-CAND-1');
    const ctx = buildUserPromptSubmitContext({ prompt: 'OK', session_id: 'sess-9', cwd: '/repo' });
    expect(captureSpy).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'OK', hostSession: 'sess-9', host: 'claude' }),
      expect.anything()
    );
    expect(ctx).toContain('unconfirmed candidate AUD-CAND-1');
    expect(ctx).toContain('pnpm kyberion now');
  });

  it('uses the Devin host-session key, and says nothing when no candidate was kept', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    captureSpy.mockClear();
    const ctx = buildUserPromptSubmitContext({ prompt: 'OK', session_id: 'd1', cwd: '/repo' });
    delete process.env.DEVIN_PROJECT_DIR;
    expect(captureSpy).toHaveBeenCalledWith(
      expect.objectContaining({ hostSession: 'devin:d1', host: 'devin' }),
      expect.anything()
    );
    expect(ctx).not.toContain('unconfirmed candidate');
  });

  it('records the memory recall counts in the prompt audit row, never the recall text', () => {
    recordSpy.mockClear();
    const ctx = buildUserPromptSubmitContext(
      { prompt: 'fix the zephyr ledger', session_id: 'sess-9', cwd: '/repo' },
      { memoryRecall: { considered: 8, injected: 2, elapsed_ms: 120 } }
    );
    const row = recordSpy.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.action === 'claude_code_user_prompt');
    expect(row?.metadata.memory_recall).toEqual({ considered: 8, injected: 2, elapsed_ms: 120 });
    expect(ctx).not.toContain('Possibly relevant lessons');

    recordSpy.mockClear();
    buildUserPromptSubmitContext({ prompt: 'ok', session_id: 'sess-9', cwd: '/repo' });
    const plain = recordSpy.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.action === 'claude_code_user_prompt');
    expect(plain?.metadata).not.toHaveProperty('memory_recall');
  });

  it('never fails the prompt when capture throws', () => {
    captureSpy.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(() =>
      buildUserPromptSubmitContext({ prompt: 'OK', session_id: 'sess-9', cwd: '/repo' })
    ).not.toThrow();
  });

  it('records stop events without instructions that resume the turn', () => {
    const ctx = buildStopContext({
      reason: 'Stopping after the first draft and validation pass.',
      cwd: '/repo',
    });

    expect(ctx).toBe('');
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'claude_code_stop' }));
  });

  it('ignores recursive Stop invocations', () => {
    recordSpy.mockClear();
    expect(buildStopContext({ stop_hook_active: true })).toBe('');
    expect(recordSpy).not.toHaveBeenCalled();
  });
});

describe('claude-code-hook — host provider detection', () => {
  // The file-level beforeEach already clears the Devin env markers.
  it('defaults to claude when no Devin env markers are present', () => {
    expect(resolveHookHostProvider()).toBe('claude');
  });

  it('detects devin via DEVIN_PROJECT_DIR injected into hook processes', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    expect(resolveHookHostProvider()).toBe('devin');
  });

  it('detects devin via the AI_AGENT / CHISEL_SESSION_DB process env markers', () => {
    process.env.AI_AGENT = 'devin_3000-11-92_agent';
    expect(resolveHookHostProvider()).toBe('devin');
    delete process.env.AI_AGENT;
    process.env.CHISEL_SESSION_DB = '/tmp/sessions.db';
    expect(resolveHookHostProvider()).toBe('devin');
  });
});

describe('claude-code-hook — Devin tool aliasing and output shape', () => {
  it('gates Devin tool names through the same policy (exec → Bash, write → Write)', () => {
    const denied = evaluatePreToolUseShellDeny({
      tool_name: 'exec',
      tool_input: { command: 'pdftotext -layout active/shared/tmp/job/final.pdf -' },
    });
    expect(denied?.hookSpecificOutput.permissionDecision).toBe('deny');

    const tierDenied = evaluatePreToolUse({
      tool_name: 'write',
      tool_input: { file_path: 'knowledge/personal/secret.md' },
    });
    expect(tierDenied.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('records Devin exec/edit as their canonical tools in the audit chain', () => {
    recordSpy.mockClear();
    const res = recordPostToolUse({ tool_name: 'exec', tool_input: { command: 'pnpm test' } });
    expect(res.recorded).toBe(true);
    expect(recordSpy.mock.calls[0][0]).toMatchObject({ operation: 'Bash' });
    expect(recordPostToolUse({ tool_name: 'read', tool_input: {} }).recorded).toBe(false);
  });

  it('extracts apply_patch targets from patch text so patches cannot bypass the tier gate', () => {
    const denied = evaluatePreToolUse({
      tool_name: 'apply_patch',
      tool_input: {
        patch:
          '*** Begin Patch\n*** Update File: knowledge/personal/secret.md\n@@ -1 +1 @@\n*** End Patch',
      },
    });
    expect(denied.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(denied.hookSpecificOutput.permissionDecisionReason).toContain('personal tier');

    const diffDenied = evaluatePreToolUse({
      tool_name: 'apply_patch',
      tool_input: { patch: '--- a/libs/x.ts\n+++ b/knowledge/personal/y.md\n' },
    });
    expect(diffDenied.hookSpecificOutput.permissionDecision).toBe('deny');

    const allowed = evaluatePreToolUse({
      tool_name: 'apply_patch',
      tool_input: { patch: '*** Begin Patch\n*** Update File: libs/core/foo.ts\n*** End Patch' },
    });
    expect(allowed.hookSpecificOutput.permissionDecision).toBe('allow');
  });

  it('audits write_to_process under its own name without capturing payload text', () => {
    recordSpy.mockClear();
    const res = recordPostToolUse({
      tool_name: 'write_to_process',
      tool_input: { shell_id: 's1', text_input: 'super-secret-input' },
    });
    expect(res.recorded).toBe(true);
    const entry = recordSpy.mock.calls[0][0];
    expect(entry).toMatchObject({ operation: 'write_to_process' });
    expect(entry.metadata).toMatchObject({ shell_id: 's1', input_kind: 'text' });
    expect(JSON.stringify(entry)).not.toContain('super-secret-input');
  });

  it('re-injects a governance reminder and re-joins presence on PostCompaction', () => {
    const ctx = buildPostCompactionContext({ session_id: 'compact-1' });
    expect(ctx).toContain('remains active after compaction');
    expect(ctx).toContain('/ky-review');
  });

  it('emits top-level decision/reason for Devin denies but not under Claude', () => {
    const claudeOut = evaluatePreToolUseShellDeny({
      tool_name: 'Bash',
      tool_input: { command: 'pdftotext x.pdf -' },
    });
    expect(claudeOut?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(claudeOut?.decision).toBeUndefined();

    process.env.DEVIN_PROJECT_DIR = '/repo';
    const devinOut = evaluatePreToolUseShellDeny({
      tool_name: 'exec',
      tool_input: { command: 'pdftotext x.pdf -' },
    });
    expect(devinOut?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(devinOut?.decision).toBe('block');
    expect(devinOut?.reason).toContain('pnpm kyberion read');
  });
});

describe('claude-code-hook — SessionEnd', () => {
  // The release path itself (coSessionHookEnd → leaveCoSession) is covered in
  // co-session-hook.test.ts; the mocked tier-guard here keeps secure-io writes
  // fail-closed, so only the store-free properties are asserted.
  it('Stop no longer touches co-session leases', () => {
    const ctx = buildStopContext({ reason: 'turn done', session_id: 's7' });
    expect(ctx).toBe('');
    expect(ctx).not.toContain('co-session');
  });

  it('is silent when nothing was leased', () => {
    expect(buildSessionEndContext({ session_id: 'nobody' })).toBe('');
  });
});
