import * as path from 'node:path';
import { executionAuthorityContext } from '../foundation/execution-authority-context.js';
import { auditChain } from '../governance/audit-chain.js';
import { isPathInside } from '../path-resolver.js';
import { currentScopeEnvelope, getMintedEnvelope } from '../scope-envelope.js';
import { assertSafeRepositoryPath, safeLstat, safeReadFile } from '../secure-io.js';
import type { ScopeContext } from '../foundation/scope-context-validation.js';
import { releaseWorkspace, withLiveScratchWorkspace } from './workspace-ledger.js';

/**
 * Promotion buffers one file for the scoped artifact store. Rendered media
 * routinely exceeds the generic 100 MB read limit, so promotion sets its own.
 */
export const SCRATCH_PROMOTION_MAX_SIZE_MB = 1024;

function requirePromotionEnvelope() {
  const envelope = currentScopeEnvelope();
  if (
    !envelope ||
    getMintedEnvelope(envelope.mint_ref) !== envelope ||
    envelope.identity.tier !== envelope.policy.write_tier ||
    (!envelope.identity.mission_id && envelope.identity.tenant_slug)
  ) {
    throw new Error('[SCRATCH_PROMOTION_DENIED] A minted same-tier scope envelope is required');
  }
  return envelope;
}

function runScratchBoundary<T>(workspaceId: string, operation: () => T): T {
  const context = executionAuthorityContext.getStore();
  if (context?.scratchWorkspaceId && context.scratchWorkspaceId !== workspaceId) {
    throw new Error('[SCRATCH_PROMOTION_DENIED] Source must match the active scratch workspace');
  }
  return executionAuthorityContext.run(
    { ...context, scratchWorkspaceId: undefined, scratchWorkspacePath: undefined },
    operation
  );
}

/** Mark work from a registered scratch workspace for the scoped artifact guard. */
export function withScratchWorkspace<T>(workspaceId: string, work: () => T): T {
  const { identity } = requirePromotionEnvelope();
  const context = executionAuthorityContext.getStore();
  if (context?.scratchWorkspaceId && context.scratchWorkspaceId !== workspaceId) {
    throw new Error('[SCRATCH_PROMOTION_DENIED] Cannot switch the active scratch workspace');
  }
  const scratchWorkspacePath = runScratchBoundary(workspaceId, () =>
    withLiveScratchWorkspace(workspaceId, identity, (workspace) => workspace.path)
  );
  return executionAuthorityContext.run(
    { ...context, scratchWorkspaceId: workspaceId, scratchWorkspacePath },
    work
  );
}

function auditScratchOperation(
  workspaceId: string,
  action: 'publish' | 'discard',
  result: 'allowed' | 'completed' | 'denied',
  identity: ReturnType<typeof requirePromotionEnvelope>['identity']
): void {
  auditChain.recordDurable({
    agentId: identity.nhi_id ?? 'kyberion',
    action: `sandbox:${action}`,
    operation: workspaceId,
    result,
    ...(identity.tenant_slug ? { tenantSlug: identity.tenant_slug } : {}),
    metadata: { sandbox_id: workspaceId, enforcement: 'cooperative' },
  });
}

/** Publish exactly one file from a live, owned scratch workspace. */
export function withPromotedScratchFile<T>(
  workspaceId: string,
  source: string,
  write: (content: Buffer, identity: ScopeContext) => T
) {
  const { identity } = requirePromotionEnvelope();
  const result = runScratchBoundary(workspaceId, () =>
    withLiveScratchWorkspace(workspaceId, identity, (workspace) => {
      const file = path.resolve(workspace.path, source);
      if (path.isAbsolute(source) || !isPathInside(workspace.path, file)) {
        auditScratchOperation(workspaceId, 'publish', 'denied', identity);
        throw new Error('[SCRATCH_PROMOTION_DENIED] Source must stay inside the scratch workspace');
      }
      assertSafeRepositoryPath(file);
      if (!safeLstat(file).isFile())
        throw new Error('[SCRATCH_PROMOTION_DENIED] Source must be a regular file');
      const content = safeReadFile(file, {
        encoding: null,
        maxSizeMB: SCRATCH_PROMOTION_MAX_SIZE_MB,
        label: 'scratch promotion source',
      });
      auditScratchOperation(workspaceId, 'publish', 'allowed', identity);
      try {
        return write(content as Buffer, identity);
      } catch (error) {
        auditScratchOperation(workspaceId, 'publish', 'denied', identity);
        throw error;
      }
    })
  );
  auditScratchOperation(workspaceId, 'publish', 'completed', identity);
  return result;
}

/** Make a live, owned workspace eligible for normal ledger reclamation. */
export function discardScratchWorkspace(workspaceId: string): void {
  const { identity } = requirePromotionEnvelope();
  runScratchBoundary(workspaceId, () => {
    withLiveScratchWorkspace(workspaceId, identity, () =>
      auditScratchOperation(workspaceId, 'discard', 'allowed', identity)
    );
    releaseWorkspace(workspaceId, undefined, { scratchOwner: identity });
    auditScratchOperation(workspaceId, 'discard', 'completed', identity);
  });
}
