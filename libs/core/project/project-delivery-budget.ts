import { isDeepStrictEqual } from 'node:util';
import {
  verifyFactoryEnvelopeIntegrity,
  type FactoryDeliveryEnvelope,
} from '../governance/factory-delivery-envelope.js';
import { resolveStandingGrant } from '../governance/grant-resolver.js';
import { loadGrant } from '../governance/grant-store.js';
import {
  PROJECT_DELIVERY_GRANT_CAPABILITY,
  type ProjectDeliveryGrantUse,
} from '../governance/project-delivery-grant-scope.js';
import { isWithinProjectSchedule } from './project-plan.js';
import {
  withProjectDeliveryBudget,
  type ProjectDeliveryBudgetScope,
  type ProjectDeliveryBudgetReservation,
} from './project-delivery-budget-store.js';

function validateAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount < 0)
    throw new Error('Invalid delivery budget amount.');
}

function committedTotal(rows: ProjectDeliveryBudgetReservation[]): bigint {
  return rows.reduce((total, row) => {
    // Older settlements may lack a receipt. Keep at least the reservation
    // until the recorded amount is tied to authoritative usage evidence.
    const amount = row.usage_receipt_ref
      ? (row.settled_minor ?? row.reserved_minor)
      : Math.max(row.reserved_minor, row.settled_minor ?? 0);
    return total + BigInt(amount);
  }, 0n);
}

/** Report exact minor-unit totals without exposing individual executions or receipt references. */
export function readProjectDeliveryBudgetSummary(scope: ProjectDeliveryBudgetScope) {
  return withProjectDeliveryBudget(scope, (ledger, _save, plan) => {
    const settled = ledger.executions.reduce(
      (total, row) => total + BigInt(row.usage_receipt_ref ? row.settled_minor! : 0),
      0n
    );
    const committed = committedTotal(ledger.executions);
    const limit = plan?.budget.currency === ledger.currency ? BigInt(plan.budget.amount_minor) : null;
    return {
      currency: ledger.currency,
      unsettled_commitment_minor: String(committed - settled),
      settled_minor: String(settled),
      remaining_minor: limit === null ? null : String(limit - committed),
    };
  });
}

function envelopeScope(envelope: FactoryDeliveryEnvelope) {
  const { issued_at: _issued, envelope_sha256: _sha, ...scope } = envelope;
  return scope;
}

export function reserveProjectDeliveryBudget(input: {
  tenant_slug: string;
  use: ProjectDeliveryGrantUse & { grant_id: string };
  execution_id: string;
  amount_minor: number;
  envelope?: FactoryDeliveryEnvelope;
  now?: Date;
}): ProjectDeliveryBudgetReservation {
  validateAmount(input.amount_minor);
  if (input.amount_minor === 0)
    throw new Error('Project delivery needs a positive budget reservation.');
  const { organization_id, project_id, grant_id, principal_id } = input.use;
  const envelope = input.envelope;
  if (envelope && (
    !verifyFactoryEnvelopeIntegrity(envelope) ||
    envelope.authority_kind !== 'project_grant' ||
    envelope.mission_id !== input.execution_id ||
    envelope.tenant_slug !== input.tenant_slug ||
    envelope.project_grant?.organization_id !== organization_id ||
    envelope.project_grant.project_id !== project_id ||
    envelope.project_grant.grant_id !== grant_id ||
    envelope.project_grant.principal_id !== principal_id ||
    envelope.project_grant.phase_id !== input.use.phase_id ||
    !isDeepStrictEqual([...envelope.allowed_paths].sort(), [...input.use.paths].sort())
  )) throw new Error('Project delivery dispatch envelope differs from its reservation.');
  return withProjectDeliveryBudget(
    { tenant_slug: input.tenant_slug, organization_id, project_id },
    (ledger, save, plan, status) => {
      const now = input.now ?? new Date();
      if (!plan || status !== 'active' || !isWithinProjectSchedule(plan, now))
        throw new Error(
          'Project delivery requires an active Project within its approved schedule.'
        );
      if (plan.budget.currency !== ledger.currency)
        throw new Error('Project plan currency differs from its existing delivery budget ledger.');
      if (!plan.resources.nhi_ids.includes(principal_id))
        throw new Error('Project delivery principal is not in the current resource plan.');
      const grant = resolveStandingGrant(PROJECT_DELIVERY_GRANT_CAPABILITY, {
        tenant_slug: input.tenant_slug,
        project_delivery: input.use,
        now,
      });
      const grantBudget = grant.allowed
        ? loadGrant(input.tenant_slug, grant_id)?.scope.project_delivery?.budget
        : undefined;
      if (!grantBudget || grantBudget.currency !== ledger.currency)
        throw new Error(
          'Project delivery requires an active Grant with a matching budget currency.'
        );

      const prior = ledger.executions.find((row) => row.execution_id === input.execution_id);
      if (prior) {
        if (
          prior.grant_id !== grant_id ||
          prior.principal_id !== principal_id ||
          prior.reserved_minor !== input.amount_minor
        )
          throw new Error('Delivery budget reservation conflicts with the original execution.');
        if (prior.dispatch_envelope && envelope && (
          !verifyFactoryEnvelopeIntegrity(prior.dispatch_envelope) ||
          !isDeepStrictEqual(envelopeScope(prior.dispatch_envelope), envelopeScope(envelope))
        )) throw new Error('Project delivery dispatch envelope differs from the original execution.');
        if (prior.settled_minor !== undefined)
          throw new Error('Settled Project delivery execution cannot reserve further budget.');
      }
      const total = committedTotal(ledger.executions) + BigInt(prior ? 0 : input.amount_minor);
      if (total > BigInt(Math.min(plan.budget.amount_minor, grantBudget.amount_minor)))
        throw new Error('Project delivery budget is exhausted.');
      if (prior) {
        if (envelope && !prior.dispatch_envelope) {
          prior.dispatch_envelope = envelope;
          save();
        }
        return prior;
      }
      const reserved = {
        execution_id: input.execution_id,
        grant_id,
        principal_id,
        reserved_minor: input.amount_minor,
        ...(envelope ? { dispatch_envelope: envelope } : {}),
      };
      ledger.executions.push(reserved);
      save();
      return reserved;
    }
  );
}

/** Record actual usage even after a Grant expires. An unknown result leaves the reservation in place. */
export function settleProjectDeliveryBudget(
  input: ProjectDeliveryBudgetScope & {
    execution_id: string;
    grant_id: string;
    principal_id: string;
    currency: string;
    actual_minor: number;
    usage_receipt_ref: string;
  }
): ProjectDeliveryBudgetReservation {
  validateAmount(input.actual_minor);
  const receipt = input.usage_receipt_ref;
  if (typeof receipt !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(receipt))
    throw new Error('Delivery budget settlement requires a usage receipt reference.');
  const { tenant_slug, organization_id, project_id } = input;
  return withProjectDeliveryBudget({ tenant_slug, organization_id, project_id }, (ledger, save) => {
    if (input.currency !== ledger.currency)
      throw new Error('Delivery budget settlement currency differs from the recorded reservation currency.');
    const entry = ledger.executions.find((row) => row.execution_id === input.execution_id);
    if (!entry || entry.grant_id !== input.grant_id || entry.principal_id !== input.principal_id)
      throw new Error('No matching delivery budget reservation.');
    if (ledger.executions.some((row) => row !== entry && row.usage_receipt_ref === receipt))
      throw new Error('Usage receipt was already used for another delivery execution.');
    if (entry.settled_minor !== undefined) {
      if (entry.settled_minor !== input.actual_minor ||
        (entry.usage_receipt_ref && entry.usage_receipt_ref !== receipt))
        throw new Error('Delivery budget settlement conflicts with recorded usage.');
      if (entry.usage_receipt_ref) return entry;
    }
    entry.settled_minor = input.actual_minor;
    entry.usage_receipt_ref = receipt;
    save();
    return entry;
  });
}
