import { randomUUID } from 'node:crypto';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { pathResolver } from '../path-resolver.js';
import { currentScopeEnvelope } from '../scope-envelope.js';
import { auditChain } from './audit-chain.js';
import { createLogger } from '../logger.js';
import type { ExecutionShape } from '../contracts/execution-shape.js';

const logger = createLogger('sandbox');

export type SandboxEnforcementLevel = 'cooperative' | 'process' | 'os' | 'remote';
type SandboxRisk = 'low' | 'medium' | 'high' | 'critical';

interface SandboxWorkload {
  id: string;
  executionShape: ExecutionShape;
  risk: SandboxRisk;
}

const enforcementPolicy = defineCatalog<{
  minimum: {
    execution_shape: Record<ExecutionShape, SandboxEnforcementLevel>;
    risk: Record<SandboxRisk, SandboxEnforcementLevel>;
  };
}>({
  id: 'sandbox-enforcement-policy',
  path: pathResolver.knowledge('product/governance/sandbox-enforcement-policy.json'),
  schema: pathResolver.knowledge('product/schemas/sandbox-enforcement-policy.schema.json'),
});

export function satisfiesSandboxEnforcement(
  actual: SandboxEnforcementLevel,
  required: SandboxEnforcementLevel
): boolean {
  return (
    actual === required || required === 'cooperative' || (actual === 'os' && required === 'process')
  );
}

export function admitSandbox(
  workload: SandboxWorkload,
  enforcement: SandboxEnforcementLevel,
  unavailable?: 'unsupported_runtime' | 'invalid_workspace'
): string {
  const id = randomUUID();
  const { minimum } = enforcementPolicy.load();
  const required = [minimum.execution_shape[workload.executionShape], minimum.risk[workload.risk]];
  const allowed =
    !unavailable && required.every((level) => satisfiesSandboxEnforcement(enforcement, level));
  const identity = currentScopeEnvelope()?.identity;
  auditChain.recordDurable({
    agentId: identity?.nhi_id ?? 'kyberion',
    action: 'sandbox:admit',
    operation: id,
    result: allowed ? 'allowed' : 'denied',
    ...(identity?.tenant_slug ? { tenantSlug: identity.tenant_slug } : {}),
    metadata: {
      workload: workload.id,
      execution_shape: workload.executionShape,
      risk: workload.risk,
      enforcement,
      required,
      ...(unavailable ? { unavailable } : {}),
    },
  });
  if (!allowed) {
    throw new Error(
      `[SANDBOX_ENFORCEMENT_DENIED] ${workload.id} requires ${required.join(' and ')}; offered ${enforcement}${unavailable ? ` (${unavailable})` : ''}`
    );
  }
  return id;
}

/** Observe a legacy substrate launch without changing its admission behavior. */
export function recordSandboxSubstrate(input: {
  kind: 'child-process' | 'provider-sandbox' | 'provider-home' | 'browser-iframe' | 'in-process';
  enforcement: SandboxEnforcementLevel;
  mechanism: string;
  tenantSlug?: string;
}): string {
  const id = randomUUID();
  const identity = currentScopeEnvelope()?.identity;
  const tenantSlug = input.tenantSlug ?? identity?.tenant_slug;
  try {
    auditChain.recordDurable({
      agentId: identity?.nhi_id ?? 'kyberion',
      action: 'sandbox:substrate',
      operation: id,
      result: 'completed',
      ...(tenantSlug ? { tenantSlug } : {}),
      metadata: {
        sandbox_id: id,
        kind: input.kind,
        enforcement: input.enforcement,
        mechanism: input.mechanism,
      },
    });
  } catch (error) {
    const code = error instanceof Error ? /^\[([A-Z_]+)\]/.exec(error.message)?.[1] : undefined;
    logger.warn(
      `Substrate audit unavailable — ${code ?? 'audit write failed'} | next: inspect audit storage and scope | evidence: ${id}`
    );
  }
  return id;
}

export function auditSandboxAdoption(id: string, result: 'completed' | 'denied'): void {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error('[SANDBOX_ADOPTION_DENIED] Invalid probe Sandbox ID');
  }
  const identity = currentScopeEnvelope()?.identity;
  auditChain.recordDurable({
    agentId: identity?.nhi_id ?? 'kyberion',
    action: 'sandbox:adopt',
    operation: id,
    result,
    ...(identity?.tenant_slug ? { tenantSlug: identity.tenant_slug } : {}),
    metadata: { sandbox_id: id, enforcement: 'process' },
  });
}
