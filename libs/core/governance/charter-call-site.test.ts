import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as pathResolver from '../path-resolver.js';
import { humanActor } from '../contracts/actor.js';
import { safeRmSync } from '../secure-io.js';
import { acceptCharter } from './accountability-charter-registry.js';
import {
  charterInputForBrowserExtension,
  charterInputForCustomerOutbound,
  charterInputForDecision,
} from './charter-call-site.js';
import { parseExternalOperationGrant } from './external-operation-target.js';
import { evaluateUnderCharter } from './accountability-charter-registry.js';

const NOW = new Date('2026-10-01T09:00:00.000Z');

describe('charterInputForDecision', () => {
  let root = '';
  let savedPersona: string | undefined;
  let savedRole: string | undefined;
  const opts = () => ({ rootDir: root });

  beforeAll(() => {
    root = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `charter-site-${randomUUID()}`
    );
    savedPersona = process.env.KYBERION_BASE_ROLE;
    savedRole = process.env.MISSION_ROLE;
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.MISSION_ROLE = 'mission_controller';
    acceptCharter(
      {
        draft: {
          charter_id: 'chr-acme-1',
          scope: { kind: 'organization', tenant_slug: 'acme' },
          accountable: {
            actor: 'user:owner',
            authority_basis: { kind: 'officer', evidence_ref: 'registry-extract' },
            expires_at: '2026-12-31T00:00:00.000Z',
            deputies: [],
          },
          envelope: {
            money: { currency: 'JPY', per_action: 100_000, per_day: 200_000, per_month: 1_000_000 },
            data_tier: { read: [], write: [] },
            external_effects: { payment: 'allow' },
            irreversible: 'named_actions_only',
            irreversible_named_actions: ['operational_spend'],
          },
          appetite: {
            max_loss_per_incident: 100_000,
            reputational_class_max: 'B',
            blast_radius_max: { recipients: 1, systems: 1 },
            tripwires: [],
          },
        },
        statement: 'I am accountable.',
        acceptedBy: humanActor('owner'),
        validation: { holder_role: 'owner' },
        now: NOW,
      },
      opts()
    );
  });
  afterAll(() => {
    if (savedPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
    else process.env.KYBERION_BASE_ROLE = savedPersona;
    if (savedRole === undefined) delete process.env.MISSION_ROLE;
    else process.env.MISSION_ROLE = savedRole;
    if (root) safeRmSync(root, { recursive: true, force: true });
  });

  it('maps operational spend to a payment acting for the accountable human', () => {
    const c = charterInputForDecision(
      {
        tenantSlug: 'acme',
        agentId: 'mission_controller',
        decisionType: 'operational_spend',
        amount: 40_000,
      },
      opts(),
      NOW
    );
    expect(c?.scope).toEqual({ kind: 'organization', tenant_slug: 'acme' });
    expect(c?.action).toMatchObject({
      action_class: 'payment',
      amount: 40_000,
      currency: 'JPY',
      reversible: false,
      irreversible_action_name: 'operational_spend',
      estimated_loss: 40_000,
    });
    expect(c?.action.actor).toMatchObject({
      kind: 'agent',
      id: 'kyberion://agent/acme/_/mission-controller',
      on_behalf_of: 'user:owner',
    });
  });

  it('falls back to a generic worker when the agent id is not NHI-safe', () => {
    const c = charterInputForDecision(
      { tenantSlug: 'acme', agentId: '  ', decisionType: 'contract_signature' },
      opts(),
      NOW
    );
    expect(c?.action.actor.id).toBe('kyberion://agent/acme/_/pipeline-worker');
    expect(c?.action.action_class).toBe('sign_contract');
  });

  it('is undefined (legacy gate) with no tenant, no active charter, or an unmapped decision type', () => {
    expect(
      charterInputForDecision({ decisionType: 'operational_spend', amount: 1 }, opts(), NOW)
    ).toBeUndefined();
    expect(
      charterInputForDecision(
        { tenantSlug: 'other-co', decisionType: 'operational_spend', amount: 1 },
        opts(),
        NOW
      )
    ).toBeUndefined();
    // No envelope vocabulary for these: "the charter says nothing" must never mean "allowed".
    for (const decisionType of ['secret_mutation', 'anything-new']) {
      expect(
        charterInputForDecision({ tenantSlug: 'acme', decisionType, amount: 1 }, opts(), NOW)
      ).toBeUndefined();
    }
    // Expired charter: not in force.
    expect(
      charterInputForDecision(
        { tenantSlug: 'acme', decisionType: 'operational_spend', amount: 1 },
        opts(),
        new Date('2027-01-01T00:00:00.000Z')
      )
    ).toBeUndefined();
  });

  it('maps vocabulary decisions with their own facts and a named decision type', () => {
    const hire = charterInputForDecision(
      { tenantSlug: 'acme', decisionType: 'headcount_expansion', amount: 6_000_000 },
      opts(),
      NOW
    );
    // A commitment, not a payment: counted as worst-case loss, never as spend.
    expect(hire?.action).toMatchObject({
      action_class: 'sign_contract',
      decision_type: 'headcount_expansion',
      reversible: false,
      irreversible_action_name: 'headcount_expansion',
      estimated_loss: 6_000_000,
      reputational_class: 'B',
      blast_radius: { recipients: 1 },
    });
    expect(hire?.action.amount).toBeUndefined();

    const meeting = charterInputForDecision(
      { tenantSlug: 'acme', decisionType: 'meeting_scheduling', amount: 99, recipients: 4 },
      opts(),
      NOW
    );
    expect(meeting?.action).toMatchObject({
      action_class: 'send_message_external',
      decision_type: 'meeting_scheduling',
      reversible: false,
      irreversible_action_name: 'meeting_scheduling',
      estimated_loss: 0,
      blast_radius: { recipients: 4 },
    });
    expect(meeting?.action.amount).toBeUndefined();
    expect(meeting?.amountUnknown).toBeUndefined();

    // The two pre-vocabulary types keep their exact legacy facts (no per-type delegation).
    const spend = charterInputForDecision(
      { tenantSlug: 'acme', decisionType: 'operational_spend', amount: 10 },
      opts(),
      NOW
    );
    expect(spend?.action.decision_type).toBeUndefined();
    expect(spend?.action.blast_radius).toBeUndefined();
  });

  it('maps a customer message to an irreversible send_message_external naming customer_outbound', () => {
    const c = charterInputForCustomerOutbound({ tenantSlug: 'acme' }, opts(), NOW);
    expect(c?.action).toMatchObject({
      action_class: 'send_message_external',
      reversible: false,
      irreversible_action_name: 'customer_outbound',
      reputational_class: 'B',
      blast_radius: { recipients: 1 },
    });
    expect(c?.action.actor).toMatchObject({
      id: 'kyberion://agent/acme/_/customer-conversation',
      on_behalf_of: 'user:owner',
    });
    expect(charterInputForCustomerOutbound({}, opts(), NOW)).toBeUndefined();
    expect(
      charterInputForCustomerOutbound({ tenantSlug: 'other-co' }, opts(), NOW)
    ).toBeUndefined();
  });

  it('a charter that does not delegate customer messages denies them (a human decides)', () => {
    const c = charterInputForCustomerOutbound({ tenantSlug: 'acme' }, opts(), NOW)!;
    const evaluated = evaluateUnderCharter(
      c.scope,
      c.action,
      { accountable_available: true, available_deputies: [] },
      opts(),
      NOW
    );
    expect(evaluated?.decision.decision).toBe('deny');
    expect(evaluated?.decision.amendment?.field).toBe(
      'envelope.external_effects.send_message_external'
    );
  });
});

describe('charterInputForBrowserExtension', () => {
  let root = '';
  let savedPersona: string | undefined;
  let savedRole: string | undefined;
  const opts = () => ({ rootDir: root });
  const scope = { kind: 'organization', tenant_slug: 'acme' } as const;
  const FORMS = 'https://forms.example';
  const ask = (operations: string[], origin = FORMS) =>
    charterInputForBrowserExtension(
      { scope, agentId: 'browser-worker', origin, operations },
      opts(),
      NOW
    );

  beforeAll(() => {
    root = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `charter-ext-${randomUUID()}`
    );
    savedPersona = process.env.KYBERION_BASE_ROLE;
    savedRole = process.env.MISSION_ROLE;
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.MISSION_ROLE = 'mission_controller';
    acceptCharter(
      {
        draft: {
          charter_id: 'chr-acme-ext',
          scope,
          accountable: {
            actor: 'user:owner',
            authority_basis: { kind: 'officer', evidence_ref: 'registry-extract' },
            expires_at: '2026-12-31T00:00:00.000Z',
            deputies: [],
          },
          envelope: {
            money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
            data_tier: { read: [], write: [] },
            external_effects: {},
            irreversible: 'named_actions_only',
            irreversible_named_actions: ['browser:extension_execute'],
            external_operations: [
              {
                operation_id: 'browser:extension_execute',
                origin: FORMS,
                operation: 'submit_form',
              },
              { operation_id: 'browser:extension_execute', origin: FORMS, operation: 'delete' },
            ],
          },
          appetite: {
            max_loss_per_incident: 0,
            reputational_class_max: 'B',
            blast_radius_max: { recipients: 1, systems: 1 },
            tripwires: [],
          },
        },
        statement: 'I am accountable.',
        acceptedBy: humanActor('owner'),
        validation: { holder_role: 'owner' },
        now: NOW,
      },
      opts()
    );
  });
  afterAll(() => {
    if (savedPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
    else process.env.KYBERION_BASE_ROLE = savedPersona;
    if (savedRole === undefined) delete process.env.MISSION_ROLE;
    else process.env.MISSION_ROLE = savedRole;
    if (root) safeRmSync(root, { recursive: true, force: true });
  });

  it('allows a run whose every high-risk operation is granted on this origin', () => {
    const c = ask(['submit_form', 'delete', 'submit_form']);
    expect(c?.action).toMatchObject({
      action_class: 'target_scoped_external_operation',
      irreversible_action_name: 'browser:extension_execute',
      reversible: false,
    });
    const evaluated = evaluateUnderCharter(
      c!.scope,
      c!.action,
      { accountable_available: true, available_deputies: [] },
      opts(),
      NOW
    );
    expect(evaluated?.decision.decision).toBe('allow');
  });

  it('leaves the run to a human when any operation or the origin is not granted', () => {
    expect(ask(['submit_form', 'upload_file'])).toBeUndefined();
    expect(ask(['submit_form'], 'https://other.example')).toBeUndefined();
    expect(ask([])).toBeUndefined();
    // Spending money and entering credentials can never be granted.
    expect(ask(['purchase'])).toBeUndefined();
    expect(ask(['credential_submit'])).toBeUndefined();
  });

  it('accepts only https origins and the delegable operations in a grant', () => {
    const grant = (origin: string, operation: string) =>
      parseExternalOperationGrant({ operation_id: 'browser:extension_execute', origin, operation });
    expect(grant(FORMS, 'upload_file')).toEqual({
      operation_id: 'browser:extension_execute',
      origin: FORMS,
      operation: 'upload_file',
    });
    expect(grant(FORMS, 'purchase')).toBeUndefined();
    expect(grant(FORMS, 'credential_submit')).toBeUndefined();
    expect(grant('http://forms.example', 'submit_form')).toBeUndefined();
    expect(grant(`${FORMS}/path`, 'submit_form')).toBeUndefined();
  });
});
