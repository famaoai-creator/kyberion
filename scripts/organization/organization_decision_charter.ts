/**
 * Organization decisions under the tenant's accountability charter (harness
 * accountability kernel, approval inventory step 2 — organization decisions).
 *
 * Only decisions that need no authority beyond the organization's own
 * judgment may be delegated: prioritization and review. A charter whose
 * signer named the matching decision type stands in for the per-decision
 * human approval; everything else (approval, policy_change, slo_change,
 * automation_boundary, or a decision without a type) keeps the
 * strongly-authenticated human flow in organization_decision_approval.ts.
 *
 *   pnpm organization decision transition ... --record-status approved \
 *     --chosen-option <o> --rationale <why> --under-charter --apply
 *
 * The charter is also the authority for that one write: the transition runs
 * as organization_operator bound to the decision's tenant, as an approved
 * organization write does. Fails closed: no tenant, no charter, a charter
 * that does not name the type, or a gate that does not allow → error that
 * names the human path; nothing is written.
 */
import { withExecutionContext } from '@agent/core/authority';
import { decideUnderCharter } from '@agent/core/governance/delegated-decision-charter';
import type { OrganizationDecisionRecord } from '@agent/core/organization/organization-operating-model';
import type { ParsedArgs } from './organization_operating_model_args.js';
import { ORGANIZATION_WRITE_ROLE } from './organization_write_approval.js';

type DecisionType = NonNullable<OrganizationDecisionRecord['decision_type']>;

/** Organization decision types a charter may decide, and the vocabulary type it must name. */
export const CHARTER_DELEGABLE_ORGANIZATION_DECISIONS: Partial<Record<DecisionType, string>> = {
  prioritization: 'organization_prioritization',
  review: 'organization_review',
};

export interface OrganizationDecisionCharterRef {
  /** The approval reference recorded on the decision (`charter:<charter_id>`). */
  ref: string;
  charterId: string;
  responsible: string;
}

/**
 * Approves `decision` with `chosenOption` under the tenant charter, or throws
 * with the reason and the human path. Consumes the charter's budget once.
 */
export function approveOrganizationDecisionUnderCharter(
  decision: OrganizationDecisionRecord,
  chosenOption: string | undefined,
  opts: { now?: Date } = {}
): OrganizationDecisionCharterRef {
  const humanPath =
    '| next: ask a human instead — re-run with --record-status pending_approval --request-approval --chosen-option <o>';
  const vocabularyType = decision.decision_type
    ? CHARTER_DELEGABLE_ORGANIZATION_DECISIONS[decision.decision_type]
    : undefined;
  if (!vocabularyType) {
    throw new Error(
      `[ORGANIZATION_DECISION_NOT_DELEGABLE] decision ${decision.decision_id} (type ${decision.decision_type ?? 'none'}) is not decided under a charter — only ${Object.keys(CHARTER_DELEGABLE_ORGANIZATION_DECISIONS).join(', ')} decisions are ${humanPath}`
    );
  }
  if (!decision.tenant_slug) {
    throw new Error(
      `[ORGANIZATION_DECISION_NO_TENANT] decision ${decision.decision_id} has no tenant, so there is no organization charter to decide it ${humanPath}`
    );
  }
  if (!chosenOption || !decision.options.includes(chosenOption)) {
    throw new Error(
      `--under-charter needs --chosen-option naming one of: ${decision.options.join(', ')}.`
    );
  }
  const result = decideUnderCharter({
    decisionType: vocabularyType,
    scope: { kind: 'organization', tenant_slug: decision.tenant_slug },
    operationId: `organization:${decision.organization_id}:decision:${decision.decision_id}`,
    intentId: 'organization:decision',
    payload: { chosen_option: chosenOption },
    agentId: 'organization-cli',
    ...(opts.now ? { now: opts.now } : {}),
  });
  if (!result) {
    throw new Error(
      `[ORGANIZATION_DECISION_CHARTER_DECLINED] decision ${decision.decision_id} was not decided — tenant ${decision.tenant_slug} has no active charter that names '${vocabularyType}', or the charter gate did not allow it now ${humanPath} (or have the owner sign a charter that names '${vocabularyType}')`
    );
  }
  return {
    ref: `charter:${result.charterId}`,
    charterId: result.charterId,
    responsible: result.responsible,
  };
}

/**
 * Runs a `decision transition --under-charter --apply` with the write
 * authority the charter carries. Returns false for every other invocation.
 * The handler itself verifies the charter (approveOrganizationDecisionUnderCharter)
 * before anything is saved, so the role is only ever used for a decision the
 * charter decided.
 */
export function runCharteredOrganizationDecision(
  parsed: ParsedArgs,
  organizationId: string | undefined,
  run: () => void
): boolean {
  if (!parsed.underCharter) return false;
  if (parsed.command !== 'decision transition') {
    throw new Error('--under-charter applies only to decision transition.');
  }
  if (parsed.recordStatus !== 'approved' || !parsed.apply) {
    throw new Error('--under-charter needs --record-status approved and --apply.');
  }
  if (parsed.approvalRef || parsed.requestApproval || parsed.approvalRequestId) {
    throw new Error(
      '--under-charter replaces the human approval; drop --approval-ref, --request-approval and --approval-request-id.'
    );
  }
  if (!organizationId || !parsed.tenantSlug) {
    throw new Error(
      '--under-charter needs --organization-id and --tenant-slug (the charter belongs to that tenant).'
    );
  }
  withExecutionContext(ORGANIZATION_WRITE_ROLE, run, undefined, parsed.tenantSlug, organizationId);
  return true;
}
