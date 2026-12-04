import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { main } from './security-ledger.js';

const tenant = 'ledger-cli-' + randomUUID().slice(0, 8);
const root = path.join(
  pathResolver.rootDir(),
  'active/shared/tmp',
  'security-ledger-cli-' + randomUUID()
);

beforeAll(() => {
  vi.stubEnv('KYBERION_BASE_ROLE', 'ecosystem_architect');
  vi.stubEnv('MISSION_ROLE', 'mission_controller');
  safeMkdir(path.join(root, 'knowledge/personal/tenants'), { recursive: true });
  safeWriteFile(
    path.join(root, 'knowledge/personal/tenants', tenant + '.json'),
    JSON.stringify({
      tenant_slug: tenant,
      display_name: tenant,
      status: 'active',
      assigned_role: 'owner',
    })
  );
  const entry = {
    service_id: 'svc:crm',
    name: 'CRM',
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
  safeWriteFile(path.join(root, 'draft.json'), JSON.stringify({ entries: [entry] }));
  safeWriteFile(
    path.join(root, 'plan.json'),
    JSON.stringify({
      dispositions: [
        { service_id: 'svc:crm', action: 'accept', justification: 'Public data only.' },
      ],
    })
  );
  main([
    '--tenant',
    tenant,
    '--root-dir',
    root,
    '--draft',
    'draft.json',
    '--promoted-by',
    'tester',
  ]);
});

afterAll(() => {
  safeRmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('security:ledger --apply-dispositions', () => {
  it('previews the bound plan on a dry run', () => {
    const lines: string[] = [];
    main(
      ['--tenant', tenant, '--root-dir', root, '--apply-dispositions', 'plan.json', '--dry-run'],
      (line) => lines.push(String(line))
    );
    expect(lines.join('\n')).toMatch(/"digest": "[a-f0-9]{64}"/u);
    expect(lines.join('\n')).toContain('svc:crm');
    expect(lines.at(-1)).toContain('DRY RUN');
  });

  it('applies nothing without a charter or an approval', () => {
    const lines: string[] = [];
    main(
      [
        '--tenant',
        tenant,
        '--root-dir',
        root,
        '--apply-dispositions',
        'plan.json',
        '--promoted-by',
        'tester',
      ],
      (line) => lines.push(String(line))
    );
    expect(lines.at(-1)).toContain('no charter decided');
    const listed: string[] = [];
    main(['--tenant', tenant, '--root-dir', root, '--list'], (line) => listed.push(String(line)));
    expect(JSON.parse(listed[0]!)[0]).toMatchObject({
      version: 1,
      entry: { review_status: 'pending' },
    });
  });

  it('refuses mixing actions', () => {
    expect(() =>
      main(['--tenant', tenant, '--root-dir', root, '--apply-dispositions', 'plan.json', '--list'])
    ).toThrow('mutually exclusive');
  });
});
