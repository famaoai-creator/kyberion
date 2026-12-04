/** Trusted pipeline dispatch adapter. Action JSON never supplies authority facts. */
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentScopeEnvelope } from '../scope-envelope.js';
import { resolveScopeContext } from '../scope-context.js';
import { computeApprovalPayloadHash } from './approval-presentation.js';
import { charterInputForDecision } from './charter-call-site.js';
import { currentExternalOperationOccurrence } from './external-operation-occurrence.js';
import { writeScopedArtifact } from '../workforce/artifact-store.js';
import {
  currentRunManifestGateTenant,
  withRunManifestGateStoreAccess,
} from './run-manifest-gate-store.js';
import { redactSensitiveValue } from '../network.js';
import { agentActor } from '../contracts/actor.js';
import { inspectInstalledOnboardingRuntime } from '../organization/onboarding-runtime-identity.js';
import { withInstalledPersonCharterRuntime } from './person-charter-runtime.js';
export { withInstalledPersonCharterRuntime } from './person-charter-runtime.js';
import { findActiveCharter } from './accountability-charter-registry.js';
import { operationInterfaceResolver, withOperationInterface } from './operation-protection.js';
import type { ResolvedActuatorOperation } from '../actuator/actuator-op-registry.js';
export { operationInterfaceResolver } from './operation-protection.js';
import { isPersonalCharterScope, type CharterScope } from './accountability-charter.js';
import {
  EXTERNAL_OPERATION_DELEGATION,
  externalOperationClass,
  isDelegableExternalOperation,
  resolveCharterExternalOperationTarget,
  externalOperationGrantMatches,
} from './external-operation-target.js';
export {
  parseExternalOperationGrant,
  parseExternalOperationGrants,
} from './external-operation-target.js';
export type { ExternalOperationGrant } from './external-operation-target.js';
import {
  hasExternalOperationAuthority,
  hasExplicitExternalApprovalRequest,
  withExternalOperationAuthority,
  withExternalOperationPipelineRun,
  type ExternalOperationAuthorityResolver,
} from './external-operation.js';
import { STORAGE_DATA_TIERS } from '../storage-layout.js';
import { createLogger } from '../logger.js';
import {
  currentRunManifestBinding,
  resolveRunManifestCharterAuthority,
} from './run-manifest-binding.js';
// Run-manifest binding API (pipeline-run-manifest-model §3.3): the runner and
// the browser actuator reach it through this existing runtime subpath.
export {
  currentRunManifestBinding,
  currentRunManifestStep,
  withoutRunManifestBinding,
  withoutRunManifestStep,
  withRunManifestBinding,
  withRunManifestStep,
  type RunManifestBindingInput,
  type RunManifestStepInput,
} from './run-manifest-binding.js';
export {
  parseRunManifestGrant,
  runManifestGrantsFor,
  verifyManifestEntryMatchesEffect,
  type RunManifestGrant,
} from './run-manifest-grant.js';

const logger = createLogger('external-operation-runtime');

export interface ExternalOperationRuntimeOptions {
  runId?: string;
  stepId: string;
  hasHuman?: boolean;
  /**
   * Lifetime of a per-step approval request this run opens. A caller whose
   * `runId` is not a resumable pipeline run (a host invocation key) sets it so
   * an abandoned request lapses and a rerun opens a fresh one.
   */
  approvalTtlMs?: number;
}

/** Covers proposal AND transport so existing execution proofs bind the live schema. */
export function withResolvedOperationInterface<T>(
  operation: ResolvedActuatorOperation | null,
  dispatch: () => T
): T {
  if (!operation || operation.source === 'scenario-fixture') return dispatch();
  return withOperationInterface(
    operationInterfaceResolver({
      op: `${operation.domain}:${operation.action}`,
      manifestPath: operation.manifestPath,
    }),
    dispatch
  );
}

/** The onboarding facade proves profile ownership and installed agent identity.
 * Caller action parameters cannot install this authority context. */
export function createOnboardingExternalOperationAuthority(options: {
  scope: CharterScope;
  agentId: string;
  ownerActor: string;
  invocationId: string;
  hasHuman?: false;
  /** Standalone typed VCS hosts bind reservations to the resolved exact effect. */
  bindEffectIdentity?: boolean;
}): ExternalOperationAuthorityResolver {
  if (!options.invocationId.trim())
    throw new Error('[EXTERNAL_IDENTITY_REQUIRED] Stable invocation required');
  const scope = structuredClone(options.scope);
  return (facts) => {
    const authority = {
      agentId: options.agentId,
      invocationId: computeApprovalPayloadHash({
        base: options.invocationId,
        pipeline: externalOperationReplayKey('onboarding'),
        occurrence: currentExternalOperationOccurrence(),
        ...(options.bindEffectIdentity
          ? { operation: facts.operationId, effect: computeApprovalPayloadHash(facts.effect) }
          : {}),
      }),
      hasHuman: false,
      standingScope: scope,
      ...(!isPersonalCharterScope(scope) ? { tenantSlug: scope.tenant_slug } : {}),
    };
    // A destination grant never declassifies source content. Resolve source
    // provenance independently from the exact destination grant.
    const envelope = currentScopeEnvelope();
    const source = envelope?.identity ?? resolveScopeContext();
    if (source.nhi_id && source.nhi_id !== options.agentId)
      throw new Error(
        '[EXTERNAL_AGENT_IDENTITY_MISMATCH] Installed NHI differs from actual execution actor'
      );
    const effect = facts.effect as Record<string, unknown>;
    const target = resolveCharterExternalOperationTarget(facts.operationId, effect);
    const charter = findActiveCharter(scope, new Date());
    const opClass = externalOperationClass(facts.operationId);
    if (!charter || !facts.delegable || !isDelegableExternalOperation(facts.operationId))
      return authority;
    const ranks = { public: 1, confidential: 2, personal: 3 } as const;
    if (!(source.tier in ranks)) return authority;
    let effectiveTier = source.tier as keyof typeof ranks;
    let bodyTenant: string | undefined;
    if (opClass.tierSource) {
      const { tierField, tenantField, storageTiersOnly } = opClass.tierSource;
      const bodyTier = effect[tierField];
      const sourceTenant = effect[tenantField];
      if (storageTiersOnly && !(STORAGE_DATA_TIERS as readonly string[]).includes(String(bodyTier)))
        return authority;
      if (bodyTier === 'confidential') {
        if (typeof sourceTenant !== 'string') return authority;
        bodyTenant = sourceTenant;
      }
      if (bodyTier !== 'confidential' && sourceTenant !== undefined) return authority;
      if (bodyTier !== 'inline') {
        if (typeof bodyTier !== 'string' || !(bodyTier in ranks)) return authority;
        if (ranks[bodyTier as keyof typeof ranks] > ranks[effectiveTier])
          effectiveTier = bodyTier as keyof typeof ranks;
      }
    }
    if (
      envelope?.policy.external_egress === 'deny' ||
      (envelope && !envelope.policy.read_tiers.includes(effectiveTier)) ||
      ranks[effectiveTier] > ranks[source.tier as keyof typeof ranks]
    )
      return authority;
    const isVcs = opClass.repositoryTarget === true;
    // Reading the tenant's own business system brings data into that tenant's
    // scope; the only outbound value is that system's own credential.
    const isTenantSystemRead = opClass.tenantSystemRead === true;
    if (isTenantSystemRead) {
      if (
        effectiveTier !== 'confidential' ||
        isPersonalCharterScope(scope) ||
        source.tenant_slug !== scope.tenant_slug
      )
        return authority;
    } else if (effectiveTier !== 'public') {
      if (
        !isVcs ||
        !target ||
        !('visibility' in target) ||
        target.visibility !== 'private' ||
        effect.repository_visibility !== 'private'
      )
        return authority;
      if (effectiveTier === 'personal') {
        if (!isPersonalCharterScope(scope) || source.tenant_slug || bodyTenant) return authority;
      } else {
        if (
          isPersonalCharterScope(scope) ||
          source.tenant_slug !== scope.tenant_slug ||
          (bodyTenant && bodyTenant !== scope.tenant_slug)
        )
          return authority;
      }
    }
    // Public bodies in a tenant runtime do not erase that runtime's tenant.
    if (!isPersonalCharterScope(scope) && source.tenant_slug !== scope.tenant_slug)
      return authority;
    if (bodyTenant && (isPersonalCharterScope(scope) || bodyTenant !== scope.tenant_slug))
      return authority;
    const token =
      effectiveTier === 'confidential' ? `confidential:${source.tenant_slug}` : effectiveTier;
    if (!charter.envelope.data_tier.read.includes(token)) return authority;
    if (
      !target ||
      !(charter.envelope.external_operations ?? []).some((grant) =>
        externalOperationGrantMatches(grant, target)
      )
    )
      return authority;
    return {
      ...authority,
      charter: {
        scope,
        action: {
          actor: agentActor(options.agentId, options.ownerActor),
          action_class: 'target_scoped_external_operation',
          external_operation: target,
          data: {
            tier: effectiveTier,
            ...(effectiveTier === 'confidential' ? { tenant_slug: source.tenant_slug } : {}),
            mode: 'read',
          },
          reversible: false,
          irreversible_action_name: target.operation_id,
          estimated_loss: 0,
          reputational_class:
            EXTERNAL_OPERATION_DELEGATION[target.operation_id]?.reputational_class ??
            ('B' as const),
          blast_radius: { systems: 1, recipients: 1 },
        },
      },
    };
  };
}

const runtimeIdentity = new AsyncLocalStorage<Readonly<ExternalOperationRuntimeOptions>>();

/** Stable default identity for generated artifacts across approval resumption.
 * Only the trusted dispatch wrapper installs it; action JSON is never read. */
export function externalOperationReplayKey(namespace: string): string | undefined {
  const identity = runtimeIdentity.getStore();
  if (!identity?.runId) return undefined;
  const scope = currentScopeEnvelope()?.identity ?? resolveScopeContext();
  return computeApprovalPayloadHash({
    namespace,
    run: identity.runId,
    step: identity.stepId,
    tenant: scope.tenant_slug,
    tier: scope.tier,
    occurrence: currentExternalOperationOccurrence(),
  });
}

// Reviewed operation identities only. No regex inference from model action names.
const REPLY_OPERATIONS = new Set([
  'service:slack:preset:post_message',
  'meeting:speak',
  'meeting:chat',
]);

export function createRuntimeExternalOperationAuthority(
  options: ExternalOperationRuntimeOptions
): ExternalOperationAuthorityResolver {
  const scope = currentScopeEnvelope()?.identity ?? resolveScopeContext();
  const tenantSlug = scope.tenant_slug;
  const invocation = options.runId?.trim() || randomUUID();
  return (facts) => {
    // Destination distinguishes foreach sends; body edits retain the invocation
    // identity and are rejected by the execution receipt's payload binding.
    const rawParams = facts.effect.params;
    const params =
      rawParams && typeof rawParams === 'object' ? (rawParams as Record<string, unknown>) : {};
    const destination = {
      channel: params.channel,
      channel_id: params.channel_id,
      thread_ts: params.thread_ts,
      meeting_id: params.meeting_id,
      url: params.url,
    };
    const authority = {
      agentId: 'pipeline-external-worker',
      ...(tenantSlug ? { tenantSlug } : {}),
      invocationId: computeApprovalPayloadHash({
        run: invocation,
        step: options.stepId,
        operation: facts.operationId,
        destination,
        occurrence: currentExternalOperationOccurrence(),
      }),
      hasHuman: options.hasHuman === true,
      ...(options.approvalTtlMs ? { approvalTtlMs: options.approvalTtlMs } : {}),
      ...(options.runId
        ? {
            pipelineContext: {
              surface: 'system' as const,
              actorId: `pipeline:${options.runId}`,
              actorRole: 'pipeline',
              pipelineRunId: options.runId,
              stepId: options.stepId,
              ...(scope.mission_id ? { missionId: scope.mission_id } : {}),
            },
          }
        : {}),
      review: {
        summary: `Review pipeline external operation ${facts.operationId} at step ${options.stepId}`,
        artifactRefs: [] as string[],
      },
    };
    // Review references participate in the approval payload hash. Recreate the
    // same scoped reference on headless resume too; presence is not effect data.
    if (
      facts.requiresApproval &&
      (authority.hasHuman || tenantSlug) &&
      !hasExplicitExternalApprovalRequest(facts.operationId)
    ) {
      if (!tenantSlug) {
        throw new Error(
          '[EXTERNAL_REVIEW_SCOPE_REQUIRED] Bind a tenant before creating an external-operation review'
        );
      }
      // Exact content stays inside the owning scope. Only this reference and
      // the original effect hash travel into the approval record/audit stream.
      const effectHash = computeApprovalPayloadHash(facts.effect);
      const tier: 'personal' | 'confidential' =
        scope.tier === 'personal' ? 'personal' : 'confidential';
      const name = `external-operation-review/${authority.invocationId}-${effectHash}.json`;
      // A manifest-bound run under surface_runtime writes its review through
      // its own tenant's exact gate store grant (pipeline-run-manifest-model §3.5).
      const gated = tier === 'confidential' && currentRunManifestGateTenant() === tenantSlug;
      const root = `active/shared/artifacts/confidential/${tenantSlug}`;
      const paths = [`${root}/evidence/${name}`, `${root}/artifacts-index.jsonl`];
      const input = {
        scope: { tenant: tenantSlug },
        tier,
        artifact_class: 'evidence' as const,
        name,
        content: {
          operation_id: facts.operationId,
          invocation_id: authority.invocationId,
          effect_hash: effectHash,
          effect: redactSensitiveValue(facts.effect),
        },
      };
      const review = gated
        ? writeScopedArtifact(input, (write) =>
            withRunManifestGateStoreAccess('review-write', paths, paths, write)
          )
        : writeScopedArtifact(input);
      authority.review.artifactRefs.push(review.repo_relative_path);
    }
    if (!tenantSlug || !facts.delegable || !REPLY_OPERATIONS.has(facts.operationId))
      return authority;
    const charter = charterInputForDecision({
      tenantSlug,
      agentId: authority.agentId,
      decisionType: 'external_reply',
      recipients: Number.MAX_SAFE_INTEGER,
      informationFlow: {
        purpose: facts.operationId.startsWith('meeting:')
          ? 'meeting_participation'
          : 'external_service_operation',
        recipient_class: 'unknown',
        categories: ['unknown'],
        attachment_count: 100,
      },
    });
    return {
      ...authority,
      ...(charter ? { charter } : {}),
    };
  };
}

/** Preserve the embedding runtime's stronger authority port when already bound. */
export function withRuntimeExternalOperationAuthority<T>(
  options: ExternalOperationRuntimeOptions,
  dispatch: () => T
): T {
  const run = () => {
    if (hasExternalOperationAuthority()) return dispatch();
    const identity = currentScopeEnvelope()?.identity ?? resolveScopeContext();
    const scope: CharterScope = identity.tenant_slug
      ? { kind: 'organization', tenant_slug: identity.tenant_slug }
      : { kind: 'person' };
    const installed = inspectInstalledOnboardingRuntime(scope);
    const base = createRuntimeExternalOperationAuthority(options);
    const onboard =
      installed.ready && 'agentActive' in installed && installed.agentActive === true
        ? createOnboardingExternalOperationAuthority({
            scope,
            agentId: installed.agentId,
            ownerActor: installed.ownerId,
            invocationId: options.runId || randomUUID(),
          })
        : undefined;
    const execute = () =>
      withExternalOperationAuthority((facts) => {
        // Authority order (pipeline-run-manifest-model.md §3.2): embedding
        // authority (above) → installed onboarding charter (delegable only) →
        // run-manifest charter → per-step approval.
        const target = onboard?.(facts);
        if (onboard && isDelegableExternalOperation(facts.operationId) && target?.charter)
          return target;
        // Preserve individual human approval and all existing Slack/meeting
        // delegation while carrying the independent installed standing stop.
        const authority = onboard
          ? { ...base(facts), standingScope: target?.standingScope }
          : base(facts);
        if (!facts.requiresApproval || !currentRunManifestBinding()) return authority;
        const manifest = resolveRunManifestCharterAuthority(facts, authority.tenantSlug);
        if ('charter' in manifest) return { ...authority, charter: manifest.charter };
        logger.debug(
          `[run-manifest] ${facts.operationId} falls back to per-step approval — ${manifest.reason}`
        );
        return authority;
      }, dispatch);
    return installed.ready &&
      'agentActive' in installed &&
      installed.agentActive === true &&
      isPersonalCharterScope(scope)
      ? withInstalledPersonCharterRuntime(
          { ownerActor: installed.ownerId, agentId: installed.agentId },
          execute
        )
      : execute();
  };
  return runtimeIdentity.run(Object.freeze({ ...options }), () =>
    options.runId ? withExternalOperationPipelineRun(options.runId, run) : run()
  );
}
