import { logger } from '../core.js';
import { isAgentRuntimeApprovalPendingError } from '../agent/agent-prompt-approval-port.js';
import { isUncertainSupervisorTransportFailure } from '../agent/supervisor-transport-uncertainty.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import { agentRegistry, AgentProvider } from '../agent/agent-registry.js';
import {
  canonicalA2AEnvelopeContent,
  resolveA2ASignatureMode,
  signA2AContent,
  verifyA2AContent,
} from './a2a-envelope-signature.js';
import { enforceNhiActorPolicy } from '../agent/nhi-actor-verification.js';
import {
  DelegationAttenuationError,
  parseDelegationChain,
  serializeDelegationChain,
  validateChainAttenuation,
  type DelegationChain,
} from '../mission/delegation-chain.js';
import { resolveAgentLifecycleModelId, type AgentHandle } from '../agent/agent-lifecycle.js';
import {
  parseAgentRuntimeLaunchMode,
  resolveAgentRuntimeLaunchMode,
  type AgentRuntimeLaunchMode,
} from '../agent/agent-pane-runtime-bridge.js';
import '../agent/agent-pane-runtime-herdr.js';
import { getAgentManifest, resolveAgentSelectionHints } from '../agent/agent-manifest.js';
import {
  parseAgentRequestedSelection,
  resolveAgentProviderTarget,
} from '../agent/agent-provider-resolution.js';
import { listDemotedProviders } from '../provider/provider-health-registry.js';
import { auditChain } from '../governance/audit-chain.js';
import { isA2ATaskContractLike, validateA2ATaskContract } from './a2a-task-contract.js';
import { recordGovernanceAction } from '../governance/governance-action-recorder.js';
import { registerA2ARoute } from './a2a-route-port.js';
import { emitMissionOrchestrationObservation } from '../mission/mission-orchestration-events.js';
import * as crypto from 'node:crypto';
import { pathResolver } from '../path-resolver.js';
import { ensureAgentRuntimeRoot } from '../agent/agent-runtime-root.js';
import {
  appendConversationTurn,
  readConversationHistory,
  rehydrateConversation,
} from './a2a-conversation-store.js';
import { Semaphore } from '../foundation/semaphore.js';
import { parseInflightLimit } from '../foundation/inflight-limit.js';
import {
  appendSupervisorEvent,
  askAgentRuntime,
  ensureAgentRuntime,
  getAgentRuntimeHandle,
  refreshAgentRuntime,
  stopAgentRuntime,
} from '../agent/agent-runtime-supervisor.js';
import {
  askAgentRuntimeViaDaemon,
  isSupervisorRemoteError,
  createSupervisorBackedAgentHandle,
  ensureAgentRuntimeViaDaemon,
  refreshAgentRuntimeViaDaemon,
  shutdownAgentRuntimeViaDaemon,
  toSupervisorEnsurePayload,
} from '../agent/agent-runtime-supervisor-client.js';
import { normalizeAgentContextMode, type AgentContextMode } from '../contracts/context-boundary.js';
import { type TaskModelHint } from '../reasoning/reasoning-model-routing.js';
import { isRecord } from '../foundation/primitives.js';
import {
  readMissionTeamSelectionDispatch,
  reserveMissionTeamSelectionDispatch,
} from '../mission/mission-team-selection.js';
import {
  validateContextSecurityScope,
  validateReasoningEgress,
  type ContextSecurityScope,
} from '../governance/context-security-scope.js';

/**
 * A2A-to-ACP Bridge v1.1 [SECURITY HARDENED]
 * Routes A2A envelope messages to the correct agent's ACP session.
 *
 * Security:
 * - HMAC signature validation on incoming messages
 * - Whitelist-only agent spawning (must have .agent.md manifest)
 * - Sender validation against registered agents
 * - All routing decisions are audit-logged
 */

/**
 * A2A envelope speech acts. Same members as `a2a-envelope.schema.json`; each
 * maps to a coordination act in `coordination-act-map.ts`.
 */
export const A2A_PERFORMATIVES = Object.freeze([
  'request',
  'propose',
  'inform',
  'accept',
  'reject',
  'query',
  'result',
] as const);
export type A2APerformative = (typeof A2A_PERFORMATIVES)[number];

/**
 * The performatives `A2ABridge.route()` delivers to an agent. All three are
 * delivered as a prompt and run the same way: `query` and `inform` are the
 * sender's label here, not a no-side-effect guarantee.
 * Every other value is refused before any spawn. The bridge has no proposal
 * store and records no recipient decision, so it cannot honour `propose`,
 * `accept` or `reject`; `result` is what the bridge returns, not something it
 * runs.
 */
export const A2A_ROUTABLE_PERFORMATIVES = Object.freeze([
  'request',
  'query',
  'inform',
] as const satisfies readonly A2APerformative[]);
export type A2ARoutablePerformative = (typeof A2A_ROUTABLE_PERFORMATIVES)[number];

export function isA2ARoutablePerformative(value: unknown): value is A2ARoutablePerformative {
  return (A2A_ROUTABLE_PERFORMATIVES as readonly unknown[]).includes(value);
}

/**
 * Thrown by `A2ABridge.route()` for an envelope whose performative it does not
 * deliver. `performative` is a declared member of `A2A_PERFORMATIVES` or the
 * fixed token `unknown`: the caller's raw value never reaches the message, so
 * it cannot steer how the error is classified, retried or logged.
 */
export class A2APerformativeNotRoutableError extends Error {
  public readonly code = 'A2A_PERFORMATIVE_NOT_ROUTABLE';
  public readonly performative: A2APerformative | 'unknown';
  constructor(performative: unknown) {
    const label =
      A2A_PERFORMATIVES.find((declared) => declared === performative) ?? ('unknown' as const);
    super(
      `[A2A_PERFORMATIVE_NOT_ROUTABLE] The A2A bridge does not route performative "${label}"; it routes only ${A2A_ROUTABLE_PERFORMATIVES.join(', ')}. Use "request" to ask the receiver to do or answer something`
    );
    this.name = 'A2APerformativeNotRoutableError';
    this.performative = label;
  }
}

export interface A2AMessage {
  a2a_version: string;
  header: {
    msg_id: string;
    parent_id?: string;
    sender: string;
    receiver?: string;
    conversation_id?: string;
    correlation_id?: string;
    performative: A2APerformative;
    timestamp?: string;
    signature?: string;
    sig_alg?: string;
    /**
     * NI-02 sender identity claim: the canonical NHI id
     * (`kyberion://agent/<tenant>/<org|_>/<slug>`, agent-identity.ts) of the sending
     * agent. Part of the HMAC-signed content (the whole header is signed —
     * see canonicalA2AEnvelopeContent), so within AA-03's same-host
     * integrity boundary the claim cannot be altered without breaking the
     * signature. Optional: legacy envelopes without it still verify.
     * Per-agent keys (a claim *proof* rather than a tamper-evident claim)
     * remain E4's public-key scope.
     */
    sender_nhi_id?: string;
    /**
     * NI-03 delegation-chain claim: the compact-serialized
     * {@link DelegationChain} (root-first `DelegationLink[]` JSON — see
     * delegation-chain.ts) recording who delegated the work this envelope
     * carries. Like `sender_nhi_id`, it sits inside the HMAC-signed content
     * (the whole header is signed), so within AA-03's same-host integrity
     * boundary the chain cannot be altered or stripped without breaking the
     * signature. Optional: legacy chain-less envelopes canonicalize (and
     * verify) byte-for-byte as before.
     */
    delegation_chain?: string;
  };
  payload: A2AMessagePayload;
}

/**
 * The wire payload is extensible, but common response fields have stable
 * types. Unknown extension fields remain opaque and are inspected only after
 * an explicit record/context guard in the bridge.
 */
export interface A2AMessagePayload {
  text?: string;
  /** Model reported by the provider for this response. */
  served_model?: string;
  runtime_id?: string;
  intent?: string;
  objective?: string;
  context?: Record<string, unknown>;
  [key: string]: unknown;
}

// AA-03: signing/verification delegate to the shared envelope-signature
// module (persistent host-local secret; per-process throwaway keys are gone).
// NI-02: canonicalization moved into that module (canonicalA2AEnvelopeContent)
// so the sender_nhi_id claim's signature coverage is defined next to the HMAC.
function envelopeContent(message: A2AMessage): string {
  return canonicalA2AEnvelopeContent(message);
}

export function signA2AMessage(message: A2AMessage): string {
  return signA2AContent(envelopeContent(message)).signature;
}

export function verifyA2ASignature(message: A2AMessage): boolean {
  return verifyA2AContent(envelopeContent(message), message.header.signature).valid;
}

/**
 * NI-02 verification side of the sender claim: the envelope's
 * `sender_nhi_id`, but only when the envelope carries a valid signature —
 * an unsigned or tampered claim is not exposed. Callers receiving a routed
 * message use this to attribute it to a durable identity.
 */
export function extractVerifiedSenderNhiId(message: A2AMessage): string | undefined {
  const claim = message.header.sender_nhi_id;
  if (!claim) return undefined;
  return verifyA2ASignature(message) ? claim : undefined;
}

/**
 * NI-03 verification side of the delegation-chain claim, mirroring
 * {@link extractVerifiedSenderNhiId}: the parsed chain from the envelope's
 * `delegation_chain` header, but only when the envelope carries a valid
 * signature — an unsigned, tampered, or malformed claim is not exposed.
 */
export function extractVerifiedDelegationChain(message: A2AMessage): DelegationChain | undefined {
  const claim = message.header.delegation_chain;
  if (!claim) return undefined;
  if (!verifyA2ASignature(message)) return undefined;
  return parseDelegationChain(claim) ?? undefined;
}

export class AgentBusyError extends Error {
  public readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 1000) {
    super(message);
    this.name = 'AgentBusyError';
    this.retryAfterMs = retryAfterMs;
  }
}

// In-process fallback semaphores
const GLOBAL_LIMIT = resolveBridgeInflightLimit('KYBERION_GLOBAL_INFLIGHT_LIMIT', 8);
const AGENT_LIMIT = resolveBridgeInflightLimit('KYBERION_AGENT_INFLIGHT_LIMIT', 2);

function resolveBridgeInflightLimit(name: string, fallback: number): number {
  const raw = getRegisteredEnvText(name);
  const result = parseInflightLimit(raw, fallback);
  if (result.invalid) {
    logger.warn(
      `[A2A_CAPACITY_CONFIG_INVALID] ${name}=${JSON.stringify(raw)} is outside 1..256 — using safe default ${fallback} | next: set a positive integer within the supported range | evidence: ${name}`
    );
  }
  return result.value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name;
  if (isRecord(error) && typeof error.name === 'string') return error.name;
  return undefined;
}

const globalSemaphore = new Semaphore(GLOBAL_LIMIT);
const agentSemaphores = new Map<string, Semaphore>();

function getAgentSemaphore(agentId: string): Semaphore {
  let sem = agentSemaphores.get(agentId);
  if (!sem) {
    sem = new Semaphore(AGENT_LIMIT);
    agentSemaphores.set(agentId, sem);
  }
  return sem;
}

class A2ABridgeImpl {
  private handles: Map<string, AgentHandle> = new Map();
  private responseHandlers: Map<string, ((envelope: A2AMessage) => void)[]> = new Map();
  private knownManifestIds: Set<string> | null = null;
  private runtimeContexts: Map<string, string> = new Map();

  /** Test seam: forget every agent handle, response handler and runtime context. */
  resetStateForTests(): void {
    this.handles.clear();
    this.responseHandlers.clear();
    this.knownManifestIds = null;
    this.runtimeContexts.clear();
  }

  /**
   * Route an A2A envelope to the target agent and return a result envelope.
   */
  async route(envelope: A2AMessage): Promise<A2AMessage> {
    const receiver = envelope.header.receiver;
    if (!receiver) {
      throw new Error('A2A message missing receiver');
    }

    // Security: Validate sender is a known agent (registered or has manifest)
    this.validateSender(envelope.header.sender, envelope.header.correlation_id);

    // AA-03 Task 2: staged signature requirement. warn (default) records
    // unsigned internal traffic in the audit chain; enforce rejects it.
    if (!envelope.header.signature) {
      const mode = resolveA2ASignatureMode();
      auditChain.record({
        agentId: envelope.header.sender,
        action: 'a2a_signature_missing',
        operation: 'route',
        result: mode === 'enforce' ? 'denied' : 'allowed',
        reason: `Unsigned A2A message ${envelope.header.msg_id} (mode: ${mode})`,
        correlationId: envelope.header.correlation_id,
      });
      if (mode === 'enforce') {
        recordGovernanceAction(envelope.header.sender, 'a2a_signature_missing', 'system', true);
        throw new Error(
          'A2A message rejected: unsigned messages are not accepted (KYBERION_A2A_SIGNATURE=enforce)'
        );
      }
    }

    // Security: Validate signature if present (internal messages are signed)
    if (envelope.header.signature) {
      try {
        if (!verifyA2ASignature(envelope)) {
          auditChain.record({
            agentId: envelope.header.sender,
            action: 'a2a_signature_invalid',
            operation: 'route',
            result: 'denied',
            reason: `Invalid signature on message ${envelope.header.msg_id}`,
            correlationId: envelope.header.correlation_id,
          });
          recordGovernanceAction(envelope.header.sender, 'a2a_signature_invalid', 'system', true);
          throw new Error('A2A message signature verification failed');
        }
      } catch (e: unknown) {
        if (e instanceof Error && e.message.includes('signature verification')) throw e;
        // Buffer length mismatch etc - treat as invalid
        throw new Error('A2A message signature malformed');
      }
    }

    // NI-02: sender identity claim. When present, the claim is checked
    // against the NI-01 registry through the shared actor-policy seam: warn
    // (default) audits an unregistered/retired/suspended sender identity and
    // allows; KYBERION_NHI_ACTOR=enforce rejects it (typed
    // NhiActorPolicyError + audit event). The claim counts as VERIFIED —
    // and is exposed downstream (audit metadata below,
    // extractVerifiedSenderNhiId for callers) — only when the envelope
    // signature validated above, since the claim is inside the signed content.
    const senderNhiClaim = envelope.header.sender_nhi_id;
    if (senderNhiClaim) {
      enforceNhiActorPolicy(senderNhiClaim, 'a2a-bridge.route.sender_nhi_id');
    }
    const verifiedSenderNhiId =
      senderNhiClaim && envelope.header.signature ? senderNhiClaim : undefined;

    // NI-03: delegation-chain claim. Presence is optional (legacy chain-less
    // envelopes route unchanged), but a PRESENT chain is validated before any
    // dispatch: a malformed serialization or an attenuation violation (a
    // child link granted more than its parent) is a bug, not a policy
    // choice, and fails closed regardless of KYBERION_* modes. Like the
    // sender claim, the chain counts as VERIFIED (exposed via
    // extractVerifiedDelegationChain / audit metadata) only when the
    // envelope signature validated, since it is inside the signed content.
    const delegationChainClaim = envelope.header.delegation_chain;
    let routedDelegationChain: DelegationChain | undefined;
    if (delegationChainClaim !== undefined) {
      const parsedChain = parseDelegationChain(delegationChainClaim);
      if (!parsedChain) {
        auditChain.record({
          agentId: envelope.header.sender,
          action: 'a2a_delegation_chain_invalid',
          operation: 'route',
          result: 'denied',
          reason: `Malformed delegation_chain header on message ${envelope.header.msg_id}`,
          correlationId: envelope.header.correlation_id,
        });
        recordGovernanceAction(
          envelope.header.sender,
          'a2a_delegation_chain_invalid',
          'system',
          true
        );
        throw new DelegationAttenuationError([
          `malformed delegation_chain header on message ${envelope.header.msg_id}`,
        ]);
      }
      const attenuation = validateChainAttenuation(parsedChain);
      if (!attenuation.ok) {
        auditChain.record({
          agentId: envelope.header.sender,
          action: 'a2a_delegation_attenuation_violation',
          operation: 'route',
          result: 'denied',
          reason: `Delegation attenuation violation on message ${envelope.header.msg_id}: ${attenuation.violations.join('; ')}`,
          correlationId: envelope.header.correlation_id,
        });
        recordGovernanceAction(
          envelope.header.sender,
          'a2a_delegation_attenuation_violation',
          'system',
          true
        );
        throw new DelegationAttenuationError(attenuation.violations);
      }
      routedDelegationChain = parsedChain;
    }
    const verifiedDelegationChain =
      routedDelegationChain && envelope.header.signature ? routedDelegationChain : undefined;

    // Refuse a performative the bridge cannot honour before any spawn,
    // conversation turn or prompt: running a `propose`, `accept`, `reject` or
    // `result` as an ask would give it a meaning it does not have here. The
    // refusal is attributable only when signed, so only a signed envelope
    // counts as a governance violation against its sender.
    const performative: unknown = envelope.header.performative;
    if (!isA2ARoutablePerformative(performative)) {
      const refusal = new A2APerformativeNotRoutableError(performative);
      auditChain.record({
        agentId: envelope.header.sender,
        action: 'a2a_performative_not_routable',
        operation: 'route',
        result: 'denied',
        reason: `Performative "${refusal.performative}" on message ${envelope.header.msg_id} is not routable`,
        correlationId: envelope.header.correlation_id,
        metadata: {
          receiver,
          performative: refusal.performative,
          signed: Boolean(envelope.header.signature),
        },
      });
      if (envelope.header.signature) {
        recordGovernanceAction(
          envelope.header.sender,
          'a2a_performative_not_routable',
          'system',
          true
        );
      }
      throw refusal;
    }

    // Parse receiver
    const { agentId, provider: receiverProvider } = this.parseReceiver(receiver);
    const payloadProvider = this.extractProvider(envelope.payload);
    const provider = payloadProvider || receiverProvider;
    const securityScope = this.extractSecurityScope(envelope.payload);
    if (securityScope) {
      const scopeErrors = validateContextSecurityScope(securityScope);
      if (scopeErrors.length > 0) {
        throw new Error(`[A2A_SCOPE_INVALID] ${scopeErrors.join('; ')}`);
      }
      if (provider) {
        const egress = validateReasoningEgress(securityScope, provider);
        if (!egress.allowed) throw new Error(egress.reason);
      }
    }
    const correlationId = this.resolveCorrelationId(envelope);
    const taskModelHint = this.extractTaskModelHint(envelope.payload);
    const dispatchTimeoutMs = this.extractDispatchTimeoutMs(envelope.payload);
    const taskContractValidation = this.validateTaskContractPayload(envelope.payload);
    if (!taskContractValidation.valid) {
      auditChain.record({
        agentId: envelope.header.sender,
        action: 'a2a_task_contract_invalid',
        operation: 'route',
        result: 'denied',
        reason: `Invalid A2A task contract on message ${envelope.header.msg_id}: ${taskContractValidation.errors.join('; ')}`,
      });
      recordGovernanceAction(envelope.header.sender, 'a2a_task_contract_invalid', 'system', true);
      throw new Error(
        `A2A task contract validation failed: ${taskContractValidation.errors.join('; ')}`
      );
    }

    // Security: Only spawn agents that have a manifest (whitelist)
    const runtimeContextKey = this.getRuntimeContextKey(envelope.payload);
    const handle = await this.ensureAgent(agentId, provider, envelope.payload, runtimeContextKey);
    const conversationId = envelope.header.conversation_id;
    const contextMode = this.extractContextMode(envelope.payload, Boolean(conversationId));
    if (contextMode === 'fresh') {
      await this.resetAgentContext(agentId);
    }

    // Extract prompt from payload
    const rawPrompt = this.buildPromptFromPayload(envelope.payload);
    let runtimePrompt = rawPrompt;
    let rehydrated = false;
    const payloadRecord = isRecord(envelope.payload) ? envelope.payload : undefined;
    const payloadContext = isRecord(payloadRecord?.context) ? payloadRecord.context : undefined;

    const storageConversationId = conversationId
      ? this.scopeConversationId(conversationId, securityScope)
      : undefined;
    const missionId =
      typeof payloadContext?.mission_id === 'string'
        ? payloadContext.mission_id.toUpperCase()
        : undefined;

    // Keep per-turn attribution on the ask. A resident role can serve multiple tasks.
    const routingTaskId =
      securityScope?.task_id ?? payloadContext?.task_id ?? payloadContext?.work_item_id;
    const routingContext = {
      ...(typeof routingTaskId === 'string' ? { taskId: routingTaskId } : {}),
      ...(typeof payloadContext?.team_role === 'string'
        ? { teamRole: payloadContext.team_role }
        : {}),
    };

    if (storageConversationId) {
      const history = readConversationHistory(storageConversationId);
      if (contextMode !== 'fresh' && history && history.length > 0) {
        const lastTurn = history[history.length - 1];
        const currentSessionId =
          typeof handle?.getRecord === 'function' ? handle.getRecord()?.sessionId || null : null;
        if (
          lastTurn.provider_session_id &&
          currentSessionId &&
          lastTurn.provider_session_id !== currentSessionId
        ) {
          const rehydrationPrefix = rehydrateConversation(storageConversationId);
          if (rehydrationPrefix) {
            runtimePrompt = rehydrationPrefix + rawPrompt;
            rehydrated = true;
            logger.info(
              `[A2A_BRIDGE] Rehydrating conversation ${conversationId} due to session change from ${lastTurn.provider_session_id} to ${currentSessionId}`
            );
          }
        }
      }

      await appendConversationTurn(storageConversationId, {
        sender: envelope.header.sender,
        receiver: agentId,
        performative,
        prompt: rawPrompt,
        missionId,
      });
    }

    logger.info(`[A2A_BRIDGE] Routing to ${agentId}: "${runtimePrompt.slice(0, 80)}..."`);

    try {
      emitMissionOrchestrationObservation({
        decision: 'a2a_message_routed',
        mission_id: missionId,
        requested_by: envelope.header.sender,
        agent_id: agentId,
        sender: envelope.header.sender,
        receiver: agentId,
        team_role:
          typeof payloadContext?.team_role === 'string' ? payloadContext.team_role : undefined,
        channel: typeof payloadContext?.channel === 'string' ? payloadContext.channel : undefined,
        thread: typeof payloadContext?.thread === 'string' ? payloadContext.thread : undefined,
        correlation_id: correlationId,
        performative,
        intent: typeof payloadRecord?.intent === 'string' ? payloadRecord.intent : undefined,
        prompt_excerpt: runtimePrompt.slice(0, 240),
      });
    } catch (error: unknown) {
      logger.warn(
        `[A2A_BRIDGE] Failed to record orchestration observation: ${errorMessage(error)}`
      );
    }

    // Audit log the routing
    auditChain.record({
      agentId: envelope.header.sender,
      action: 'a2a_route',
      operation: `delegate_to:${agentId}`,
      result: 'completed',
      metadata: {
        receiver: agentId,
        performative,
        correlation_id: correlationId,
        // NI-02: durable identity attribution for the routed message, only
        // when the claim was covered by a valid signature.
        ...(verifiedSenderNhiId ? { sender_nhi_id: verifiedSenderNhiId } : {}),
        // NI-03: delegation attribution (root principal + chain depth), only
        // when the chain claim was covered by a valid signature.
        ...(verifiedDelegationChain && verifiedDelegationChain.length > 0
          ? {
              delegation_root_actor: verifiedDelegationChain[0].actor,
              delegation_chain_length: verifiedDelegationChain.length,
            }
          : {}),
      },
    });
    recordGovernanceAction(envelope.header.sender, 'a2a_route', agentId, false);

    // Ask the agent
    let responseText: string;
    let servedModel: string | undefined;
    const onServedModel = (model: string): void => {
      servedModel = model;
    };
    try {
      try {
        const result = await askAgentRuntimeViaDaemon({
          agentId,
          prompt: runtimePrompt,
          requestedBy: 'a2a_bridge',
          correlationId,
          ...routingContext,
          ...(dispatchTimeoutMs ? { timeoutMs: dispatchTimeoutMs } : {}),
          ...(taskModelHint ? { taskModelHint } : {}),
          ...(missionId ? { missionId } : {}),
        });
        responseText = result.text;
        servedModel = result.served_model;
      } catch (err: unknown) {
        const errorDetail =
          isRecord(err) && isRecord(err.errorDetail) ? err.errorDetail : undefined;
        if (errorDetail?.type === 'busy') {
          const retryAfterMs =
            typeof errorDetail.retry_after_ms === 'number' &&
            Number.isFinite(errorDetail.retry_after_ms) &&
            errorDetail.retry_after_ms > 0
              ? errorDetail.retry_after_ms
              : 1000;
          throw new AgentBusyError(errorMessage(err), retryAfterMs);
        }
        if (errorName(err) === 'AgentRuntimeCrashedError') {
          logger.warn(
            `[A2A_BRIDGE] Crash detected during ask. Re-ensuring agent and retrying with rehydrated prompt...`
          );
          await this.ensureAgent(agentId, provider, envelope.payload, runtimeContextKey);
          const rehydrationPrefix = storageConversationId
            ? rehydrateConversation(storageConversationId)
            : '';
          const retriedPrompt = rehydrationPrefix ? rehydrationPrefix + rawPrompt : runtimePrompt;
          rehydrated = true;

          appendSupervisorEvent({
            decision: 'a2a_conversation_rehydrated',
            conversation_id: conversationId || 'NONE',
            agent_id: agentId,
            mission_id: missionId || 'NONE',
          });

          const result = await askAgentRuntimeViaDaemon({
            agentId,
            prompt: retriedPrompt,
            requestedBy: 'a2a_bridge',
            correlationId,
            ...routingContext,
            ...(dispatchTimeoutMs ? { timeoutMs: dispatchTimeoutMs } : {}),
            ...(taskModelHint ? { taskModelHint } : {}),
            ...(missionId ? { missionId } : {}),
          });
          responseText = result.text;
          servedModel = result.served_model;
        } else {
          throw err;
        }
      }
    } catch (daemonErr: unknown) {
      if (daemonErr instanceof AgentBusyError) throw daemonErr;
      // Approval is a durable suspension, never daemon unavailability. Running
      // the same task in-process would create a second effect attempt.
      if (isAgentRuntimeApprovalPendingError(daemonErr)) throw daemonErr;
      if (isSupervisorRemoteError(daemonErr)) throw daemonErr;
      if (isUncertainSupervisorTransportFailure(errorMessage(daemonErr))) throw daemonErr;
      const daemonFailure = errorMessage(daemonErr);
      if (
        !daemonFailure.includes('[SUPERVISOR_PREASK_FAILED]') ||
        daemonFailure.includes('invalid_supervisor_response')
      )
        throw daemonErr;

      // Fallback in-process route with Semaphore limits
      const agentSem = getAgentSemaphore(agentId);
      if (
        globalSemaphore.getActiveCount() >= GLOBAL_LIMIT ||
        agentSem.getActiveCount() >= AGENT_LIMIT
      ) {
        throw new AgentBusyError(
          `In-process capacity exceeded for ${agentId}. Global: ${globalSemaphore.getActiveCount()}/${GLOBAL_LIMIT}, Agent: ${agentSem.getActiveCount()}/${AGENT_LIMIT}`
        );
      }

      try {
        responseText = await globalSemaphore.run(() =>
          agentSem.run(() =>
            askAgentRuntime(agentId, runtimePrompt, 'a2a_bridge', {
              correlationId,
              onServedModel,
              ...routingContext,
              ...(taskModelHint ? { taskModelHint } : {}),
              ...(missionId ? { missionId } : {}),
            })
          )
        );
      } catch (inProcessErr: unknown) {
        if (errorName(inProcessErr) === 'AgentRuntimeCrashedError') {
          logger.warn(
            `[A2A_BRIDGE] Crash detected during in-process ask. Re-ensuring agent and retrying with rehydrated prompt...`
          );
          await this.ensureAgent(agentId, provider, envelope.payload, runtimeContextKey);
          const rehydrationPrefix = storageConversationId
            ? rehydrateConversation(storageConversationId)
            : '';
          const retriedPrompt = rehydrationPrefix ? rehydrationPrefix + rawPrompt : runtimePrompt;
          rehydrated = true;

          appendSupervisorEvent({
            decision: 'a2a_conversation_rehydrated',
            conversation_id: conversationId || 'NONE',
            agent_id: agentId,
            mission_id: missionId || 'NONE',
          });

          servedModel = undefined;
          responseText = await globalSemaphore.run(() =>
            agentSem.run(() =>
              askAgentRuntime(agentId, retriedPrompt, 'a2a_bridge', {
                correlationId,
                onServedModel,
                ...routingContext,
                ...(taskModelHint ? { taskModelHint } : {}),
                ...(missionId ? { missionId } : {}),
              })
            )
          );
        } else {
          throw inProcessErr;
        }
      }
    }

    // Build signed response envelope
    const response: A2AMessage = {
      a2a_version: envelope.a2a_version || '1.0',
      header: {
        msg_id: `RES-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        parent_id: envelope.header.msg_id,
        sender: agentId,
        receiver: envelope.header.sender,
        conversation_id: envelope.header.conversation_id,
        correlation_id: correlationId,
        performative: 'result',
        timestamp: nowIso(),
      },
      payload: {
        text: responseText,
        ...(servedModel ? { served_model: servedModel } : {}),
        ...(rehydrated ? { metadata: { rehydrated: true } } : {}),
      },
    };
    // NI-02: stamp the responding agent's durable identity (NI-01 attaches
    // it to the runtime registry record at spawn) BEFORE signing, so the
    // claim is covered by the HMAC. Optional chaining: registry doubles/
    // mocks without the NI-01 accessor simply produce a claim-less envelope.
    const responderNhiId = agentRegistry.getRuntimeIdentity?.(agentId);
    if (responderNhiId) response.header.sender_nhi_id = responderNhiId;
    // NI-03: echo the (already-validated) request chain onto the signed
    // result envelope, so the chain survives the round trip under the
    // response's own HMAC and the caller can attribute the result to the
    // full delegation path.
    if (routedDelegationChain) {
      response.header.delegation_chain = serializeDelegationChain(routedDelegationChain);
    }
    response.header.signature = signA2AMessage(response);
    response.header.sig_alg = 'hmac-sha256';

    if (storageConversationId) {
      const providerSessionId =
        typeof handle?.getRecord === 'function'
          ? handle.getRecord()?.sessionId || undefined
          : undefined;
      await appendConversationTurn(storageConversationId, {
        sender: agentId,
        receiver: envelope.header.sender,
        performative: 'result',
        result: responseText,
        provider_session_id: providerSessionId,
        missionId,
      });
    }

    // Notify handlers
    const handlers = this.responseHandlers.get(envelope.header.sender) || [];
    for (const handler of handlers) {
      try {
        handler(response);
      } catch (err: unknown) {
        logger.warn(`[A2A_BRIDGE] Response handler failed: ${errorMessage(err)}`);
      }
    }

    return response;
  }

  onResponse(agentId: string, handler: (envelope: A2AMessage) => void): void {
    const existing = this.responseHandlers.get(agentId) || [];
    existing.push(handler);
    this.responseHandlers.set(agentId, existing);
  }

  /**
   * Auto-spawn an agent ONLY if it has a manifest (whitelist enforcement).
   */
  async ensureAgent(
    agentId: string,
    provider?: AgentProvider,
    payload?: unknown,
    runtimeContextKey = 'default'
  ): Promise<AgentHandle> {
    this.syncCachedHandle(agentId);

    const securityScope = this.extractSecurityScope(payload);
    let payloadRecord = isRecord(payload) ? payload : undefined;
    let payloadContext = isRecord(payloadRecord?.context) ? payloadRecord.context : undefined;
    const missionId =
      typeof payloadContext?.mission_id === 'string' ? payloadContext.mission_id : undefined;
    const teamRole =
      typeof payloadContext?.team_role === 'string' ? payloadContext.team_role : undefined;
    const canonicalAssignment =
      missionId && teamRole ? readMissionTeamSelectionDispatch({ missionId, teamRole }) : null;
    if (canonicalAssignment) {
      const transportProvider = this.extractProvider(payload) || provider;
      const transportModelId = this.extractProviderModelId(payload);
      if (
        canonicalAssignment.agent_id !== agentId ||
        (transportProvider && transportProvider !== canonicalAssignment.provider) ||
        (transportModelId && transportModelId !== canonicalAssignment.modelId)
      ) {
        throw new Error(
          '[AGENT_SELECTION_STALE] A2A target does not match the canonical mission role assignment'
        );
      }
      payloadContext = {
        ...payloadContext,
        provider: canonicalAssignment.provider,
        provider_model_id: canonicalAssignment.modelId,
        requested_selection: canonicalAssignment.requested_selection,
        required_capabilities: canonicalAssignment.required_capabilities,
        selection_resolution: canonicalAssignment.selection_resolution,
      };
      payloadRecord = { ...payloadRecord, context: payloadContext };
      payload = payloadRecord;
    }
    const runtimeMissionId =
      securityScope?.mission_id ||
      (typeof payloadContext?.mission_id === 'string' ? payloadContext.mission_id : undefined);
    const runtimeScope = securityScope
      ? {
          scope_kind: 'mission' as const,
          tier: securityScope.write_tier,
          ...(securityScope.tenant_slug || securityScope.tenant_id
            ? { tenant_slug: securityScope.tenant_slug || securityScope.tenant_id }
            : {}),
          ...(securityScope.organization_id
            ? { organization_id: securityScope.organization_id }
            : {}),
          ...(securityScope.project_id ? { project_id: securityScope.project_id } : {}),
          mission_id: securityScope.mission_id,
        }
      : undefined;

    const supervisorHandle = getAgentRuntimeHandle(agentId);
    const existing = supervisorHandle || this.handles.get(agentId);
    const requestedProvider = this.extractProvider(payload) || provider;
    const requestedModelId = this.extractProviderModelId(payload);
    const requestedSelectionInput =
      payloadContext?.requested_selection !== undefined
        ? payloadContext.requested_selection
        : payloadRecord?.requested_selection;
    const requestedSelection =
      requestedSelectionInput === undefined
        ? undefined
        : parseAgentRequestedSelection(requestedSelectionInput);
    if (
      requestedSelection?.mode === 'fixed' &&
      requestedSelection.agent_id &&
      requestedSelection.agent_id !== agentId
    ) {
      throw new Error(
        '[AGENT_SELECTION_IDENTITY_CONFLICT] Fixed agent identity does not match the A2A receiver'
      );
    }
    const requiredCapabilities = requestedSelection
      ? this.extractRequiredCapabilities(payload)
      : undefined;
    // Explicit contracts are checked even when a cached runtime could otherwise be reused.
    const explicitManifest = requestedSelection ? getAgentManifest(agentId) : undefined;
    if (requestedSelection && !explicitManifest) {
      throw new Error(
        '[AGENT_SELECTION_IDENTITY_UNAVAILABLE] Selected agent has no manifest: ' + agentId
      );
    }
    const explicitHint = explicitManifest
      ? resolveAgentSelectionHints(explicitManifest, provider)
      : undefined;
    const taskModelHint = this.extractTaskModelHint(payload);
    const routedModelId = requestedSelection
      ? resolveAgentLifecycleModelId({
          modelId: requestedModelId || requestedSelection.model_id || explicitHint?.modelId,
          runtimeMetadata: {
            requested_selection: requestedSelection,
            task_model_hint: taskModelHint,
          },
        })
      : requestedModelId;
    const explicitTarget =
      requestedSelection && explicitHint
        ? resolveAgentProviderTarget({
            preferredProvider:
              requestedProvider || requestedSelection.provider || explicitHint.provider,
            preferredModelId: routedModelId,
            selectionMode: requestedSelection.mode,
            fixedProvider:
              requestedSelection.mode === 'fixed' ? requestedSelection.provider : undefined,
            fixedModelId:
              requestedSelection.mode === 'fixed' ? requestedSelection.model_id : undefined,
            fallbackProviders: explicitManifest?.selection_hints?.fallback_providers,
            requiredCapabilities,
          })
        : undefined;
    if (
      requestedSelection?.mode === 'fixed' &&
      getRegisteredEnvText('KYBERION_TASK_MODEL_ROUTING')?.toLowerCase() === 'enforce' &&
      taskModelHint?.model_id &&
      explicitTarget?.modelId !== taskModelHint.model_id
    ) {
      throw new Error(
        '[AGENT_SELECTION_ROUTING_CONFLICT] Enforced task model is incompatible with the fixed provider/model selection'
      );
    }
    const expectedProvider = explicitTarget?.provider || requestedProvider;
    const expectedModelId = explicitTarget?.modelId || requestedModelId;
    const requestedBackend = resolveAgentRuntimeLaunchMode({
      runtimeBackend: this.extractRuntimeBackend(payload),
    });
    const existingHandleRecord =
      existing && typeof existing.getRecord === 'function' ? existing.getRecord() : undefined;
    const existingRecord = existingHandleRecord || agentRegistry.get(agentId);
    const existingBackend =
      parseAgentRuntimeLaunchMode(existingRecord?.metadata?.runtime_backend) || 'pipe';
    const existingSelectionInput = existingRecord?.metadata?.requested_selection;
    const existingSelection =
      existingSelectionInput === undefined
        ? undefined
        : parseAgentRequestedSelection(existingSelectionInput);
    const selectionContractMatches =
      JSON.stringify(existingSelection) === JSON.stringify(requestedSelection) &&
      (!requestedSelection ||
        JSON.stringify(existingRecord?.metadata?.required_capabilities || []) ===
          JSON.stringify(requiredCapabilities || []));
    const runtimeMatches =
      (!expectedProvider || existingRecord?.provider === expectedProvider) &&
      (!expectedModelId || existingRecord?.modelId === expectedModelId) &&
      existingBackend === requestedBackend;
    const localRuntimeContext = this.runtimeContexts.get(agentId);
    const untrackedSelectedRuntime = Boolean(
      existing && localRuntimeContext === undefined && (requestedSelection || existingSelection)
    );
    const canAdoptPrewarmedRuntime = Boolean(
      untrackedSelectedRuntime &&
      requestedSelection &&
      runtimeMissionId &&
      teamRole &&
      runtimeMatches &&
      selectionContractMatches &&
      ['ready', 'busy', 'booting'].includes(existingRecord?.status || '') &&
      parseAgentRuntimeLaunchMode(existingRecord?.metadata?.runtime_backend) === requestedBackend &&
      existingRecord?.metadata?.execution_mode ===
        (this.extractExecutionMode(payload) || 'default') &&
      (existingRecord?.missionId || existingRecord?.metadata?.mission_id) === runtimeMissionId &&
      existingRecord?.metadata?.team_role === teamRole &&
      existingRecord?.metadata?.runtime_owner_id === runtimeMissionId &&
      existingRecord?.metadata?.runtime_owner_type === 'mission'
    );
    if (untrackedSelectedRuntime && !canAdoptPrewarmedRuntime) {
      throw new Error(
        '[AGENT_SELECTION_RUNTIME_CONFLICT] An untracked runtime cannot be adopted without matching persisted mission, role, owner, execution and selection contracts'
      );
    }
    // A verified prewarm still enters lifecycle ensure below. It is never adopted
    // solely from this process's empty context cache, and is never shut down here.
    const reserveSelection = (
      targetProvider = expectedProvider,
      targetModelId = expectedModelId
    ): void => {
      if (missionId && teamRole) {
        reserveMissionTeamSelectionDispatch({
          executionRoute: 'agent_runtime',
          missionId,
          teamRole,
          agentId,
          provider: targetProvider,
          modelId: targetModelId,
          expectedRequestedSelection: canonicalAssignment?.requested_selection || null,
        });
      }
    };
    if (existing && this.runtimeContexts.get(agentId) === runtimeContextKey) {
      const record = agentRegistry.get(agentId);
      if (record && ['ready', 'busy', 'booting'].includes(record.status)) {
        // A live runtime on a demoted provider (rate limit / repeated failure)
        // must not be reused — fall through to the recreate path so the spawn
        // below re-resolves the provider dynamically.
        const providerDemoted = listDemotedProviders().includes(record.provider);
        if (
          requestedSelection &&
          ((runtimeMissionId &&
            (existingRecord?.missionId || existingRecord?.metadata?.mission_id) !==
              runtimeMissionId) ||
            (teamRole && existingRecord?.metadata?.team_role !== teamRole))
        ) {
          throw new Error(
            '[AGENT_SELECTION_RUNTIME_CONFLICT] A live selected runtime belongs to a different mission or team role'
          );
        }
        if (
          !providerDemoted &&
          runtimeMatches &&
          (selectionContractMatches || !requestedSelection)
        ) {
          reserveSelection();
          this.handles.set(agentId, existing);
          return existing;
        }
        if (requestedSelection || existingSelection) {
          if (providerDemoted || !runtimeMatches) {
            throw new Error(
              '[AGENT_SELECTION_RUNTIME_CONFLICT] A live runtime has a different or unavailable target; stop it explicitly before changing selection'
            );
          }
          // Same target with a changed contract: let lifecycle retain the new
          // metadata without shutting down an active turn.
        } else {
          reserveSelection();
          logger.info(
            `[A2A_BRIDGE] Recreating ${agentId}: ${
              providerDemoted
                ? `provider ${record.provider} is demoted`
                : existingBackend !== requestedBackend
                  ? `runtime backend changed (${existingBackend} → ${requestedBackend})`
                  : 'runtime target changed'
            }.`
          );
          try {
            await shutdownAgentRuntimeViaDaemon(agentId, 'a2a_bridge');
          } catch (_) {
            await stopAgentRuntime(agentId, 'a2a_bridge');
          }
          this.handles.delete(agentId);
          this.runtimeContexts.delete(agentId);
        }
      }
    }

    if (
      existing &&
      this.runtimeContexts.get(agentId) !== runtimeContextKey &&
      !canAdoptPrewarmedRuntime
    ) {
      if (
        (requestedSelection || existingSelection) &&
        (!runtimeContextKey.startsWith('workitem:') || existingRecord?.status === 'busy')
      ) {
        throw new Error(
          '[AGENT_SELECTION_RUNTIME_CONFLICT] A live selected runtime has a different execution context; stop it explicitly before changing context'
        );
      }
      reserveSelection();
      logger.info(`[A2A_BRIDGE] Recreating ${agentId} for runtime context ${runtimeContextKey}`);
      try {
        await shutdownAgentRuntimeViaDaemon(agentId, 'a2a_bridge');
      } catch (_) {
        await stopAgentRuntime(agentId, 'a2a_bridge');
      }
      this.handles.delete(agentId);
      this.runtimeContexts.delete(agentId);
    }

    // Security: Only spawn agents with a known manifest
    const manifest = getAgentManifest(agentId);
    if (!manifest) {
      recordGovernanceAction(agentId, 'a2a_spawn_denied', 'no_manifest', true);
      throw new Error(
        `Cannot auto-spawn "${agentId}": no agent manifest found. Add knowledge/product/agents/${agentId}.agent.md to allow.`
      );
    }

    const manifestHint = resolveAgentSelectionHints(manifest, provider);
    const hasExplicitRuntimeTarget = Boolean(requestedProvider && requestedModelId);
    const hinted = requestedProvider
      ? {
          provider: requestedProvider,
          modelId: requestedModelId || manifestHint.modelId,
        }
      : manifestHint;
    // Dynamic-selection alignment: run the static hint through the provider
    // resolver so a demoted backend (rate limit reported into the shared
    // provider-health registry) fails over per the profile's strategy instead
    // of being spawned verbatim.
    const dynamicTarget =
      explicitTarget ||
      resolveAgentProviderTarget({
        preferredProvider: hinted.provider,
        preferredModelId: hinted.modelId,
        providerStrategy: hasExplicitRuntimeTarget
          ? 'strict'
          : manifest.selection_hints?.provider_strategy,
        fallbackProviders: manifest.selection_hints?.fallback_providers,
        requiredCapabilities: manifest.capabilities,
      });
    const resolvedProvider = dynamicTarget.provider as AgentProvider;
    // A mission assignment is a concrete provider/model target, not merely a
    // preference hint. Keep the requested model when the provider remains the
    // requested provider; the resolver may still fail over the provider when
    // health policy requires it.
    const resolvedModelId =
      !requestedSelection &&
      requestedProvider &&
      requestedModelId &&
      resolvedProvider === requestedProvider
        ? requestedModelId
        : dynamicTarget.modelId;
    if (resolvedProvider !== hinted.provider) {
      logger.info(
        `[A2A_BRIDGE] Provider failover for ${agentId}: ${hinted.provider} → ${resolvedProvider} (${dynamicTarget.strategy})`
      );
    }
    // Reserve only after pure preflight; a rejected selection must not mark a launch.
    reserveSelection(resolvedProvider, resolvedModelId);
    const cwd = this.resolveSpawnCwd(
      agentId,
      resolvedProvider,
      manifest.systemPrompt,
      payload,
      runtimeContextKey
    );

    const spawnOptions = {
      agentId,
      provider: resolvedProvider,
      modelId: resolvedModelId,
      runtimeBackend: requestedBackend,
      ...(runtimeMissionId ? { missionId: runtimeMissionId } : {}),
      ...(runtimeScope ? { scope: runtimeScope } : {}),
      systemPrompt: manifest.systemPrompt,
      capabilities: manifest.capabilities,
      cwd,
      requestedBy: 'a2a_bridge',
      runtimeOwnerId:
        typeof payloadContext?.mission_id === 'string' ? payloadContext.mission_id : agentId,
      runtimeOwnerType: typeof payloadContext?.mission_id === 'string' ? 'mission' : 'agent',
      runtimeMetadata: {
        lease_kind: 'a2a',
        runtime_backend: requestedBackend,
        execution_mode: this.extractExecutionMode(payload) || 'default',
        mission_id:
          typeof payloadContext?.mission_id === 'string' ? payloadContext.mission_id : undefined,
        team_role:
          typeof payloadContext?.team_role === 'string' ? payloadContext.team_role : undefined,
        channel: typeof payloadContext?.channel === 'string' ? payloadContext.channel : undefined,
        thread: typeof payloadContext?.thread === 'string' ? payloadContext.thread : undefined,
        correlation_id:
          typeof payloadContext?.correlation_id === 'string'
            ? payloadContext.correlation_id
            : undefined,
        // Mission assignments are concrete runtime targets. Do not run the
        // lifecycle's capability-based provider resolver a second time and
        // silently replace an explicitly assigned provider/model.
        ...(hasExplicitRuntimeTarget && !requestedSelection
          ? { provider_strategy: 'strict', skip_provider_resolution: true }
          : {}),
        ...(requestedSelection
          ? {
              requested_selection: requestedSelection,
              required_capabilities: requiredCapabilities || [],
              selection_resolution:
                payloadContext?.selection_resolution ?? payloadRecord?.selection_resolution,
              fallback_providers: manifest.selection_hints?.fallback_providers,
            }
          : {}),
        task_model_hint: taskModelHint,
        // Preserve the task's permission contract across the daemon boundary.
        // The runtime resolves this request against the live WorkItem before
        // installing any tools; transport metadata is never itself a grant.
        ...(typeof payloadContext?.capability_profile === 'string'
          ? { capability_profile: payloadContext.capability_profile }
          : {}),
        ...(typeof payloadContext?.work_item_id === 'string'
          ? { work_item_id: payloadContext.work_item_id }
          : {}),
        ...(typeof payloadContext?.task_id === 'string' ? { task_id: payloadContext.task_id } : {}),
        ...(typeof payloadContext?.lease_id === 'string'
          ? { lease_id: payloadContext.lease_id }
          : {}),
        intent: typeof payloadRecord?.intent === 'string' ? payloadRecord.intent : undefined,
      },
    } as const;
    let handle: AgentHandle;
    try {
      const snapshot = await ensureAgentRuntimeViaDaemon(toSupervisorEnsurePayload(spawnOptions));
      handle = createSupervisorBackedAgentHandle(agentId, 'a2a_bridge', snapshot);
    } catch (_) {
      handle = await ensureAgentRuntime(spawnOptions);
    }
    this.handles.set(agentId, handle);
    this.runtimeContexts.set(agentId, runtimeContextKey);
    logger.info(`[A2A_BRIDGE] Auto-spawned agent: ${agentId} (manifest-verified)`);
    return handle;
  }

  private async resetAgentContext(agentId: string): Promise<void> {
    appendSupervisorEvent({
      decision: 'agent_runtime_context_reset_requested',
      agent_id: agentId,
      requested_by: 'a2a_bridge',
    });
    try {
      await refreshAgentRuntimeViaDaemon(agentId, 'a2a_bridge');
    } catch (_) {
      await refreshAgentRuntime(agentId, 'a2a_bridge');
    }
    appendSupervisorEvent({
      decision: 'agent_runtime_context_reset_completed',
      agent_id: agentId,
      requested_by: 'a2a_bridge',
    });
  }

  private syncCachedHandle(agentId: string): void {
    const supervisorHandle = getAgentRuntimeHandle(agentId);
    if (!supervisorHandle) {
      this.handles.delete(agentId);
      this.runtimeContexts.delete(agentId);
      return;
    }
    this.handles.set(agentId, supervisorHandle);
  }

  private validateSender(sender: string, correlationId?: string): void {
    // Allow registered agents
    if (agentRegistry.get(sender)) return;
    // Allow agents with manifests
    if (getAgentManifest(sender)) return;
    // Allow internal senders (chronos-mirror, etc.)
    if (sender.startsWith('kyberion:')) return;

    // AA-03 Task 2.3: unknown senders are recorded (warn) or rejected
    // (enforce). External gateway senders should be present in the manifest
    // catalog or the kyberion: namespace; anything else is suspicious.
    const mode = resolveA2ASignatureMode();
    logger.warn(`[A2A_BRIDGE] Unknown sender: ${sender} (mode: ${mode})`);
    auditChain.record({
      agentId: sender,
      action: 'a2a_unknown_sender',
      operation: 'route',
      result: mode === 'enforce' ? 'denied' : 'allowed',
      reason: `Sender ${sender} has no registry entry or manifest`,
      correlationId,
    });
    if (mode === 'enforce') {
      recordGovernanceAction(sender, 'a2a_unknown_sender', 'system', true);
      throw new Error(
        `A2A message rejected: unknown sender ${sender} (KYBERION_A2A_SIGNATURE=enforce)`
      );
    }
  }

  private parseReceiver(receiver: string): { agentId: string; provider?: AgentProvider } {
    const parts = receiver.split(':');
    if (parts.length >= 3 && parts[0] === 'kyberion') {
      const provider = parts[2] as AgentProvider;
      const agentId = `${provider}-${parts[1]}`;
      return { agentId, provider };
    }
    return { agentId: receiver };
  }

  private getRuntimeContextKey(payload: unknown): string {
    const executionMode = this.extractExecutionMode(payload);
    if (executionMode === 'workitem' && isRecord(payload) && isRecord(payload.context)) {
      // A reused process must not retain a previous task's tools, lease or
      // authority. Re-dispatch of the same contract remains reusable.
      const context = payload.context;
      return `workitem:${crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            work_item_id: context.work_item_id,
            capability_profile: context.capability_profile,
            lease_id: context.lease_id,
            security_scope: context.security_scope,
          })
        )
        .digest('hex')}`;
    }
    return executionMode === 'conversation' ? 'conversation' : 'default';
  }

  private extractExecutionMode(payload: unknown): string | undefined {
    if (!isRecord(payload)) return undefined;
    const context = isRecord(payload.context) ? payload.context : undefined;
    const executionMode = context?.execution_mode;
    return typeof executionMode === 'string' ? executionMode : undefined;
  }

  /** Optional per-message launch substrate: `pipe` | `pane`. */
  private extractRuntimeBackend(payload: unknown): AgentRuntimeLaunchMode | undefined {
    if (!isRecord(payload)) return undefined;
    const top = parseAgentRuntimeLaunchMode(payload.runtime_backend);
    if (top) return top;
    const context = isRecord(payload.context) ? payload.context : undefined;
    return parseAgentRuntimeLaunchMode(context?.runtime_backend);
  }

  private extractSecurityScope(payload: unknown): ContextSecurityScope | undefined {
    if (!isRecord(payload)) return undefined;
    const context = isRecord(payload.context) ? payload.context : undefined;
    const scope = context?.security_scope;
    return scope && typeof scope === 'object' ? (scope as ContextSecurityScope) : undefined;
  }

  private scopeConversationId(
    conversationId: string,
    securityScope?: ContextSecurityScope
  ): string {
    if (!securityScope) return conversationId;
    const fingerprint = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          tenant_id: securityScope.tenant_id,
          organization_id: securityScope.organization_id || null,
          project_id: securityScope.project_id || null,
          mission_id: securityScope.mission_id,
          participant_id: securityScope.participant_id || null,
          read_tiers: [...securityScope.read_tiers].sort(),
          write_tier: securityScope.write_tier,
          purpose: securityScope.purpose,
        })
      )
      .digest('hex')
      .slice(0, 16);
    return `${conversationId.slice(0, 110)}.${fingerprint}`;
  }

  private extractTaskModelHint(payload: unknown): TaskModelHint | undefined {
    if (!isRecord(payload)) return undefined;
    const record = payload;
    const context = isRecord(record.context) ? record.context : undefined;
    const candidate =
      record.task_model_hint ||
      record.model_hint ||
      context?.task_model_hint ||
      context?.model_hint;
    if (!candidate || typeof candidate !== 'object') return undefined;

    const hint = candidate as Record<string, unknown>;
    const modelId = typeof hint.model_id === 'string' ? hint.model_id : undefined;
    const tier = typeof hint.tier === 'string' ? hint.tier : undefined;
    const effort = typeof hint.effort === 'string' ? hint.effort : undefined;
    const routeReason = typeof hint.route_reason === 'string' ? hint.route_reason : undefined;
    if (!modelId || !tier || !effort || !routeReason) return undefined;

    return {
      model_id: modelId,
      tier: tier as TaskModelHint['tier'],
      effort: effort as TaskModelHint['effort'],
      route_reason: routeReason,
    };
  }

  private extractProvider(payload: unknown): AgentProvider | undefined {
    if (!isRecord(payload)) return undefined;
    const context = isRecord(payload.context) ? payload.context : undefined;
    const provider = context?.provider;
    return typeof provider === 'string' && provider.trim()
      ? (provider.trim() as AgentProvider)
      : undefined;
  }

  private extractProviderModelId(payload: unknown): string | undefined {
    if (!isRecord(payload)) return undefined;
    const context = isRecord(payload.context) ? payload.context : undefined;
    const modelId = context?.provider_model_id;
    return typeof modelId === 'string' && modelId.trim() ? modelId.trim() : undefined;
  }

  private extractRequiredCapabilities(payload: unknown): string[] {
    if (!isRecord(payload)) return [];
    const context = isRecord(payload.context) ? payload.context : undefined;
    const required =
      context?.required_capabilities !== undefined
        ? context.required_capabilities
        : payload.required_capabilities;
    if (required === undefined) return [];
    if (
      !Array.isArray(required) ||
      required.some((entry) => typeof entry !== 'string' || !entry.trim())
    ) {
      throw new Error(
        '[AGENT_SELECTION_INVALID] required_capabilities must contain non-empty strings'
      );
    }
    return required as string[];
  }

  private extractDispatchTimeoutMs(payload: unknown): number | undefined {
    if (!isRecord(payload)) return undefined;
    const context = isRecord(payload.context) ? payload.context : undefined;
    const value = context?.dispatch_timeout_ms;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  }

  private extractContextMode(payload: unknown, hasConversation = false): AgentContextMode {
    const fallback: AgentContextMode = hasConversation ? 'continue' : 'fresh';
    if (!isRecord(payload)) return fallback;
    const context = isRecord(payload.context) ? payload.context : undefined;
    return normalizeAgentContextMode(context?.context_mode, fallback);
  }

  private validateTaskContractPayload(payload: unknown): { valid: boolean; errors: string[] } {
    if (!isA2ATaskContractLike(payload)) {
      return { valid: true, errors: [] };
    }

    const validation = validateA2ATaskContract(payload);
    return {
      valid: validation.valid,
      errors: validation.errors,
    };
  }

  private resolveCorrelationId(envelope: A2AMessage): string {
    const headerCorrelationId = envelope.header.correlation_id;
    if (typeof headerCorrelationId === 'string' && headerCorrelationId.trim()) {
      return headerCorrelationId.trim();
    }
    const payloadRecord = isRecord(envelope.payload) ? envelope.payload : undefined;
    const payloadContext = isRecord(payloadRecord?.context) ? payloadRecord.context : undefined;
    const payloadCorrelationId = payloadContext?.correlation_id;
    if (typeof payloadCorrelationId === 'string' && payloadCorrelationId.trim()) {
      return payloadCorrelationId.trim();
    }
    return crypto.randomUUID();
  }

  private resolveSpawnCwd(
    agentId: string,
    provider: string,
    systemPrompt: string | undefined,
    payload: unknown,
    runtimeContextKey: string
  ): string {
    if (runtimeContextKey !== 'conversation') {
      return pathResolver.rootDir();
    }

    const context =
      payload && typeof payload === 'object'
        ? ((payload as Record<string, unknown>).context as Record<string, unknown> | undefined)
        : undefined;
    const channel = typeof context?.channel === 'string' ? context.channel : 'surface';
    const thread =
      typeof context?.thread === 'string' ? context.thread.replace(/[^\w.-]+/g, '_') : 'default';
    return ensureAgentRuntimeRoot({
      agentId,
      provider,
      mode: 'conversation',
      channel,
      thread,
      systemPrompt,
    });
  }

  private buildPromptFromPayload(payload: unknown): string {
    if (typeof payload === 'string') return payload;
    if (!payload || typeof payload !== 'object') return JSON.stringify(payload);

    const record = payload as Record<string, unknown>;
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    const intent = typeof record.intent === 'string' ? record.intent.trim() : '';
    const objective = typeof record.objective === 'string' ? record.objective.trim() : '';
    const rationale = typeof record.rationale === 'string' ? record.rationale.trim() : '';
    const acceptanceCriteria = Array.isArray(record.acceptance_criteria)
      ? record.acceptance_criteria
          .filter((entry) => typeof entry === 'string' && entry.trim())
          .map((entry) => entry.trim())
      : [];
    const expectedOutputs = Array.isArray(record.expected_outputs)
      ? record.expected_outputs
          .filter((entry) => typeof entry === 'string' && entry.trim())
          .map((entry) => entry.trim())
      : [];
    const priorDecisions = Array.isArray(record.prior_decisions)
      ? record.prior_decisions
          .filter((entry) => typeof entry === 'string' && entry.trim())
          .map((entry) => entry.trim())
      : [];
    const context =
      record.context && typeof record.context === 'object' ? record.context : undefined;

    if (!intent && !context) {
      return text || JSON.stringify(payload);
    }

    const sections = [
      intent ? `Intent: ${intent}` : '',
      objective ? `Objective: ${objective}` : '',
      context ? `Context:\n${JSON.stringify(context, null, 2)}` : '',
      acceptanceCriteria.length ? `Acceptance criteria:\n- ${acceptanceCriteria.join('\n- ')}` : '',
      expectedOutputs.length ? `Expected outputs:\n- ${expectedOutputs.join('\n- ')}` : '',
      priorDecisions.length ? `Prior decisions:\n- ${priorDecisions.join('\n- ')}` : '',
      rationale ? `Rationale: ${rationale}` : '',
      text ? `Request:\n${text}` : '',
    ].filter(Boolean);

    return sections.join('\n\n');
  }
}

const GLOBAL_KEY = Symbol.for('@kyberion/a2a-bridge');
const globalRegistry = globalThis as typeof globalThis & { [key: symbol]: unknown };
if (!globalRegistry[GLOBAL_KEY]) {
  globalRegistry[GLOBAL_KEY] = new A2ABridgeImpl();
}
export const a2aBridge = globalRegistry[GLOBAL_KEY] as A2ABridgeImpl;

registerA2ARoute((envelope) => a2aBridge.route(envelope));

/**
 * Test seam: return the process-wide bridge to its freshly constructed state —
 * no agent handles, response handlers, runtime contexts or per-agent
 * semaphores — so tests sharing one module instance cannot bleed into each other.
 */
export function _resetA2ABridgeForTests(): void {
  a2aBridge.resetStateForTests();
  agentSemaphores.clear();
}
