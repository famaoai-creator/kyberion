import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as pathResolver from '../path-resolver.js';
import { safeRmSync } from '../secure-io.js';
import { humanActor } from '../contracts/actor.js';
import {
  acceptCharterFromForm,
  parseCharterForm,
  renderAcceptanceStatement,
  statementDigest,
} from '../governance/charter-service.js';
import {
  findActiveCharter,
  findLatestCharterForRenewal,
  retireCharter,
} from '../governance/accountability-charter-registry.js';
import {
  decideAwaitDecisionUnderCharter,
  readCharterDelegableDecisionType,
} from './await-decision-charter.js';

const NOW = new Date('2026-12-02T15:00:00.000Z');
const TYPE = 'internal_document_approval';

describe('decideAwaitDecisionUnderCharter', () => {
  let rootDir = '';
  const saved: Record<string, string | undefined> = {};
  const opts = () => ({ rootDir });

  function sign(decisions: string[]) {
    const parsed = parseCharterForm({
      scope_kind: 'person',
      tenant_slug: '',
      per_action: 0,
      per_day: 0,
      per_month: 0,
      max_loss_per_incident: 0,
      expires_in_days: 30,
      delegated_decisions: decisions,
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const statement = renderAcceptanceStatement({
      form: parsed.form,
      accountableId: 'user:owner',
      displayName: 'Owner',
      now: NOW,
    });
    const head =
      findActiveCharter({ kind: 'person' }, NOW, opts()) ??
      findLatestCharterForRenewal({ kind: 'person' }, opts());
    return acceptCharterFromForm(
      {
        form: parsed.form,
        acceptedBy: humanActor('owner'),
        displayName: 'Owner',
        holderRole: 'owner',
        statementSha256: statementDigest(statement),
        ...(head ? { replaces: head.charter_id } : {}),
        now: NOW,
      },
      opts()
    );
  }

  const decide = (params: Record<string, unknown>, authorizesExecution = false) =>
    decideAwaitDecisionUnderCharter({
      params,
      authorizesExecution,
      scope: { kind: 'person' },
      runId: `run-${randomUUID().slice(0, 8)}`,
      stepId: 'review',
      now: NOW,
      pathOptions: opts(),
    });

  beforeAll(() => {
    rootDir = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `await-charter-${randomUUID()}`
    );
    for (const key of ['KYBERION_BASE_ROLE', 'MISSION_ROLE']) saved[key] = process.env[key];
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    process.env.MISSION_ROLE = 'mission_controller';
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (rootDir) safeRmSync(rootDir, { recursive: true, force: true });
  });

  it('reads only a well-formed author mark', () => {
    expect(readCharterDelegableDecisionType({ charter_delegable: { decision_type: TYPE } })).toBe(
      TYPE
    );
    expect(readCharterDelegableDecisionType({})).toBeNull();
    expect(readCharterDelegableDecisionType({ charter_delegable: true })).toBeNull();
    expect(
      readCharterDelegableDecisionType({ charter_delegable: { decision_type: 'Bad Type!' } })
    ).toBeNull();
  });

  it('keeps an unmarked step human even under a charter that names the type', () => {
    const charter = sign([TYPE]);
    expect(decide({})).toBeNull();
    retireCharter(charter, humanActor('owner'), 'test', opts(), NOW);
  });

  it('keeps a step that authorizes execution human', () => {
    const charter = sign([TYPE]);
    expect(decide({ charter_delegable: { decision_type: TYPE } }, true)).toBeNull();
    retireCharter(charter, humanActor('owner'), 'test', opts(), NOW);
  });

  it('keeps a marked step human when the charter does not name the type', () => {
    const charter = sign([]);
    expect(decide({ charter_delegable: { decision_type: TYPE } })).toBeNull();
    retireCharter(charter, humanActor('owner'), 'test', opts(), NOW);
  });

  it('decides a marked step under a charter that names the type', () => {
    const charter = sign([TYPE]);
    expect(decide({ charter_delegable: { decision_type: TYPE } })).toMatchObject({
      charterId: charter.charter_id,
      decisionType: TYPE,
      responsible: 'user:owner',
    });
  });
});
