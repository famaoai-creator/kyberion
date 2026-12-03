import type { AxiosRequestConfig } from 'axios';
import { secretGuard } from './secret/secret-guard.js';
import { logger } from './core.js';
import { pathResolver } from './path-resolver.js';
import { defineCatalog } from './foundation/governed-catalog.js';
import { validateUrl } from './secure-io.js';
import {
  evaluateEgressPolicy,
  resolveEgressPayloadContext,
  type EgressPayloadContext,
} from './governance/egress-policy.js';
import { auditChain } from './governance/audit-chain.js';
import { tryPolicyDecisionAuditFields } from './governance/policy-decision.js';
import { recordGovernanceAction } from './governance/governance-action-recorder.js';
import { assertOperationPolicy } from './governance/operation-policy-gate.js';
import { executionAgentId } from './governance/execution-agent-id.js';
import { isRecord } from './foundation/text.js';

/**
 * Standardized network utilities for Kyberion Components.
 * v2.2 - POLICY-DRIVEN GUARDRAILS (ADF ENABLED)
 */

const securityPolicyCatalog = defineCatalog<{
  network_guardrails?: { max_request_size_kb?: number };
}>({
  id: 'security-policy-network-guardrails',
  path: pathResolver.knowledge('product/governance/security-policy.json'),
  schema: pathResolver.knowledge('product/schemas/security-policy.schema.json'),
});

function loadNetworkGuardrails(): { maxRequestSizeKb: number } {
  const maxRequestSizeKb = securityPolicyCatalog.load().network_guardrails?.max_request_size_kb;
  return typeof maxRequestSizeKb === 'number' && maxRequestSizeKb > 0
    ? { maxRequestSizeKb }
    : { maxRequestSizeKb: 2048 };
}

const SENSITIVE_KEY_PATTERN =
  /(authorization|proxy-authorization|api[_-]?key|access[_-]?token|auth[_-]?token|bearer|password|secret|session|cookie|credential|private[_-]?key|token)/i;
const LOCAL_PATH_PATTERN = /\/Users\/[a-zA-Z0-9._-]+\//g;
const GENERIC_SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\b/g,
];

export function redactSensitiveString(value: string): string {
  let redacted = secretGuard.redactActiveSecretsForHostLog(value, '[REDACTED_SECRET]', 5);
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED_SECRET]');
  }
  redacted = redacted.replace(LOCAL_PATH_PATTERN, '[REDACTED_PATH]/');
  return redacted;
}

export function redactSensitiveValue(value: unknown, keyPath: string[] = []): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return SENSITIVE_KEY_PATTERN.test(keyPath[keyPath.length - 1] || '')
      ? '[REDACTED_SECRET]'
      : redactSensitiveString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => redactSensitiveValue(entry, [...keyPath, String(index)]));
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] =
          typeof nested === 'string'
            ? '[REDACTED_SECRET]'
            : redactSensitiveValue(nested, [...keyPath, key]);
        continue;
      }
      output[key] = redactSensitiveValue(nested, [...keyPath, key]);
    }
    return output;
  }
  return value;
}

export function redactSensitiveObject<T>(data: T): T {
  return redactSensitiveValue(data) as T;
}

function enforcePayloadSize(options: AxiosRequestConfig) {
  const { maxRequestSizeKb } = loadNetworkGuardrails();
  const payload = options.data ?? options.params ?? '';
  if (payload === '' || payload === undefined || payload === null) return;
  const sizeBytes = Buffer.byteLength(
    typeof payload === 'string' ? payload : JSON.stringify(payload)
  );
  if (sizeBytes > maxRequestSizeKb * 1024) {
    throw new Error(
      `[NETWORK_POLICY_VIOLATION] Payload too large (${Math.ceil(sizeBytes / 1024)}KB > ${maxRequestSizeKb}KB)`
    );
  }
}

/** Structured transport status only; never retains the provider response, headers, or cause. */
export class SecureFetchError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    if (
      typeof httpStatus === 'number' &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
    ) {
      this.httpStatus = httpStatus;
    }
  }
}

/** Check a single outgoing request, including requests made by streaming clients. */
export function assertNetworkEgress(
  url: string,
  {
    kyberion_allow_local_network,
    kyberion_egress_context,
  }: Pick<SecureFetchOptions, 'kyberion_allow_local_network' | 'kyberion_egress_context'> = {}
) {
  validateUrl(url, { allowLocalNetwork: kyberion_allow_local_network === true });
  const hostname = new URL(url).hostname;

  // SA-05: operation-type policy gate (behavior-neutral until a rule
  // targets network_request; throws [POLICY_BLOCKED] + audits on match).
  assertOperationPolicy({
    operation: 'network_request',
    message: `Fetch ${hostname}`,
    context: { hostname },
  });

  // 1. Verify Endpoint Integrity for all requests.
  const egressContext = resolveEgressPayloadContext(kyberion_egress_context);
  const egressDecision = evaluateEgressPolicy(url, egressContext);
  if (egressDecision.verdict === 'deny') {
    recordGovernanceAction(executionAgentId(), 'egress', `${hostname}:denied`, true);
    auditChain.record({
      agentId: executionAgentId(),
      ...tryPolicyDecisionAuditFields(
        {
          policy_id: 'egress-policy',
          raw_verdict: egressDecision.verdict,
          reason: egressDecision.reason,
          subject: hostname,
          metadata: { mode: egressDecision.mode },
        },
        {
          action: 'egress_request',
          result: 'failed',
          metadata: {
            hostname,
            mode: egressDecision.mode,
            allowed: false,
            // SA-04 acceptance 4: every outbound attempt is auditable with its tier.
            tier: egressDecision.tier ?? 'unspecified',
            tenant: egressContext?.tenant_slug ?? null,
            purpose: egressContext?.purpose ?? null,
          },
        }
      ),
      operation: 'secure_fetch',
    });
    if (egressDecision.tier === 'confidential' || egressDecision.tier === 'personal') {
      // SA-04 Task 2: the operator hears about tenant data being pushed out,
      // not just the audit log.
      logger.warn(
        `[EGRESS] blocked an attempt to send ${egressDecision.tier} material to ${hostname}`
      );
    }
    throw new Error(`[NETWORK_POLICY_VIOLATION] ${egressDecision.reason}`);
  }
  if (egressDecision.verdict === 'warn') {
    logger.warn(`[NETWORK_POLICY] ${egressDecision.reason}`);
    recordGovernanceAction(executionAgentId(), 'egress', `${hostname}:warn`, false);
    // SA-04/SA-05: the kill-switch action log is in-memory only, so warn
    // verdicts vanished on process exit and the warn observation period
    // produced no durable evidence for the warn→enforce decision. Mirror
    // the deny path into the audit chain (pnpm egress:report aggregates it).
    auditChain.record({
      agentId: executionAgentId(),
      ...tryPolicyDecisionAuditFields(
        {
          policy_id: 'egress-policy',
          raw_verdict: egressDecision.verdict,
          reason: egressDecision.reason,
          subject: hostname,
          metadata: { mode: egressDecision.mode },
        },
        {
          action: 'egress_request',
          result: 'allowed',
          metadata: { hostname, mode: egressDecision.mode, verdict: 'warn' },
        }
      ),
      operation: 'secure_fetch',
    });
  }
  return { hostname, egressDecision };
}

export async function secureFetch<T = unknown>(options: SecureFetchOptions): Promise<T> {
  const { kyberion_allow_local_network, kyberion_egress_context, ...axiosOptions } = options;
  const { hostname, egressDecision } = assertNetworkEgress(options.url || '', {
    kyberion_allow_local_network,
    kyberion_egress_context,
  });

  // 2. Automatically scrub outbound payload UNLESS explicitly authenticated
  const isAuth = options.authenticateRequest === true;
  const requestOptions: AxiosRequestConfig = {
    ...axiosOptions,
    data: isAuth ? axiosOptions.data : redactSensitiveObject(axiosOptions.data),
    params: isAuth ? axiosOptions.params : redactSensitiveObject(axiosOptions.params),
    headers: isAuth ? axiosOptions.headers : redactSensitiveObject(axiosOptions.headers),
  };
  enforcePayloadSize(requestOptions);

  try {
    const finalHeaders = {
      'User-Agent': 'Kyberion-Sovereign-Agent/2.1.0 (Physical-Integrity-Enforced)',
      ...(requestOptions.headers || {}),
    };
    // axios and its dependency tree load on the first outbound request, so
    // entry points that never leave the machine skip ~130 modules.
    const { default: axios } = await import('axios');
    const response = await axios({
      timeout: 15000,
      ...requestOptions,
      headers: finalHeaders,
    });
    auditChain.record({
      agentId: executionAgentId(),
      action: 'egress_request',
      operation: 'secure_fetch',
      result: 'completed',
      reason: `egress to ${hostname}`,
      metadata: {
        hostname,
        mode: egressDecision.mode,
        allowed: true,
        // The decision verdict this completion depended on: outcome rows
        // are positive evidence in their own right, so a warn-permitted
        // fetch is visible in the warn report even if the separate
        // warn-decision row is lost.
        verdict: egressDecision.verdict,
      },
    });
    return response.data;
  } catch (err: unknown) {
    const response = isRecord(err) && isRecord(err.response) ? err.response : undefined;
    const status = typeof response?.status === 'number' ? ` (${response.status})` : '';
    const message = err instanceof Error ? err.message : String(err);
    throw new SecureFetchError(
      `Network Error: ${message}${status}`,
      typeof response?.status === 'number' ? response.status : undefined
    );
  }
}
export interface SecureFetchOptions extends AxiosRequestConfig {
  kyberion_allow_local_network?: boolean;
  authenticateRequest?: boolean;
  /**
   * SA-04 Task 2: declares the tier of the material being sent.
   *
   * Callers that knowingly move tenant data outward must set this; the egress
   * policy then requires the destination to be approved for that tenant rather
   * than merely allowlisted in general. Omitting it preserves the previous
   * behaviour, so this is additive for existing callers.
   */
  kyberion_egress_context?: EgressPayloadContext;
}
