import { withExecutionContext } from '@agent/core/authority';
import { getRegisteredEnvText } from '@agent/core/foundation/env';
import { decideUnderCharter } from '@agent/core/governance/delegated-decision-charter';
import {
  findLiveSessionAdmission,
  NHI_SESSION_ENV,
} from '@agent/core/organization/nhi-session-admission';
import type { McpRequestContext } from './mcp-request-context.js';

/**
 * Charter path for approval-gated MCP tools.
 *
 * An MCP server's identity comes from its own environment, so a charter may
 * stand in for the human approval only when that identity is attested: the
 * server's NHI holds a live, human-approved session admission
 * (`KYBERION_NHI_SESSION`) for the server-bound tenant. The env pair selects a
 * governed binding and can never create one, so a spoofed NHI fails closed.
 *
 * Only effects listed here are charter-delegable; service and actuator
 * invocations are open-ended external effects and stay with a human. Mission
 * lifecycle steps are split so a charter can name progress (evidence, review,
 * verify, distill) without naming `finish`, which closes the mission. A
 * charter decision is made per call and bound to the payload, which carries
 * the mission snapshot, so it never needs the approval record's apply claim.
 */
const MCP_CHARTER_DECISIONS: ReadonlyArray<readonly [prefix: string, decisionType: string]> = [
  ['mission.create:', 'mcp_mission_create'],
  ['mission.record_evidence:', 'mcp_mission_progress'],
  ['mission.review_task:', 'mcp_mission_progress'],
  ['mission.verify:', 'mcp_mission_progress'],
  ['mission.distill:', 'mcp_mission_progress'],
  ['mission.finish:', 'mcp_mission_finish'],
];

export function mcpCharterDecisionType(effectBinding: string): string | undefined {
  return MCP_CHARTER_DECISIONS.find(([prefix]) => effectBinding.startsWith(prefix))?.[1];
}

/** The server's NHI when a live session admission proves it for the bound tenant. */
export function attestedMcpNhi(
  context: Pick<McpRequestContext, 'nhi_id' | 'scope'>,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): string | undefined {
  const tenant = context.scope.tenant_slug;
  const nhi = context.nhi_id;
  const session = getRegisteredEnvText(NHI_SESSION_ENV, { env })?.trim();
  if (!tenant || !nhi || !session) return undefined;
  try {
    return findLiveSessionAdmission(nhi, session, tenant, now) ? nhi : undefined;
  } catch {
    return undefined;
  }
}

export interface McpCharterDecision {
  charterId: string;
  responsible: string;
  nhiId: string;
}

/**
 * Decide one approval-gated MCP effect under the tenant's charter, or return
 * null so the human approval runs. The decision is bound to the effect and
 * the exact payload hash.
 */
export function decideMcpUnderCharter(
  params: {
    context: McpRequestContext;
    effectBinding: string;
    payloadHash: string;
    payload: Record<string, unknown>;
  },
  deps: { attest?: typeof attestedMcpNhi; decide?: typeof decideUnderCharter } = {}
): McpCharterDecision | null {
  const decisionType = mcpCharterDecisionType(params.effectBinding);
  const tenant = params.context.scope.tenant_slug;
  if (!decisionType || !tenant) return null;
  const nhiId = (deps.attest ?? attestedMcpNhi)(params.context);
  if (!nhiId) return null;
  const decide = deps.decide ?? decideUnderCharter;
  try {
    const decided = withExecutionContext(
      'mission_controller',
      () =>
        decide({
          decisionType,
          scope: { kind: 'organization', tenant_slug: tenant },
          operationId: `mcp:${params.effectBinding}:${params.payloadHash}`,
          intentId: `mcp:${params.effectBinding.split(':')[0]}`,
          payload: { ...params.payload, nhi_id: nhiId },
          agentId: nhiId.split('/').pop(),
        }),
      undefined,
      tenant
    );
    return decided
      ? { charterId: decided.charterId, responsible: decided.responsible, nhiId }
      : null;
  } catch {
    return null;
  }
}
