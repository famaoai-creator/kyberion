import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withExecutionContext } from '../authority.js';
import { humanActor } from '../contracts/actor.js';
import { retireCharter } from '../governance/accountability-charter-registry.js';
import {
  acceptCharterFromForm,
  parseCharterForm,
  renderAcceptanceStatement,
  statementDigest,
} from '../governance/charter-service.js';
import { memberProfilePath, writeMemberProfile } from '../organization/member-registry.js';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import {
  findServiceRecord,
  promoteSecurityLedger,
  type SecurityAssetEntry,
} from './security-asset-ledger.js';
import {
  applyShadowDispositions,
  assertDispositionApproval,
  bindShadowDispositions,
  decideShadowDispositionsUnderCharter,
  parseShadowDispositions,
} from './security-ledger-disposition.js';

const cleanup = new Set<string>();
let tenant = '';
let options: { rootDir: string; env: NodeJS.ProcessEnv };

function entry(id: string): SecurityAssetEntry {
  return {
    service_id: id,
    name: id,
    category: 'saas',
    endpoints: [],
    exposure: 'public',
    data_classification: 'unknown',
    auth_method: 'unknown',
    mfa_status: 'unknown',
    log_access: 'unknown',
    account_admin: 'unknown',
    owner: 'unknown',
    department: 'unknown',
    contract_ref: 'none',
    discovery_sources: ['S-8'],
    last_verified: 'unverified',
    shadow: true,
    review_status: 'pending',
  };
}

beforeEach(() => {
  vi.stubEnv('KYBERION_BASE_ROLE', 'ecosystem_architect');
  vi.stubEnv('MISSION_ROLE', 'mission_controller');
  tenant = 'ledger-chr-' + randomUUID().slice(0, 8);
  const fixtureRoot = path.join(
    pathResolver.rootDir(),
    'active/shared/tmp',
    'security-ledger-disposition-' + randomUUID()
  );
  cleanup.add(fixtureRoot);
  cleanup.add(pathResolver.knowledge('confidential/' + tenant));
  cleanup.add(pathResolver.rootResolve('active/shared/runtime/tenants/' + tenant));
  options = { rootDir: fixtureRoot, env: {} as NodeJS.ProcessEnv };
  const tenantDir = path.join(fixtureRoot, 'knowledge/personal/tenants');
  safeMkdir(tenantDir, { recursive: true });
  safeWriteFile(
    path.join(tenantDir, tenant + '.json'),
    JSON.stringify({
      tenant_slug: tenant,
      display_name: tenant,
      status: 'active',
      assigned_role: 'owner',
    })
  );
  promoteSecurityLedger(
    tenant,
    { entries: [entry('svc:crm'), entry('svc:wiki'), entry('svc:old-form')] },
    { ...options, promotedBy: 'tester' }
  );
});

afterEach(() => {
  withExecutionContext('ecosystem_architect', () => {
    for (const file of cleanup) safeRmSync(file, { recursive: true, force: true });
  });
  cleanup.clear();
  vi.unstubAllEnvs();
});

function signCharter(decisions: string[]) {
  const member = 'ledger-owner-' + tenant.slice(-8);
  cleanup.add(memberProfilePath(member));
  withExecutionContext('sovereign_concierge', () =>
    writeMemberProfile({
      member_id: member,
      display_name: 'Ledger owner',
      status: 'active',
      memberships: [{ tenant_slug: tenant, role: 'owner' }],
      access_registrations: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  );
  const now = new Date();
  const parsed = parseCharterForm({
    scope_kind: 'organization',
    tenant_slug: tenant,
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
    accountableId: 'user:' + member,
    displayName: 'Ledger owner',
    now,
  });
  const charter = acceptCharterFromForm({
    form: parsed.form,
    acceptedBy: humanActor(member),
    displayName: 'Ledger owner',
    holderRole: 'owner',
    statementSha256: statementDigest(statement),
    now,
  });
  return { charter, retire: () => retireCharter(charter, humanActor(member), 'test done') };
}

const plan = () =>
  parseShadowDispositions({
    dispositions: [
      { service_id: 'svc:old-form', action: 'retire', justification: 'Form replaced in 2025.' },
      {
        service_id: 'svc:crm',
        action: 'govern',
        set: { owner: 'sales-ops', contract_ref: 'CTR-42' },
        justification: 'Contract found in the procurement system.',
      },
      { service_id: 'svc:wiki', action: 'accept', justification: 'Free tier, public data only.' },
    ],
  });

describe('security ledger shadow dispositions', () => {
  it('validates the plan and binds it to the current heads', () => {
    expect(() =>
      parseShadowDispositions([{ service_id: 'svc:crm', action: 'govern', justification: 'x' }])
    ).toThrow('govern needs set');
    expect(() =>
      parseShadowDispositions([
        { service_id: 'svc:crm', action: 'retire', justification: 'x', set: { owner: 'a' } },
      ])
    ).toThrow('set applies to govern only');
    expect(() =>
      parseShadowDispositions([
        { service_id: 'svc:crm', action: 'govern', justification: 'x', set: { name: 'a' } },
      ])
    ).toThrow('set only accepts');
    const bound = bindShadowDispositions(tenant, plan(), options);
    expect(bindShadowDispositions(tenant, [...plan()].reverse(), options).digest).toBe(
      bound.digest
    );
    expect(() => bindShadowDispositions(tenant, [...plan(), plan()[0]!], options)).toThrow(
      'named twice'
    );
    expect(() =>
      bindShadowDispositions(
        tenant,
        [{ service_id: 'svc:none', action: 'accept', justification: 'x' }],
        options
      )
    ).toThrow('no active ledger record');
  });

  it('decides under a charter naming security_ledger_disposition and applies each disposition', () => {
    const bound = bindShadowDispositions(tenant, plan(), options);
    expect(decideShadowDispositionsUnderCharter(bound)).toBeNull();
    const { charter, retire } = signCharter(['security_ledger_disposition']);
    const ref = decideShadowDispositionsUnderCharter(bound);
    expect(ref).toBe('charter:' + charter.charter_id);
    const applied = applyShadowDispositions(bound, {
      ...options,
      promotedBy: 'agent:ledger',
      approvalId: ref!,
    });
    expect(applied).toEqual([
      { service_id: 'svc:crm', action: 'govern', version: 2, shadow: false },
      { service_id: 'svc:old-form', action: 'retire', version: 2, shadow: true },
      { service_id: 'svc:wiki', action: 'accept', version: 2, shadow: true },
    ]);
    expect(findServiceRecord(tenant, 'svc:old-form', options)).toMatchObject({
      status: 'retired',
      approval_id: ref,
    });
    expect(findServiceRecord(tenant, 'svc:crm', options)?.entry).toMatchObject({
      owner: 'sales-ops',
      contract_ref: 'CTR-42',
      shadow: false,
    });
    expect(findServiceRecord(tenant, 'svc:wiki', options)?.entry).toMatchObject({
      review_status: 'verified',
      provenance: { evidence: ['disposition:accept:Free tier, public data only.'] },
    });
    // The heads moved on: the same plan cannot be applied twice.
    expect(() =>
      applyShadowDispositions(bound, { ...options, promotedBy: 'agent:ledger', approvalId: ref! })
    ).toThrow('[SECURITY_LEDGER_DISPOSITION]');
    retire();
  });

  it('leaves the plan to a person without a charter naming it', () => {
    const bound = bindShadowDispositions(tenant, plan(), options);
    expect(() => assertDispositionApproval(bound, 'missing-request')).toThrow();
    // A charter that does not name security_ledger_disposition does not decide.
    const { retire } = signCharter(['learning_promotion']);
    expect(decideShadowDispositionsUnderCharter(bound)).toBeNull();
    retire();
  });
});
