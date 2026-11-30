import { AsyncLocalStorage } from 'node:async_hooks';
import type { ScopeEnvelope } from '../scope-envelope.js';
import type { SandboxPolicy } from '../shell/sandbox-policy.js';

interface ExecutionAuthorityContext {
  envelope?: ScopeEnvelope;
  sandboxPolicy?: SandboxPolicy;
  scratchWorkspaceId?: string;
  scratchWorkspacePath?: string;
  hostWritePaths?: readonly string[];
  auditStorePersistence?: true;
}

// Bundled entrypoints and dynamically loaded modules share this context.
const storageKey = Symbol.for('kyberion.execution-authority-context');
const runtime = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<ExecutionAuthorityContext>;
};

export const executionAuthorityContext = (runtime[storageKey] ??=
  new AsyncLocalStorage<ExecutionAuthorityContext>());
