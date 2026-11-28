import { getRegisteredEnvText } from '@agent/core/foundation';
import {
  detectCliAgentPrincipal,
  resolveCliOperatorIdentity,
} from '@agent/core/governance/cli-operator-principal';

export function verifiedPersonalFeedbackScope() {
  if (detectCliAgentPrincipal()) return undefined;
  const { principalId } = resolveCliOperatorIdentity();
  if (principalId && principalId === getRegisteredEnvText('KYBERION_NHI_ID')?.trim())
    return { tier: 'personal', owner_nhi: principalId, promotion_policy: 'same_scope' } as const;
  return undefined;
}
