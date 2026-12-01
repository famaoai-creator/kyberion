import { expect, it, vi } from 'vitest';
import { auditChain } from './audit-chain.js';
import { admitSandbox, recordSandboxSubstrate } from './sandbox-enforcement.js';

it('audits the sandbox identifier and denies substrates below the workload floor', () => {
  const workload = {
    id: 'trusted_evaluation_probe',
    executionShape: 'task_session',
    risk: 'medium',
  } as const;
  const record = vi.spyOn(auditChain, 'recordDurable').mockImplementation(() => ({}) as never);
  try {
    expect(() => admitSandbox(workload, 'cooperative')).toThrow(/SANDBOX_ENFORCEMENT_DENIED/);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'sandbox:admit',
        operation: expect.any(String),
        result: 'denied',
        metadata: {
          workload: 'trusted_evaluation_probe',
          execution_shape: 'task_session',
          risk: 'medium',
          enforcement: 'cooperative',
          required: ['cooperative', 'process'],
        },
      })
    );
    const id = admitSandbox(workload, 'process');
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: id,
        result: 'allowed',
        metadata: {
          workload: 'trusted_evaluation_probe',
          execution_shape: 'task_session',
          risk: 'medium',
          enforcement: 'process',
          required: ['cooperative', 'process'],
        },
      })
    );
    expect(() => admitSandbox({ ...workload, risk: 'high' }, 'process')).toThrow(
      /requires cooperative and os/
    );
    expect(() =>
      admitSandbox({ ...workload, executionShape: 'browser_session', risk: 'low' }, 'cooperative')
    ).toThrow(/requires process and cooperative/);
  } finally {
    record.mockRestore();
  }
});

it('records a substrate declaration with its own sandbox ID and scope', () => {
  const audit = vi.spyOn(auditChain, 'recordDurable').mockImplementation(() => ({}) as never);
  try {
    const id = recordSandboxSubstrate({
      kind: 'provider-home',
      enforcement: 'cooperative',
      mechanism: 'claude-tenant-home',
      tenantSlug: 'tenant-a',
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: id,
        action: 'sandbox:substrate',
        tenantSlug: 'tenant-a',
        metadata: {
          sandbox_id: id,
          kind: 'provider-home',
          enforcement: 'cooperative',
          mechanism: 'claude-tenant-home',
        },
      })
    );
  } finally {
    audit.mockRestore();
  }
});
