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
  MANUAL_STOP_TRIPWIRE,
} from './charter-service.js';
import {
  findActiveCharter,
  findLatestCharterForRenewal,
  recordTripwire,
  retireCharter,
} from './accountability-charter-registry.js';
import { delegateServiceLifecycle } from './service-lifecycle-charter.js';

const NOW = new Date('2026-12-02T12:00:00.000Z');

describe('delegateServiceLifecycle', () => {
  let rootDir = '';
  const saved: Record<string, string | undefined> = {};
  const opts = () => ({ rootDir });

  function signPersonalCharter(decisions: string[], externalOperations: unknown[] = []) {
    const parsed = parseCharterForm({
      scope_kind: 'person',
      tenant_slug: '',
      per_action: 0,
      per_day: 0,
      per_month: 0,
      max_loss_per_incident: 0,
      expires_in_days: 30,
      delegated_decisions: decisions,
      ...(externalOperations.length ? { external_operations: externalOperations } : {}),
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const statement = renderAcceptanceStatement({
      form: parsed.form,
      accountableId: 'user:owner',
      displayName: 'Owner',
      now: NOW,
    });
    // A retired head still anchors the chain (renewal rule).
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

  beforeAll(() => {
    rootDir = path.join(
      pathResolver.rootDir(),
      'active',
      'shared',
      'tmp',
      `svc-charter-${randomUUID()}`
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

  const ask = () =>
    delegateServiceLifecycle({
      scope: { kind: 'person' },
      serviceName: 'presence-studio',
      operation: 'restart',
      now: NOW,
      pathOptions: opts(),
    });

  it('keeps the confirmation without a charter', () => {
    expect(ask()).toMatchObject({ delegated: false });
  });

  it('keeps the confirmation when the charter does not name service_lifecycle', () => {
    const charter = signPersonalCharter([]);
    expect(ask()).toMatchObject({ delegated: false });
    retireCharter(charter, humanActor('owner'), 'test', opts(), NOW);
  });

  it('lets a charter name one service and operation instead of every service', () => {
    const charter = signPersonalCharter(
      [],
      [{ operation_id: 'service:lifecycle', service: 'presence-studio', operation: 'restart' }]
    );
    expect(ask()).toMatchObject({ delegated: true, charterId: charter.charter_id });
    expect(
      delegateServiceLifecycle({
        scope: { kind: 'person' },
        serviceName: 'chronos-mirror',
        operation: 'restart',
        now: NOW,
        pathOptions: opts(),
      })
    ).toMatchObject({ delegated: false });
    expect(
      delegateServiceLifecycle({
        scope: { kind: 'person' },
        serviceName: 'presence-studio',
        operation: 'stop',
        now: NOW,
        pathOptions: opts(),
      })
    ).toMatchObject({ delegated: false });
    retireCharter(charter, humanActor('owner'), 'test', opts(), NOW);
  });

  it('lets the change run under a charter that names it, and a stop halts it', () => {
    const charter = signPersonalCharter(['service_lifecycle']);
    expect(ask()).toMatchObject({ delegated: true, charterId: charter.charter_id });
    recordTripwire(charter, MANUAL_STOP_TRIPWIRE, 'owner pressed stop', opts(), NOW);
    expect(ask()).toMatchObject({ delegated: false });
  });
});
