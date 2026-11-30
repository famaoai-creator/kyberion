/**
 * Governed entry point for managed third-party provider installs — the
 * approval-mediated write side of `provider-managed-install.ts`.
 *
 * Same trust shape as the custody attestation path
 * (`custody-provider-attestation-governance.ts`): the exact declaration is
 * hash-bound into an approved, unexpired, authenticated human approval
 * decided by the installation owner (`sovereign` / `owner`), usable once.
 * A managed declaration may never shadow a provider id already in the
 * shipped `provider-egress-policy.json` — the shipped declaration is the
 * product's statement and an install must not rewrite it.
 *
 * A process bound to a tenant scope is refused: a managed provider is
 * installation configuration, decided by the installation owner, and a
 * tenant-bound caller must not author it.
 */
import { nowIso } from '../foundation/time.js';
import { auditChain } from '../governance/audit-chain.js';
import { approvalRequesterActorId } from '../governance/approval-requester.js';
import {
  claimApprovalApply,
  computeApprovalPayloadHash,
  createApprovalRequest,
  evaluateApprovalUsability,
  isApprovalRequestExpired,
  listApprovalRequests,
  loadApprovalRequest,
  recordApprovalApplyResult,
  validateHumanFinalDecision,
  type ApprovalRequestRecord,
} from '../governance/approval-store.js';
import { resolveIdentityContext } from '../authority.js';
import { normalizeEventScope } from '../event/event-scope.js';
import {
  assertPrintableCommandValue,
  shellQuoteArg,
  type AttestationInvoker,
  type ProviderAttestationApprovalRequest,
} from '../organization/tenant-governance.js';
import { loadShippedProviderEgressPolicy } from './provider-egress-gate.js';
import {
  managedProviderInstallRelativePath,
  validateManagedProviderDeclaration,
  writeManagedProviderDeclaration,
  type ManagedProviderDeclaration,
  type ManagedProviderEgress,
} from './provider-managed-install.js';

/** Storage channel of the human approval a managed provider install needs. */
export const MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL = 'provider-install';

/** Installation-owner roles a managed install request is decided through. */
export const MANAGED_PROVIDER_INSTALL_DECISION_ROLES = ['sovereign', 'owner'] as const;

export interface InstallManagedProviderInput {
  provider: string;
  egress: ManagedProviderEgress;
  endpoint_domains?: string[];
  basis?: string;
  attested_by?: string;
  /** Approved human request (required — every managed install is approval-bound). */
  approvalRequestId?: string;
  actor?: string;
  invoker?: AttestationInvoker;
}

export interface ManagedProviderInstallResult {
  provider: string;
  declaration: ManagedProviderDeclaration;
  store_path: string;
  approval?: { request_id: string; approved_by: string };
}

function approvalScope() {
  // Managed providers are installation configuration: the system approval
  // tree, hidden from tenant-bound processes.
  return { scope_kind: 'system' } as const;
}

export function managedProviderInstallEffectBinding(provider: string): string {
  return `provider-install:${provider}`;
}

/** The exact declaration a human approves; the approval is bound to it by payload hash. */
export function managedProviderInstallApprovalPayload(
  input: Pick<
    InstallManagedProviderInput,
    'provider' | 'egress' | 'endpoint_domains' | 'basis' | 'attested_by'
  >
): Record<string, unknown> {
  return {
    action: 'managed_provider_install',
    provider: input.provider.trim(),
    egress: input.egress,
    endpoint_domains: [...(input.endpoint_domains ?? [])].map((d) => d.trim()).sort(),
    basis: input.basis?.trim() || '',
    attested_by: input.attested_by?.trim() || '',
    effect: managedProviderInstallEffectBinding(input.provider),
  };
}

/** The exact command that opens a fresh approval request for this declaration (POSIX shell, quoted). */
export function managedProviderInstallRequestCommand(
  input: Pick<
    InstallManagedProviderInput,
    'provider' | 'egress' | 'endpoint_domains' | 'basis' | 'attested_by'
  >
): string {
  return [
    'pnpm',
    'provider:install',
    '--provider',
    input.provider,
    '--egress',
    input.egress,
    ...(input.endpoint_domains ?? []).flatMap((d) => ['--endpoint-domain', d]),
    ...(input.basis !== undefined ? ['--basis', input.basis] : []),
    ...(input.attested_by !== undefined ? ['--attested-by', input.attested_by] : []),
    '--request-approval',
  ]
    .map(shellQuoteArg)
    .join(' ');
}

function activeTenantSlug(): string | undefined {
  try {
    return resolveIdentityContext().tenantSlug?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Checks shared by the request and the apply side. */
function validateInstallInput(input: InstallManagedProviderInput): { provider: string } {
  const provider = input.provider?.trim();
  if (!provider) throw new Error('[provider-install] provider is required.');
  assertPrintableCommandValue('--basis', input.basis);
  assertPrintableCommandValue('--attested-by', input.attested_by);
  for (const domain of input.endpoint_domains ?? []) {
    assertPrintableCommandValue('--endpoint-domain', domain);
  }
  for (const scoped of [input.invoker?.tenantSlug, activeTenantSlug()]) {
    if (scoped) {
      throw new Error(
        `[provider-install] the active tenant scope '${scoped}' cannot install a managed provider: installation configuration is decided by the installation owner.`
      );
    }
  }
  // The shadow check reads the shipped catalog only — an already-installed
  // managed id resolves through the managed overlay and must not trip this
  // check (re-declaring a managed provider still needs a fresh approval).
  const shipped = loadShippedProviderEgressPolicy();
  if (shipped.status !== 'ok') {
    throw new Error(
      `[provider-install] provider-egress-policy.json is ${shipped.status}; cannot check for declaration conflicts.`
    );
  }
  if (Object.hasOwn(shipped.policy.providers, provider)) {
    throw new Error(
      `[provider-install] '${provider}' is already declared in the shipped provider-egress-policy.json — a managed install must not shadow a shipped declaration.`
    );
  }
  return { provider };
}

function matchesDecisionWorkflow(record: ApprovalRequestRecord): boolean {
  const workflow = record.workflow;
  const roles = MANAGED_PROVIDER_INSTALL_DECISION_ROLES;
  return Boolean(
    workflow?.mode === 'any_of' &&
    workflow.stages.length === 0 &&
    workflow.requiredRoles.length === roles.length &&
    workflow.approvals.length === roles.length &&
    roles.every(
      (role) =>
        workflow.requiredRoles.includes(role) &&
        workflow.approvals.some((entry) => entry.role === role)
    )
  );
}

function matchesApprovalScope(record: ApprovalRequestRecord): boolean {
  return (
    computeApprovalPayloadHash({ scope: record.scope }) ===
    computeApprovalPayloadHash({ scope: normalizeEventScope(approvalScope()) })
  );
}

/**
 * Open (or reuse) the human approval a managed provider install needs. A
 * human decides once via `pnpm kyberion approvals --approve <id>`; the
 * declaration is applied by re-running with `--approval-request-id <id>`.
 */
export function requestManagedProviderInstallApproval(
  input: InstallManagedProviderInput
): ProviderAttestationApprovalRequest {
  const { provider } = validateInstallInput(input);
  const draft: ManagedProviderDeclaration = {
    provider,
    egress: input.egress,
    ...(input.endpoint_domains?.length
      ? { endpoint_domains: input.endpoint_domains.map((d) => d.trim()) }
      : {}),
    ...(input.basis?.trim() ? { basis: input.basis.trim() } : {}),
    ...(input.attested_by?.trim() ? { attested_by: input.attested_by.trim() } : {}),
    declared_at: nowIso(),
    approval: { request_id: '', approved_by: '' },
  };
  // The declaration must be valid on its own evidence before a request is
  // opened (the approval basis fields are checked at apply).
  const evidenceProblems = validateManagedProviderDeclaration(draft).filter(
    (p) => p !== 'a managed declaration requires an approval basis (request_id, approved_by)'
  );
  if (evidenceProblems.length > 0) {
    throw new Error(`[provider-install] ${evidenceProblems.join('; ')}`);
  }
  const payload = managedProviderInstallApprovalPayload({ ...input, provider });
  const payloadHash = computeApprovalPayloadHash(payload);
  const effectBinding = managedProviderInstallEffectBinding(provider);
  const approveCommand = (id: string) => `pnpm kyberion approvals --approve ${id}`;
  const existing = listApprovalRequests({
    storageChannels: [MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL],
    kind: 'mission_gate',
    status: ['pending', 'approved'],
  }).find(
    (record) =>
      matchesApprovalScope(record) &&
      matchesDecisionWorkflow(record) &&
      record.accountability?.payloadHash === payloadHash &&
      !record.applyClaim &&
      !isApprovalRequestExpired(record) &&
      (record.status !== 'approved' || !evaluateApprovalUsability(record))
  );
  if (existing) {
    return {
      request_id: existing.id,
      created: false,
      status: existing.status,
      ...(existing.expiresAt ? { expires_at: existing.expiresAt } : {}),
      approve_command: approveCommand(existing.id),
    };
  }
  if (input.invoker?.approvalRequesterError) {
    throw new Error(input.invoker.approvalRequesterError);
  }
  const resolved = input.invoker?.approvalRequester;
  const requestedBy = input.actor || resolved?.requestedBy || input.invoker?.actor || 'operator';
  const requesterActor = resolved ? approvalRequesterActorId(resolved) : requestedBy;
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const domains = payload.endpoint_domains as string[];
  const details = [
    `Provider: ${provider}`,
    `Egress: ${input.egress}${input.egress === 'local-only' ? ' (the provider never leaves this machine)' : ` (${domains.join(', ')})`}`,
    ...(input.basis?.trim() ? [`Basis: ${input.basis.trim()}`] : []),
    ...(input.attested_by?.trim() ? [`Attested by: ${input.attested_by.trim()}`] : []),
    `Requested by: ${requestedBy}`,
    'Decided by: the installation owner (not the requester)',
    `Effect if approved: '${provider}' becomes a declared provider for this installation. Confidential/personal material still needs a ${input.egress === 'local-only' ? 'local-only claim (granted here)' : "training_use none attestation or an approved_providers exception — contract claims stay with 'pnpm onboarding llm attest'"}.`,
  ].join('\n');
  const record = createApprovalRequest('mission_controller', {
    scope: approvalScope(),
    channel: MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
    storageChannel: MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
    threadTs: `provider-install:${provider}`,
    correlationId: effectBinding,
    requestedBy,
    ...(resolved?.displayName ? { requestedByDisplayName: resolved.displayName } : {}),
    expiresAt,
    kind: 'mission_gate',
    draft: {
      title: `Managed provider install: ${provider}`,
      summary: `Approve declaring '${provider}' (${input.egress}) for this installation.`,
      details,
      severity: 'high',
    },
    requestedByContext: {
      surface: 'terminal',
      actorId: requesterActor,
      actorRole: 'provider-managed-install',
    },
    justification: {
      reason: `Managed provider install (${input.egress}) for ${provider}.`,
      requestedEffects: [effectBinding],
      impactSummary: details,
    },
    risk: {
      level: 'high',
      restartScope: 'manual',
      requiresStrongAuth: true,
      policyId: 'XP-03',
    },
    workflow: {
      workflowId: `xp-03-provider-install-${provider}`,
      mode: 'any_of',
      requiredRoles: [...MANAGED_PROVIDER_INSTALL_DECISION_ROLES],
      stages: [],
      approvals: MANAGED_PROVIDER_INSTALL_DECISION_ROLES.map((role) => ({
        role,
        status: 'pending',
      })),
    },
    accountability: {
      finalDecision: 'human_only',
      payloadHash,
      effectBinding,
    },
  });
  return {
    request_id: record.id,
    created: true,
    status: record.status,
    expires_at: expiresAt,
    approve_command: approveCommand(record.id),
  };
}

function assertInstallApproval(
  approvalRequestId: string,
  input: InstallManagedProviderInput & { provider: string }
): { approval: ApprovalRequestRecord; humanDecider: string } {
  const approval = loadApprovalRequest(
    MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
    approvalRequestId
  );
  const humanApproval = approval?.workflow?.approvals?.find(
    (entry) =>
      MANAGED_PROVIDER_INSTALL_DECISION_ROLES.some((role) => role === entry.role) &&
      entry.status === 'approved' &&
      entry.decidedByType === 'human' &&
      entry.authenticated === true
  );
  if (!approval || approval.kind !== 'mission_gate' || approval.status !== 'approved') {
    throw new Error(
      `[POLICY_VIOLATION] managed provider install requires an approved request: ${approvalRequestId}${approval ? ` is ${approval.status}` : ' was not found'}`
    );
  }
  if (approval.applyClaim || approval.applyResult) {
    throw new Error(
      `[POLICY_VIOLATION] managed provider install approval ${approval.id} was already used; request a new approval to re-declare`
    );
  }
  if (isApprovalRequestExpired(approval)) {
    throw new Error(
      `[POLICY_VIOLATION] managed provider install approval has expired: ${approval.id}`
    );
  }
  if (!matchesApprovalScope(approval) || !matchesDecisionWorkflow(approval)) {
    throw new Error(
      '[POLICY_VIOLATION] managed provider install approval was not opened for an installation-owner decision; request a new approval'
    );
  }
  if (
    approval.accountability?.effectBinding !== managedProviderInstallEffectBinding(input.provider)
  ) {
    throw new Error(
      '[POLICY_VIOLATION] managed provider install approval is bound to a different provider'
    );
  }
  if (
    approval.accountability?.payloadHash !==
    computeApprovalPayloadHash(managedProviderInstallApprovalPayload(input))
  ) {
    throw new Error(
      '[POLICY_VIOLATION] managed provider install approval is bound to a different egress/endpoint_domains/basis/attested_by'
    );
  }
  if (!humanApproval) {
    throw new Error(
      '[POLICY_VIOLATION] managed provider install requires an authenticated human approval'
    );
  }
  validateHumanFinalDecision({
    accountability: approval.accountability,
    decidedByType: humanApproval.decidedByType,
    authenticated: humanApproval.authenticated,
    authMethod: humanApproval.authMethod,
    payloadHash: humanApproval.payloadHash,
    effectBinding: humanApproval.effectBinding,
    phase: 'recheck',
  });
  return {
    approval,
    humanDecider: humanApproval.approvedBy || approval.decidedBy || 'unknown-human',
  };
}

/**
 * Record a managed provider declaration. Every install requires an approved
 * request (`approvalRequestId`), claimed at most once; the approval basis is
 * stored with the entry so a reader can refuse a declaration without one.
 * Every write is audited as `provider.managed_install`.
 */
export function installManagedProvider(
  input: InstallManagedProviderInput
): ManagedProviderInstallResult {
  const { provider } = validateInstallInput(input);
  const actor = input.actor || input.invoker?.actor || 'operator';
  const requestId = input.approvalRequestId?.trim();
  if (!requestId) {
    throw new Error(
      `[provider-install] a managed declaration needs a human approval: request one with '${managedProviderInstallRequestCommand({ ...input, provider })}', have a human run 'pnpm kyberion approvals --approve <id>', then re-run with --apply --approval-request-id <id>.`
    );
  }
  const checked = assertInstallApproval(requestId, { ...input, provider });
  const claimId = claimApprovalApply('mission_controller', {
    channel: checked.approval.channel,
    storageChannel: MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
    requestId: checked.approval.id,
    appliedBy: actor,
    expectedRecordHash: computeApprovalPayloadHash({ record: checked.approval }),
    rerequestCommand: managedProviderInstallRequestCommand({ ...input, provider }),
  }).applyClaim.claimId;
  const declaration: ManagedProviderDeclaration = {
    provider,
    egress: input.egress,
    ...(input.endpoint_domains?.length
      ? { endpoint_domains: input.endpoint_domains.map((d) => d.trim()) }
      : {}),
    ...(input.basis?.trim() ? { basis: input.basis.trim() } : {}),
    ...(input.attested_by?.trim() ? { attested_by: input.attested_by.trim() } : {}),
    declared_at: nowIso(),
    approval: { request_id: checked.approval.id, approved_by: checked.humanDecider },
  };
  let written: { path: string; entry: ManagedProviderDeclaration };
  try {
    written = writeManagedProviderDeclaration(declaration);
  } catch (error) {
    recordApprovalApplyResult('mission_controller', {
      channel: checked.approval.channel,
      storageChannel: MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
      requestId: checked.approval.id,
      claimId,
      applyResult: { appliedAt: nowIso(), appliedBy: actor, result: 'failed' },
    });
    throw error;
  }
  const audit = auditChain.record({
    agentId: actor,
    action: 'provider.managed_install',
    operation: `provider-install:${provider}`,
    result: 'completed',
    metadata: {
      provider,
      egress: declaration.egress,
      ...(declaration.endpoint_domains ? { endpoint_domains: declaration.endpoint_domains } : {}),
      ...(declaration.basis ? { basis: declaration.basis } : {}),
      ...(declaration.attested_by ? { attested_by: declaration.attested_by } : {}),
      approved_by: checked.humanDecider,
      approval_request_id: checked.approval.id,
    },
  });
  recordApprovalApplyResult('mission_controller', {
    channel: checked.approval.channel,
    storageChannel: MANAGED_PROVIDER_INSTALL_APPROVAL_CHANNEL,
    requestId: checked.approval.id,
    claimId,
    applyResult: {
      appliedAt: nowIso(),
      appliedBy: actor,
      result: 'success',
      ...(audit?.id ? { auditRef: audit.id } : {}),
    },
  });
  return {
    provider,
    declaration: written.entry,
    store_path: managedProviderInstallRelativePath(),
    approval: { request_id: checked.approval.id, approved_by: checked.humanDecider },
  };
}
