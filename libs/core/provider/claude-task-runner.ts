import { requireApprovalForOp, RISKY_OPS } from '../governance/risky-op-registry.js';
import { auditChain } from '../governance/audit-chain.js';
import { RATIONALE_AUDIT_ACTION } from '../governance/operator-account.js';
import { getActiveSandboxPolicy, type SandboxPolicy } from '../shell/sandbox-policy.js';
import {
  buildClaudeCliOptionsFromEnv,
  probeShellClaudeCliAvailability,
  ShellClaudeCliBackend,
  type BrowserAgentTaskInput,
  type DocumentAgentTaskInput,
  type ShellClaudeCliBackendOptions,
} from '../shell/shell-claude-cli-backend.js';

export interface ClaudeTaskRunnerContext {
  agentId: string;
  channel?: string;
  correlationId?: string;
  payload?: Record<string, unknown>;
  draft?: {
    title: string;
    summary: string;
    severity?: 'low' | 'medium' | 'high';
  };
  backend?: ShellClaudeCliBackend;
  backendOptions?: ShellClaudeCliBackendOptions;
}

function resolveBackend(context: ClaudeTaskRunnerContext): ShellClaudeCliBackend {
  if (context.backend) return context.backend;

  const mergedOptions: ShellClaudeCliBackendOptions = {
    ...buildClaudeCliOptionsFromEnv(),
    ...(context.backendOptions || {}),
  };
  const availability = probeShellClaudeCliAvailability(process.env, {
    bin: mergedOptions.bin,
    timeoutMs: mergedOptions.timeoutMs,
  });
  if (!availability.available) {
    throw new Error(
      `[CLAUDE_TASK_RUNNER] Claude CLI unavailable: ${availability.reason ?? 'failed health check'}`
    );
  }

  return new ShellClaudeCliBackend(mergedOptions);
}

function enforceClaudeTaskApproval(
  opId: string,
  input: unknown,
  context: ClaudeTaskRunnerContext
): void {
  const payload =
    input && typeof input === 'object' ? (input as Record<string, unknown>) : { value: input };
  const approval = requireApprovalForOp({
    opId,
    agentId: context.agentId,
    channel: context.channel ?? 'system',
    correlationId: context.correlationId,
    payload: context.payload ?? payload,
    draft: context.draft ?? {
      title: `Claude approval required: ${opId}`,
      summary: `Agent ${context.agentId} requests approval for ${opId}.`,
      severity: 'high',
    },
  });

  if (!approval.allowed) {
    throw new Error(approval.message ?? `Approval required for ${opId}`);
  }
}

export async function runApprovedClaudeBrowserTask(
  input: BrowserAgentTaskInput,
  context: ClaudeTaskRunnerContext
): Promise<string> {
  enforceClaudeTaskApproval(RISKY_OPS.CLAUDE_BROWSER_INTERACTIVE, input, context);
  return resolveBackend(context).runBrowserAgentTask(input);
}

/**
 * Safe mode for document generation (harness accountability kernel, approval
 * inventory step 3). A document task runs a separate Claude CLI agent; it is
 * reversible only when that agent is contained — a fully enforced sandbox
 * that confines writes to the workspace (or allows none) and has no network.
 * Then no per-run approval is asked; the run is recorded as a rationale the
 * operator sees in `kyberion explain`. Without such a sandbox the agent runs
 * unrestricted, so the approval stays.
 */
export function documentTaskIsContained(
  policy: SandboxPolicy | undefined = getActiveSandboxPolicy()
): boolean {
  return (
    !!policy &&
    policy.enforcement === 'full' &&
    (policy.mode === 'read-only' || policy.mode === 'workspace-write') &&
    policy.networkAccess === false
  );
}

export async function runApprovedClaudeDocumentTask(
  input: DocumentAgentTaskInput,
  context: ClaudeTaskRunnerContext
): Promise<string> {
  const policy = getActiveSandboxPolicy();
  if (documentTaskIsContained(policy)) {
    auditChain.record({
      agentId: context.agentId,
      action: RATIONALE_AUDIT_ACTION,
      operation: 'why:document_generation',
      result: 'completed',
      metadata: {
        reason: `Generated a document without asking: the agent ran in a ${policy!.mode} sandbox with no network, so the result stays local and can be discarded.`,
        op_id: RISKY_OPS.CLAUDE_DOCUMENT_GENERATION,
      },
    });
  } else {
    enforceClaudeTaskApproval(RISKY_OPS.CLAUDE_DOCUMENT_GENERATION, input, context);
  }
  return resolveBackend(context).runDocumentAgentTask(input);
}
