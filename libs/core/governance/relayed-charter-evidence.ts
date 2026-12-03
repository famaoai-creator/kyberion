import type { Charter } from './accountability-charter.js';

/** Evidence prefix of a charter agreed in chat through the agent (relayed-charter.ts). */
export const AGENT_RELAYED_EVIDENCE_PREFIX = 'agent-relayed:';

/** True when the charter was agreed through the agent, not signed on a surface. */
export function isAgentRelayedCharter(charter: Pick<Charter, 'accountable'>): boolean {
  return (
    charter.accountable.authority_basis.evidence_ref?.startsWith(AGENT_RELAYED_EVIDENCE_PREFIX) ===
    true
  );
}
