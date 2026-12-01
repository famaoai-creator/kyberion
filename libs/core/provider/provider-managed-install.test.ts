/**
 * Managed third-party provider installs: declarations are approval-bound
 * (installation-owner human decision, hash-bound, single-use), can never
 * shadow a shipped provider id, overlay the egress policy as transport
 * facts only — contract claims stay with the custody attestation path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../daemon/ops-alert.js', () => ({ sendOpsAlert: vi.fn() }));

import { withExecutionContext } from '../authority.js';
import { auditChain } from '../governance/audit-chain.js';
import {
  approvalEventLogicalPath,
  approvalRequestLogicalPath,
  computeApprovalPresentedDigest,
  decideApprovalRequest,
  loadApprovalRequest,
} from '../governance/approval-store.js';
import { pathResolver } from '../path-resolver.js';
import { safeRmSync } from '../secure-io.js';
import { readJsonIfPresent, writeJson } from '../foundation/json.js';
import { evaluateProviderEgress, loadProviderEgressPolicy } from './provider-egress-gate.js';
import {
  installManagedProvider,
  MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
  managedProviderInstallRequestCommand,
  requestManagedProviderInstallApproval,
  type InstallManagedProviderInput,
} from './provider-managed-install-governance.js';
import {
  MANAGED_PROVIDER_INSTALL_ROOT,
  managedProviderInstallRelativePath,
  readManagedProviderDeclaration,
  validateManagedProviderDeclaration,
} from './provider-managed-install.js';

const declaration: Omit<InstallManagedProviderInput, 'invoker'> = {
  provider: 'test-managed-llm',
  egress: 'external-api',
  endpoint_domains: ['api.managed.example'],
  basis: 'vendor docs https://managed.example/egress',
  attested_by: 'human:owner',
};

const asOperator = <T>(fn: () => T): T => withExecutionContext('sovereign_concierge', fn);

describe('validateManagedProviderDeclaration', () => {
  const base = {
    provider: 'acme',
    egress: 'external-api',
    endpoint_domains: ['api.acme.example'],
    declared_at: '2026-11-30T00:00:00Z',
    approval: { request_id: 'r1', approved_by: 'owner' },
  };

  it('accepts a complete external-api declaration', () => {
    expect(validateManagedProviderDeclaration(base)).toEqual([]);
  });

  it('requires endpoint_domains for external-api and forbids them for local-only', () => {
    expect(
      validateManagedProviderDeclaration({ ...base, endpoint_domains: [] }).join(' ')
    ).toContain('requires endpoint_domains');
    expect(
      validateManagedProviderDeclaration({
        ...base,
        egress: 'local-only',
        endpoint_domains: ['x.example'],
        basis: 'b',
        attested_by: 'a',
      }).join(' ')
    ).toContain('cannot declare endpoint_domains');
  });

  it('requires basis + attested_by for local-only', () => {
    const problems = validateManagedProviderDeclaration({ ...base, egress: 'local-only' });
    expect(problems.join(' ')).toContain('requires basis');
    expect(problems.join(' ')).toContain('requires attested_by');
  });

  it('refuses contract claims and missing approval evidence', () => {
    expect(
      validateManagedProviderDeclaration({ ...base, training_use: 'none' }).join(' ')
    ).toContain('training_use is not declarable');
    expect(validateManagedProviderDeclaration({ ...base, approval: {} }).join(' ')).toContain(
      'approval basis'
    );
  });
});

describe('managed provider install governance', () => {
  const requestIds: string[] = [];
  let record: ReturnType<typeof vi.spyOn>;

  function requestApproval(overrides = {}): string {
    const request = asOperator(() =>
      requestManagedProviderInstallApproval({
        ...declaration,
        ...overrides,
        invoker: { actor: 'agent-requester' },
      })
    );
    requestIds.push(request.request_id);
    return request.request_id;
  }

  function decide(requestId: string): void {
    const pending = loadApprovalRequest(MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL, requestId)!;
    decideApprovalRequest('mission_controller', {
      channel: pending.channel,
      storageChannel: pending.storageChannel,
      requestId,
      decision: 'approved',
      decidedBy: 'human-owner',
      decidedByRole: 'owner',
      authMethod: 'surface_session',
      decidedByType: 'human',
      authenticated: true,
      payloadHash: pending.accountability?.payloadHash,
      effectBinding: pending.accountability?.effectBinding,
      presentedDigest: computeApprovalPresentedDigest(pending),
    });
  }

  beforeEach(() => {
    record = vi.spyOn(auditChain, 'record').mockImplementation(() => ({}) as never);
  });

  afterEach(() => {
    record.mockRestore();
    for (const id of requestIds.splice(0)) {
      safeRmSync(approvalRequestLogicalPath(MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL, id), {
        force: true,
      });
    }
    safeRmSync(approvalEventLogicalPath(MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL), {
      force: true,
    });
    asOperator(() =>
      safeRmSync(pathResolver.rootResolve(MANAGED_PROVIDER_INSTALL_ROOT), {
        recursive: true,
        force: true,
      })
    );
  });

  it('request → human decision → install → overlay + store readback', () => {
    const requestId = requestApproval();
    decide(requestId);
    const result = asOperator(() =>
      installManagedProvider({
        ...declaration,
        invoker: { actor: 'operator-cli' },
        approvalRequestId: requestId,
      })
    );
    expect(result.approval?.approved_by).toBe('human-owner');
    const stored = readManagedProviderDeclaration('test-managed-llm');
    expect(stored.declaration?.egress).toBe('external-api');
    // The overlay is per-call: the installed provider resolves in the policy.
    const loaded = loadProviderEgressPolicy();
    expect(loaded.status === 'ok' && loaded.policy.providers['test-managed-llm']).toEqual({
      egress: 'external-api',
      endpoint_domains: ['api.managed.example'],
    });
  });

  it('a store entry whose key disagrees with its provider field reads as absent', () => {
    const requestId = requestApproval();
    decide(requestId);
    asOperator(() =>
      installManagedProvider({
        ...declaration,
        invoker: { actor: 'operator-cli' },
        approvalRequestId: requestId,
      })
    );
    // A hand-edited key would smuggle the approval-bound provider claim onto
    // an id nobody approved — the read and the overlay must both refuse it.
    const storeAbs = pathResolver.rootResolve(managedProviderInstallRelativePath());
    const file = readJsonIfPresent<{ version: 1; providers: Record<string, unknown> }>(storeAbs)!;
    file.providers['smuggled-id'] = file.providers['test-managed-llm']!;
    delete file.providers['test-managed-llm'];
    writeJson(storeAbs, file);
    expect(readManagedProviderDeclaration('smuggled-id').declaration).toBeUndefined();
    const loaded = loadProviderEgressPolicy();
    expect(loaded.status === 'ok' && 'smuggled-id' in loaded.policy.providers).toBe(false);
  });

  it('a managed local-only declaration opens the tier through the gate', () => {
    const local = {
      provider: 'test-local-llm',
      egress: 'local-only' as const,
      basis: 'loopback probe 2026-11-30',
      attested_by: 'human:owner',
    };
    const requestId = asOperator(() => {
      const request = requestManagedProviderInstallApproval({
        ...local,
        invoker: { actor: 'agent-requester' },
      });
      return request.request_id;
    });
    requestIds.push(requestId);
    decide(requestId);
    asOperator(() =>
      installManagedProvider({ ...local, invoker: { actor: 'x' }, approvalRequestId: requestId })
    );
    const verdict = asOperator(() =>
      evaluateProviderEgress({ provider: 'test-local-llm', dataTier: 'confidential' })
    );
    expect(verdict.allowed).toBe(true);
    expect(verdict.basis).toBe('local-only');
  });

  it('refuses to shadow a shipped provider id', () => {
    expect(() =>
      asOperator(() =>
        requestManagedProviderInstallApproval({
          ...declaration,
          provider: 'claude',
          invoker: { actor: 'x' },
        })
      )
    ).toThrow(/shipped provider-egress-policy/);
  });

  it('apply without an approval fails closed with the request command', () => {
    expect(() =>
      asOperator(() => installManagedProvider({ ...declaration, invoker: { actor: 'x' } }))
    ).toThrow(/needs a human approval/);
    expect(managedProviderInstallRequestCommand(declaration)).toContain('--request-approval');
  });

  it('an approval bound to different declaration values is refused', () => {
    const requestId = requestApproval();
    decide(requestId);
    expect(() =>
      asOperator(() =>
        installManagedProvider({
          ...declaration,
          egress: 'local-only',
          endpoint_domains: [],
          invoker: { actor: 'x' },
          approvalRequestId: requestId,
        })
      )
    ).toThrow(/bound to a different/);
  });

  it('an approval is single-use', () => {
    const requestId = requestApproval();
    decide(requestId);
    const apply = () =>
      asOperator(() =>
        installManagedProvider({
          ...declaration,
          invoker: { actor: 'x' },
          approvalRequestId: requestId,
        })
      );
    apply();
    expect(apply).toThrow(/already used/);
  });

  it('a tenant-bound process cannot author or read declarations', () => {
    expect(() =>
      asOperator(() =>
        requestManagedProviderInstallApproval({
          ...declaration,
          invoker: { actor: 'x', tenantSlug: 'acme' },
        })
      )
    ).toThrow(/tenant scope 'acme' cannot install/);
    const asTenant = <T>(fn: () => T): T =>
      withExecutionContext('mission_controller', fn, undefined, 'acme');
    const read = asTenant(() => readManagedProviderDeclaration('test-managed-llm'));
    expect(read.error).toContain('tenant scope');
  });
});
