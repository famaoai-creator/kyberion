import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as pathResolver from '../path-resolver.js';
import { safeRmSync } from '../secure-io.js';
import { humanActor } from '../contracts/actor.js';

vi.mock('./charter-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./charter-service.js')>()),
  // The installed runtime of the host must not change what is signed here.
  pendingPersonalActivation: () => null,
  activatePersonalAgentAfterCharter: vi.fn(),
}));

import {
  acceptCharterFromForm,
  parseCharterForm,
  renderAcceptanceStatement,
  statementDigest,
} from './charter-service.js';
import {
  findActiveCharter,
  findLatestCharterForRenewal,
  retireCharter,
} from './accountability-charter-registry.js';
import {
  acceptRelayedCharter,
  isAgentRelayedCharter,
  relayedCharterDecisionTypes,
  relayedCharterFormViolations,
  renderRelayedCharterStatement,
} from './relayed-charter.js';

const NOW = new Date('2026-12-03T03:00:00.000Z');
const OWNER = 'user:owner';
const SESSION = 'claude-code:cse_test';

function form(overrides: Record<string, unknown> = {}) {
  const parsed = parseCharterForm({
    scope_kind: 'person',
    tenant_slug: '',
    per_action: 0,
    per_day: 0,
    per_month: 0,
    max_loss_per_incident: 0,
    expires_in_days: 1,
    delegated_decisions: [],
    reputational_class_max: 'A',
    ...overrides,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.form;
}

describe('relayed personal charter', () => {
  let rootDir = '';
  const saved: Record<string, string | undefined> = {};
  const opts = () => ({ rootDir });
  const input = (f = form()) => ({
    form: f,
    ownerId: OWNER,
    displayName: 'Owner',
    sessionRef: SESSION,
    now: NOW,
  });

  beforeAll(() => {
    for (const key of ['KYBERION_BASE_ROLE', 'MISSION_ROLE']) saved[key] = process.env[key];
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.MISSION_ROLE = 'mission_controller';
  });
  afterEach(() => {
    if (rootDir) safeRmSync(rootDir, { recursive: true, force: true });
    rootDir = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `relayed-charter-${randomUUID()}`
    );
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (rootDir) safeRmSync(rootDir, { recursive: true, force: true });
  });
  rootDir = path.join(
    pathResolver.rootDir(),
    'active',
    'shared',
    'tmp',
    `relayed-charter-${randomUUID()}`
  );

  it('allows only internal, reversible, class A decisions', () => {
    const allowed = relayedCharterDecisionTypes();
    expect(allowed).toEqual(
      expect.arrayContaining(['internal_document_approval', 'service_lifecycle'])
    );
    for (const wider of [
      'operational_spend',
      'external_reply',
      'access_grant',
      'pipeline_trust_grant',
      'ingress_expose',
      'browser_interactive',
    ])
      expect(allowed).not.toContain(wider);
  });

  it('refuses anything wider than the narrow envelope', () => {
    expect(relayedCharterFormViolations(form())).toEqual([]);
    const wide = [
      form({ scope_kind: 'organization', tenant_slug: 'acme' }),
      form({ per_action: 1, per_day: 1, per_month: 1 }),
      form({ expires_in_days: 2 }),
      form({ delegated_decisions: ['external_reply'], reputational_class_max: 'B' }),
      form({
        external_operations: [
          { operation_id: 'vcs:push', repository: 'https://github.com/x/y', branch_pattern: 'a/*' },
        ],
      }),
    ];
    for (const f of wide) {
      expect(relayedCharterFormViolations(f).length).toBeGreaterThan(0);
      expect(() => renderRelayedCharterStatement(input(f))).toThrow(/RELAYED_CHARTER/);
    }
  });

  it('records the exact relayed statement as weakest-assurance evidence', () => {
    const { statement, statement_sha256 } = renderRelayedCharterStatement(input());
    expect(statement).toContain(SESSION);
    const charter = acceptRelayedCharter({ ...input(), statementSha256: statement_sha256 }, opts());
    expect(isAgentRelayedCharter(charter)).toBe(true);
    expect(charter.accountable.authority_basis.evidence_ref).toBe('agent-relayed:' + SESSION);
    expect(charter.accountable.actor).toBe(OWNER);
    expect(Date.parse(charter.accountable.expires_at) - NOW.getTime()).toBe(86_400_000);
    expect(findActiveCharter({ kind: 'person' }, NOW, opts())?.charter_id).toBe(charter.charter_id);
  });

  it('refuses a statement the human did not see', () => {
    const shown = renderAcceptanceStatement({
      form: form(),
      accountableId: OWNER,
      displayName: 'Owner',
      now: NOW,
    });
    // The plain statement lacks the relayed clause; its digest does not bind.
    expect(() =>
      acceptRelayedCharter({ ...input(), statementSha256: statementDigest(shown) }, opts())
    ).toThrow(/statement changed/);
  });

  it('never replaces a charter the human signed on a surface, but renews a relayed one', () => {
    const relayed = acceptRelayedCharter(
      { ...input(), statementSha256: renderRelayedCharterStatement(input()).statement_sha256 },
      opts()
    );
    const renewed = acceptRelayedCharter(
      {
        ...input(),
        statementSha256: renderRelayedCharterStatement(input()).statement_sha256,
      },
      opts()
    );
    expect(renewed.replaces_charter_id).toBe(relayed.charter_id);
    retireCharter(renewed, humanActor('owner'), 'test', opts(), NOW);

    const signed = form({ expires_in_days: 30 });
    const statement = renderAcceptanceStatement({
      form: signed,
      accountableId: OWNER,
      displayName: 'Owner',
      now: NOW,
    });
    const head = findLatestCharterForRenewal({ kind: 'person' }, opts());
    const surface = acceptCharterFromForm(
      {
        form: signed,
        acceptedBy: humanActor('owner'),
        displayName: 'Owner',
        holderRole: 'owner',
        statementSha256: statementDigest(statement),
        ...(head ? { replaces: head.charter_id } : {}),
        now: NOW,
      },
      opts()
    );
    expect(isAgentRelayedCharter(surface)).toBe(false);
    expect(() =>
      acceptRelayedCharter(
        { ...input(), statementSha256: renderRelayedCharterStatement(input()).statement_sha256 },
        opts()
      )
    ).toThrow(/signed by the human/);
  });
});
