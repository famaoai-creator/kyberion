/**
 * Call-site adapter: turns a governed decision (decision type + amount, from a
 * validated pipeline step) into the trusted `charter` input of the approval
 * gate — or `undefined`, meaning "the legacy gate applies unchanged".
 *
 * Only decision types listed in the charter decision vocabulary are mapped. An
 * unlisted type (secret mutation, anything new) never gets a charter branch:
 * the envelope has nothing to say about it, and "the envelope says nothing"
 * must not read as "allowed". Listed types that require delegation must also
 * be named in `envelope.delegated_decisions`.
 *
 * An irreversible decision's worst-case loss is its full amount, and the
 * charter must name the decision type in `irreversible_named_actions` to let
 * it run unattended.
 */

import { agentActor } from '../contracts/actor.js';
import { buildNhiId, buildTenantlessNhiId, NHI_SLUG_PATTERN } from '../contracts/nhi-id.js';
import {
  parseInformationFlowFacts,
  type CharterAction,
  type CharterScope,
} from './accountability-charter.js';
import type { ApprovalGateCharterInput } from './approval-gate-charter.js';
import { findActiveCharter, type CharterPathOptions } from './accountability-charter-registry.js';
import { isOrganizationCharterScope } from './accountability-charter.js';
import {
  externalOperationGrantMatches,
  parseExternalOperationGrant,
  type CharterExternalOperationTarget,
} from './external-operation-target.js';
import {
  findCharterDecision,
  type CharterDecisionVocabulary,
} from './charter-decision-vocabulary.js';

/** decision-rights thresholds are expressed in JPY (`amount_jpy`). */
const DECISION_RIGHTS_CURRENCY = 'JPY';

function workerSlug(agentId: string | undefined): string {
  const slug = String(agentId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+/, '');
  return NHI_SLUG_PATTERN.test(slug) ? slug : 'pipeline-worker';
}

export function charterInputForDecision(
  input: {
    tenantSlug?: string;
    agentId?: string;
    decisionType: string;
    amount?: number;
    /** Outside parties the decision reaches (messages, invitations). */
    recipients?: number;
    /**
     * Trusted facts for an external-recipient action (purpose, recipient class,
     * categories, attachments). Constructed by a validated pipeline step, never
     * from model output; invalid facts are an input error, not "no facts".
     */
    informationFlow?: unknown;
  },
  options: CharterPathOptions & { vocabulary?: CharterDecisionVocabulary } = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  const entry = findCharterDecision(input.decisionType, options.vocabulary);
  if (!entry || !input.tenantSlug) return undefined;
  const pathOptions: CharterPathOptions = options.rootDir ? { rootDir: options.rootDir } : {};
  const scope = { kind: 'organization', tenant_slug: input.tenantSlug } as const;
  const charter = findActiveCharter(scope, now, pathOptions);
  if (!charter) return undefined;
  const actor = agentActor(
    buildNhiId(input.tenantSlug, null, workerSlug(input.agentId)),
    charter.accountable.actor
  );
  const usableAmount =
    typeof input.amount === 'number' && Number.isFinite(input.amount) && input.amount >= 0;
  const amount = entry.amount_semantics !== 'none' && usableAmount ? input.amount! : 0;
  const amountUnknown = entry.amount_semantics !== 'none' && !usableAmount;
  const recipients =
    typeof input.recipients === 'number' &&
    Number.isInteger(input.recipients) &&
    input.recipients >= 0
      ? input.recipients
      : entry.default_recipients;
  let informationFlow: CharterAction['information_flow'];
  if (input.informationFlow !== undefined) {
    const parsed = parseInformationFlowFacts(input.informationFlow);
    if (!parsed.ok) {
      throw new Error(
        `[charter] ${input.decisionType}: ${parsed.error} | evidence: information_flow is caller-supplied at the trusted entry point`
      );
    }
    informationFlow = parsed.facts;
  }
  const action: CharterAction = {
    actor,
    action_class: entry.action_class,
    ...(entry.requires_delegation ? { decision_type: entry.decision_type } : {}),
    ...(entry.amount_semantics === 'spend' && amount > 0
      ? { amount, currency: DECISION_RIGHTS_CURRENCY }
      : {}),
    reversible: entry.reversible,
    ...(entry.reversible ? {} : { irreversible_action_name: entry.decision_type }),
    estimated_loss: entry.reversible ? 0 : amount,
    ...(entry.reputational_class ? { reputational_class: entry.reputational_class } : {}),
    ...(recipients !== undefined || entry.systems !== undefined
      ? {
          blast_radius: {
            ...(recipients !== undefined ? { recipients } : {}),
            ...(entry.systems !== undefined ? { systems: entry.systems } : {}),
          },
        }
      : {}),
    ...(informationFlow ? { information_flow: informationFlow } : {}),
  };
  return {
    scope,
    action,
    ...(amountUnknown ? { amountUnknown: true } : {}),
    ...(options.rootDir ? { pathOptions } : {}),
  };
}

/** Decision type a charter can delegate to stand in for a project-trust approval. */
export const PIPELINE_TRUST_GRANT_DECISION_TYPE = 'pipeline_trust_grant';

/**
 * Project-trust grant for a project-local pipeline → `internal_decision`.
 * Unlike `charterInputForDecision` this scope is caller-chosen (`person` for a
 * solo operator's scratch ADF, `organization` for tenant pipelines) because a
 * trust grant is about what may execute, not about tenant business spend.
 * The content binding lives in the correlation id the caller supplies —
 * the envelope only delegates the *type* of decision.
 */
export function charterInputForPipelineTrust(
  input: { scope: CharterScope; agentId?: string },
  options: CharterPathOptions & { vocabulary?: CharterDecisionVocabulary } = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  return charterInputForInternalDecision(PIPELINE_TRUST_GRANT_DECISION_TYPE, input, options, now);
}

/** Decision type a charter can delegate to stand in for a service start/stop/restart confirmation. */
export const SERVICE_LIFECYCLE_DECISION_TYPE = 'service_lifecycle';

/**
 * Service start / stop / restart → `internal_decision` (harness accountability
 * kernel, approval inventory step 2). Reversible: a stopped service starts
 * again. The scope is the caller's (person for a solo operator, organization
 * for a tenant); the content binding is the caller's correlation id.
 */
export function charterInputForServiceLifecycle(
  input: { scope: CharterScope; agentId?: string },
  options: CharterPathOptions & { vocabulary?: CharterDecisionVocabulary } = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  return charterInputForInternalDecision(SERVICE_LIFECYCLE_DECISION_TYPE, input, options, now);
}

/**
 * Service start / stop / restart named per service: the charter grants
 * `{operation_id: 'service:lifecycle', service, operation}` in
 * `external_operations`, which covers only that service and operation.
 * Reversible (a stopped service starts again). Undefined when the scope's
 * charter does not grant this exact target.
 */
export function charterInputForNamedServiceLifecycle(
  input: { scope: CharterScope; agentId?: string; service: string; operation: string },
  options: CharterPathOptions = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  const target = parseExternalOperationGrant({
    operation_id: 'service:lifecycle',
    service: input.service,
    operation: input.operation,
  });
  if (!target) return undefined;
  const charter = findActiveCharter(input.scope, now, options);
  if (!charter) return undefined;
  if (
    !(charter.envelope.external_operations ?? []).some((grant) =>
      externalOperationGrantMatches(grant, target)
    )
  )
    return undefined;
  const workerNhiId = isOrganizationCharterScope(input.scope)
    ? buildNhiId(input.scope.tenant_slug, null, workerSlug(input.agentId))
    : buildTenantlessNhiId(workerSlug(input.agentId));
  return {
    scope: input.scope,
    action: {
      actor: agentActor(workerNhiId, charter.accountable.actor),
      action_class: 'target_scoped_external_operation',
      external_operation: target,
      reversible: true,
      estimated_loss: 0,
      reputational_class: 'A',
      blast_radius: { systems: 1 },
    },
    ...(options.rootDir ? { pathOptions: options } : {}),
  };
}

/**
 * A named delegable decision under the scope's active charter, or undefined.
 * The vocabulary entry decides the action class, reversibility and
 * reputational class; the charter must name the type for it to pass.
 */
export function charterInputForDelegatedDecision(
  decisionType: string,
  input: { scope: CharterScope; agentId?: string },
  options: CharterPathOptions & { vocabulary?: CharterDecisionVocabulary } = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  return charterInputForInternalDecision(decisionType, input, options, now);
}

/** A named internal decision under the scope's active charter, or undefined. */
function charterInputForInternalDecision(
  decisionType: string,
  input: { scope: CharterScope; agentId?: string },
  options: CharterPathOptions & { vocabulary?: CharterDecisionVocabulary } = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  const entry = findCharterDecision(decisionType, options.vocabulary);
  if (!entry) return undefined;
  const charter = findActiveCharter(
    input.scope,
    now,
    options.rootDir ? { rootDir: options.rootDir } : {}
  );
  if (!charter) return undefined;
  const workerNhiId = isOrganizationCharterScope(input.scope)
    ? buildNhiId(input.scope.tenant_slug, null, workerSlug(input.agentId))
    : buildTenantlessNhiId(workerSlug(input.agentId));
  const action: CharterAction = {
    actor: agentActor(workerNhiId, charter.accountable.actor),
    action_class: entry.action_class,
    decision_type: entry.decision_type,
    reversible: entry.reversible,
    estimated_loss: 0,
    ...(entry.reputational_class ? { reputational_class: entry.reputational_class } : {}),
    blast_radius: { systems: entry.systems ?? 1 },
  };
  return {
    scope: input.scope,
    action,
    ...(options.rootDir ? { pathOptions: { rootDir: options.rootDir } } : {}),
  };
}

/**
 * Outbound customer message → `send_message_external`. A sent message cannot be
 * recalled, so it is irreversible and the charter must name `customer_outbound`
 * (and allow `send_message_external`) to let it run unattended. One message,
 * one recipient, customer-facing (reputational class B). The caller must NOT
 * pass a charter when the audience egress floor is violated: that case always
 * goes to a human.
 */
export function charterInputForCustomerOutbound(
  input: {
    tenantSlug?: string;
    categories?: import('./accountability-charter.js').InformationCategory[];
    attachmentCount?: number;
  },
  options: CharterPathOptions = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  if (!input.tenantSlug) return undefined;
  const scope = { kind: 'organization', tenant_slug: input.tenantSlug } as const;
  const charter = findActiveCharter(scope, now, options);
  if (!charter) return undefined;
  return {
    scope,
    action: {
      actor: agentActor(
        buildNhiId(input.tenantSlug, null, 'customer-conversation'),
        charter.accountable.actor
      ),
      action_class: 'send_message_external',
      reversible: false,
      irreversible_action_name: 'customer_outbound',
      estimated_loss: 0,
      reputational_class: 'B',
      blast_radius: { recipients: 1 },
      ...(input.categories
        ? {
            information_flow: {
              purpose: 'customer_service',
              recipient_class: 'bound_customer',
              categories: input.categories,
              attachment_count: input.attachmentCount ?? 0,
            },
          }
        : {}),
    },
    ...(options.rootDir ? { pathOptions: options } : {}),
  };
}

/**
 * Governed Chrome-extension run with high-risk steps → one exact-target
 * charter action. Every distinct high-risk operation in the run must be named
 * by its own signed grant for this origin (`browser:extension_execute`, one
 * operation per grant); `purchase` and `credential_submit` can never be
 * granted, so a run containing them returns undefined and a human decides.
 * Like any exact-target external operation, the action is irreversible: the
 * charter must also name `browser:extension_execute` in
 * `irreversible_named_actions`.
 */
export function charterInputForBrowserExtension(
  input: { scope: CharterScope; agentId?: string; origin: string; operations: string[] },
  options: CharterPathOptions = {},
  now: Date = new Date()
): ApprovalGateCharterInput | undefined {
  const operations = [...new Set(input.operations)].sort();
  if (operations.length === 0) return undefined;
  const targets = operations.map((operation) =>
    parseExternalOperationGrant({
      operation_id: 'browser:extension_execute',
      origin: input.origin,
      operation,
    })
  );
  if (targets.some((target) => !target)) return undefined;
  const charter = findActiveCharter(input.scope, now, options);
  if (!charter) return undefined;
  const grants = charter.envelope.external_operations ?? [];
  if (
    !(targets as CharterExternalOperationTarget[]).every((target) =>
      grants.some((grant) => externalOperationGrantMatches(grant, target))
    )
  )
    return undefined;
  const workerNhiId = isOrganizationCharterScope(input.scope)
    ? buildNhiId(input.scope.tenant_slug, null, workerSlug(input.agentId))
    : buildTenantlessNhiId(workerSlug(input.agentId));
  return {
    scope: input.scope,
    action: {
      actor: agentActor(workerNhiId, charter.accountable.actor),
      action_class: 'target_scoped_external_operation',
      // The gate re-checks one target; the others were checked above under the same charter.
      external_operation: targets[0] as CharterExternalOperationTarget,
      reversible: false,
      irreversible_action_name: 'browser:extension_execute',
      estimated_loss: 0,
      reputational_class: 'B',
      blast_radius: { systems: 1, recipients: 1 },
    },
    ...(options.rootDir ? { pathOptions: options } : {}),
  };
}
