import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const policyState = vi.hoisted(() => ({
  corrupt: false,
  missing: false,
  incomplete: '' as
    | ''
    | 'empty'
    | 'missing_discussion-create-requests_prefixes'
    | 'shadowed_discussion-create-requests'
    | 'shared_discussion-create-requests',
}));
vi.mock('../fs-primitives.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../fs-primitives.js')>();
  return {
    ...real,
    rawExistsSync: (file: string) =>
      policyState.missing && path.basename(file) === 'security-policy.json'
        ? false
        : real.rawExistsSync(file),
    rawReadTextFile: (file: string) => {
      const raw = real.rawReadTextFile(file);
      if (path.basename(file) !== 'security-policy.json') return raw;
      if (policyState.corrupt) return '{ invalid policy';
      if (policyState.incomplete === 'empty') return '{}';
      if (!policyState.incomplete) return raw;
      const policy = JSON.parse(raw);
      if (policyState.incomplete === 'missing_discussion-create-requests_prefixes') {
        policy.tenant_scope.protected_prefixes = policy.tenant_scope.protected_prefixes.filter(
          (prefix: string) =>
            !prefix.startsWith('active/shared/runtime/discussion-create-requests/')
        );
      } else if (policyState.incomplete === 'shadowed_discussion-create-requests') {
        policy.tenant_scope.protected_prefixes.unshift('active/shared/runtime/');
      } else {
        policy.tenant_scope.shared_prefixes.push(
          'active/shared/runtime/discussion-create-requests/'
        );
      }
      return JSON.stringify(policy);
    },
  };
});

import { withExecutionContext as initialContext } from '../authority.js';
import { rootDir } from '../path-resolver.js';
import * as initialIO from '../secure-io.js';

const SOURCE_ROOT = rootDir();
const ROOT = path.join(
  SOURCE_ROOT,
  'active/shared/tmp/discussion-create-requests-boundary-' + process.pid
);
let withExecutionContext = initialContext;
let { safeReadFile, safeRmSync, safeWriteFile, safeSymlinkSync, safeLinkExclusiveSync } = initialIO;
let guard: typeof import('../tier-guard.js');
let retention: typeof import('../storage/storage-retention-catalog.js');
const savedRoot = process.env.KYBERION_ROOT;

// A fresh root preserves the real logical tier paths. The ordinary Vitest
// live-store remap deliberately places bytes outside the protected root.
beforeAll(async () => {
  initialContext('ecosystem_architect', () => {
    initialIO.safeWriteFile(
      path.join(ROOT, 'package.json'),
      '{"name":"discussion-create-requests-policy-fixture"}'
    );
    const copy = (relative: string): void => {
      for (const name of initialIO.safeReaddir(path.join(SOURCE_ROOT, relative))) {
        const file = path.join(relative, name);
        const source = path.join(SOURCE_ROOT, file);
        const stat = initialIO.safeLstat(source);
        if (stat.isSymbolicLink()) throw new Error('Linked governance fixture');
        if (stat.isDirectory()) copy(file);
        else if (/\.(?:json|yaml)$/u.test(name)) {
          const target = path.join(ROOT, file);
          initialIO.safeMkdir(path.dirname(target), { recursive: true });
          // Re-creatable policy fixtures retain guarded copy checks without per-file fsync.
          initialIO.safeCopyFileSync(source, target);
        }
      }
    };
    copy('knowledge/product/governance');
    copy('knowledge/product/schemas');
  });
  process.env.KYBERION_ROOT = ROOT;
  vi.resetModules();
  ({ safeReadFile, safeRmSync, safeWriteFile, safeSymlinkSync, safeLinkExclusiveSync } =
    await import('../secure-io.js'));
  ({ withExecutionContext } = await import('../authority.js'));
  guard = await import('../tier-guard.js');
  retention = await import('../storage/storage-retention-catalog.js');
  expect((await import('../path-resolver.js')).rootDir()).toBe(ROOT);
}, 30_000);

const STORE = 'active/shared/runtime/discussion-create-requests';
const TENANT = 'request-boundary-' + process.pid;
const OTHER = 'request-other-' + process.pid;
const session = (tenant = TENANT) =>
  path.join(ROOT, STORE, 'confidential', tenant, 'tenant/session.json');
const personal = path.join(
  ROOT,
  STORE,
  'personal/shared/unscoped/boundary-' + process.pid + '.json'
);
const keys = [
  'KYBERION_BASE_ROLE',
  'MISSION_ROLE',
  'SYSTEM_ROLE',
  'MISSION_ID',
  'KYBERION_TENANT',
  'KYBERION_SUDO',
  'KYBERION_SUDO_SCOPE',
  'KYBERION_AGENT_TIER',
] as const;
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const privileged = <T>(fn: () => T) => withExecutionContext('ecosystem_architect', fn);
const restricted = <T>(fn: () => T, tenant?: string) =>
  withExecutionContext('chronos_tenant_runner', fn, undefined, tenant);

function cleanup(): void {
  policyState.corrupt = false;
  policyState.missing = false;
  policyState.incomplete = '';
  privileged(() => {
    for (const tenant of [TENANT, OTHER])
      safeRmSync(path.join(ROOT, STORE, 'confidential', tenant), { recursive: true, force: true });
    safeRmSync(personal, { force: true });
  });
}

beforeEach(() => {
  for (const key of keys) delete process.env[key];
  cleanup();
  privileged(() => {
    safeWriteFile(session(), 'own tenant receipt');
    safeWriteFile(session(OTHER), 'other tenant receipt');
    safeWriteFile(personal, 'private receipt');
  });
});

afterAll(() => {
  cleanup();
  if (savedRoot === undefined) delete process.env.KYBERION_ROOT;
  else process.env.KYBERION_ROOT = savedRoot;
  initialContext('ecosystem_architect', () =>
    initialIO.safeRmSync(ROOT, { recursive: true, force: true })
  );
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('durable discussion-create-requests storage uses real secureIO tier and tenant boundaries', () => {
  it('classifies discussion-create-requests tiers without changing legacy metrics classification', () => {
    expect(guard.detectTier(session())).toBe('confidential');
    expect(guard.detectTier(personal)).toBe('personal');
    expect(
      guard.detectTier(path.join(ROOT, 'active/shared/runtime/usage-ledger/personal/shared/x'))
    ).toBe('public');
  });

  it('allows the existing architect authority to persist and read the protected state', () =>
    privileged(() => {
      expect(safeReadFile(session(), { encoding: 'utf8' })).toBe('own tenant receipt');
      expect(safeReadFile(personal, { encoding: 'utf8' })).toBe('private receipt');
    }));

  it('denies actual cross-tenant reads and writes while permitting own-tenant reads', () =>
    restricted(() => {
      expect(safeReadFile(session(), { encoding: 'utf8' })).toBe('own tenant receipt');
      expect(() => safeReadFile(session(OTHER), { encoding: 'utf8' })).toThrow(
        /tenant.scope_violation/
      );
      expect(() => safeWriteFile(session(OTHER), 'replace')).toThrow(/tenant.scope_violation/);
      expect(() => safeReadFile(personal, { encoding: 'utf8' })).toThrow(
        /tenant.scope_invalid_prefix/
      );
    }, TENANT));

  it('does not let default runtime grants write a tier that the identity cannot write', () =>
    restricted(() => {
      expect(guard.validateWritePermission(session()).allowed).toBe(false);
      expect(() => safeWriteFile(session(), 'replace')).toThrow(
        /SECURITY|POLICY|Higher tier required|Sovereign Sanctuary/
      );
      expect(() => safeWriteFile(personal, 'replace')).toThrow(
        /SECURITY|POLICY|Higher tier required|Sovereign Sanctuary/
      );
    }, TENANT));

  it('denies unprivileged reads of both protected tiers', () =>
    restricted(() => {
      expect(() => safeReadFile(session(), { encoding: 'utf8' })).toThrow(
        /SECURITY|POLICY|Higher tier required|Sovereign Sanctuary/
      );
      expect(() => safeReadFile(personal, { encoding: 'utf8' })).toThrow(
        /SECURITY|POLICY|Higher tier required|Sovereign Sanctuary/
      );
    }));

  it('fails closed for missing policy on protected and bootstrap state under an explicit role', () =>
    privileged(() => {
      policyState.missing = true;
      for (const file of [session(), personal]) {
        expect(guard.validateReadPermission(file).allowed).toBe(false);
        expect(guard.validateWritePermission(file).allowed).toBe(false);
        expect(() => safeReadFile(file, { encoding: 'utf8' })).toThrow(
          /security-policy.json is missing/
        );
        expect(() => safeWriteFile(file, 'replace')).toThrow(/security-policy.json is missing/);
      }
      // An explicit role cannot bypass its missing policy through legacy bootstrap paths.
      for (const relative of [
        'knowledge/personal/bootstrap.md',
        'active/shared/runtime/usage-ledger/personal/shared/bootstrap.json',
        'active/shared/runtime/execution-metrics/confidential/acme/bootstrap.json',
      ]) {
        const file = path.join(ROOT, relative);
        expect(guard.validateReadPermission(file).allowed).toBe(false);
        expect(guard.validateWritePermission(file).allowed).toBe(false);
        expect(guard.validateReadPermission(file).reason).toContain(
          'ROLE_NARROWING_POLICY_UNAVAILABLE'
        );
      }
      policyState.missing = false;
    }));

  it('preserves only role-less missing-policy scratch bootstrap while denying protected discussion state', () => {
    policyState.missing = true;
    try {
      for (const file of [
        session(),
        personal,
        path.join(ROOT, 'knowledge/personal/bootstrap.md'),
      ]) {
        expect(guard.validateReadPermission(file).allowed).toBe(false);
        expect(guard.validateWritePermission(file).allowed).toBe(false);
      }
      const scratch = path.join(ROOT, 'active/shared/tmp/bootstrap.md');
      expect(guard.validateReadPermission(scratch).allowed).toBe(true);
      expect(guard.validateWritePermission(scratch).allowed).toBe(true);
      for (const relative of [
        'active/shared/runtime/usage-ledger/personal/shared/bootstrap.json',
        'active/shared/runtime/execution-metrics/confidential/acme/bootstrap.json',
      ]) {
        const file = path.join(ROOT, relative);
        expect(guard.validateReadPermission(file).allowed).toBe(true);
        expect(guard.validateWritePermission(file).allowed).toBe(false);
        expect(guard.validateWritePermission(file).reason).toContain(
          'security-policy.json is missing'
        );
      }
    } finally {
      policyState.missing = false;
    }
  });

  it.each([
    'empty',
    'missing_discussion-create-requests_prefixes',
    'shadowed_discussion-create-requests',
    'shared_discussion-create-requests',
  ] as const)(
    'fails closed before discussion-create-requests access for a loaded but invalid %s policy declaration',
    (mode) =>
      privileged(() => {
        policyState.incomplete = mode;
        try {
          for (const file of [session(), personal]) {
            expect(guard.validateReadPermission(file).allowed).toBe(false);
            expect(guard.validateWritePermission(file).allowed).toBe(false);
            expect(() => safeReadFile(file, { encoding: 'utf8' })).toThrow(
              mode === 'empty' ? /ROLE_NARROWING_INVALID/ : /hearing.policy_declaration_invalid/
            );
            expect(() => safeWriteFile(file, 'must not replace')).toThrow(
              mode === 'empty' ? /ROLE_NARROWING_INVALID/ : /hearing.policy_declaration_invalid/
            );
          }
          if (mode === 'missing_discussion-create-requests_prefixes') {
            const metrics = path.join(
              ROOT,
              'active/shared/runtime/usage-ledger/personal/shared/x.json'
            );
            expect(guard.validateReadPermission(metrics).allowed).toBe(true);
            expect(guard.validateWritePermission(metrics).allowed).toBe(true);
          }
        } finally {
          policyState.incomplete = '';
        }
        expect(safeReadFile(session(), { encoding: 'utf8' })).toBe('own tenant receipt');
        expect(safeReadFile(personal, { encoding: 'utf8' })).toBe('private receipt');
      })
  );

  it('fails closed for corrupt policy on actual protected reads and writes', () =>
    privileged(() => {
      policyState.corrupt = true;
      for (const file of [session(), personal]) {
        expect(guard.validateReadPermission(file).allowed).toBe(false);
        expect(guard.validateWritePermission(file).allowed).toBe(false);
        expect(() => safeReadFile(file, { encoding: 'utf8' })).toThrow(
          /ROLE_NARROWING_POLICY_UNAVAILABLE/
        );
        expect(() => safeWriteFile(file, 'replace')).toThrow(/ROLE_NARROWING_POLICY_UNAVAILABLE/);
      }
      policyState.corrupt = false;
    }));

  it('does not cross tenants through an ancestor symlink', () => {
    const link = path.join(path.dirname(session()), 'escape');
    privileged(() => safeSymlinkSync(path.dirname(session(OTHER)), link));
    restricted(() => {
      expect(() => safeReadFile(path.join(link, 'session.json'), { encoding: 'utf8' })).toThrow(
        /SECURITY|POLICY/
      );
      expect(() => safeWriteFile(path.join(link, 'session.json'), 'replace')).toThrow(
        /SECURITY|POLICY|Higher tier required/
      );
    }, TENANT);
  });

  it('denies personal writes from a downgraded agent even with an authorized role', () => {
    process.env.KYBERION_AGENT_TIER = 'public';
    privileged(() => {
      expect(() => safeWriteFile(personal, 'replace')).toThrow(/POLICY_BLOCKED/);
    });
  });

  it('does not expose a foreign tenant receipt through a hard-link alias', () => {
    const alias = path.join(path.dirname(session()), 'foreign-link.json');
    privileged(() => safeLinkExclusiveSync(session(OTHER), alias));
    restricted(() => {
      expect(() => safeReadFile(alias, { encoding: 'utf8' })).toThrow(/SECURITY|POLICY/);
      expect(() => safeWriteFile(alias, 'replace')).toThrow(/SECURITY|POLICY|Higher tier required/);
    }, TENANT);
  });

  it('keeps durable discussion-create-requests receipts out of automatic tenant offboarding targets', async () => {
    const { collectScopeTargets } = await import('../storage/scope-offboarding.js');
    privileged(() => {
      const targets = collectScopeTargets('tenant', TENANT);
      expect(
        targets.some((target) => target.path === STORE || target.path.startsWith(STORE + '/'))
      ).toBe(false);
      expect(safeReadFile(session(), { encoding: 'utf8' })).toBe('own tenant receipt');
    });
  });

  it('declares review-required state with no automatic expiry', () => {
    const catalog = retention.loadRetentionCatalog();
    for (const file of [
      STORE,
      STORE + '/confidential/acme/tenant/session.json',
      STORE + '/personal/shared/all/session.json',
    ]) {
      const entry = retention.retentionEntryForPath(catalog, file);
      expect(entry?.path).toBe(STORE);
      expect(entry?.artifact_class).toBe('state');
      expect(entry?.action).toBe('review_required');
      expect(entry?.ttl_days).toBeUndefined();
      expect(entry?.status_rules).toBeUndefined();
    }
  });
});

const directory = () =>
  path.join(
    ROOT,
    STORE,
    'confidential',
    TENANT,
    'by-actor',
    'a'.repeat(64),
    'b'.repeat(64),
    'fbe40394-d0d5-4f28-a342-0ad831b09b61'
  );
async function receiptAccess<T>(write: boolean, fn: () => T) {
  const { withDiscussionRequestReceiptAccess } =
    await import('../discussion/discussion-request-storage-scope.js');
  return withDiscussionRequestReceiptAccess(
    { directory: directory(), scope: { tier: 'confidential', tenant_slug: TENANT }, write },
    fn
  );
}
it('allows only the two exact records under the dedicated capability, without knowledge access', async () => {
  const reservation = path.join(directory(), 'reservation.json');
  await receiptAccess(true, () => {
    safeWriteFile(reservation, 'fixture');
    expect(safeReadFile(reservation)).toBe('fixture');
    for (const file of [
      session(),
      session(OTHER),
      directory().replace('a'.repeat(64), 'c'.repeat(64)) + '/reservation.json',
      directory().replace('b'.repeat(64), 'c'.repeat(64)) + '/reservation.json',
      path.join(ROOT, 'active/shared/runtime/discussions/fixture/events.jsonl'),
      path.join(directory(), 'other.json'),
      path.join(ROOT, 'knowledge/confidential', TENANT, 'other.md'),
    ]) {
      expect(() => safeReadFile(file)).toThrow(/RESOURCE_SCOPE_DENIED/);
      expect(() => safeWriteFile(file, 'forbidden')).toThrow(/RESOURCE_SCOPE_DENIED/);
    }
    expect(() =>
      withExecutionContext('ecosystem_architect', () => safeWriteFile(session(), 'escape'))
    ).toThrow(/RESOURCE_SCOPE_DENIED/);
  });
  await receiptAccess(false, () => {
    expect(safeReadFile(reservation)).toBe('fixture');
    expect(() => safeWriteFile(reservation, 'mutation')).toThrow(/RESOURCE_SCOPE_DENIED/);
  });
});
it('does not permit the former role name or a forged broad capability', async () => {
  // G2: no store role exists. Assuming the former name grants nothing, with or without
  // a broad lookalike ceiling, and a process running as it reads and writes nothing.
  const asFormerRole = <T>(fn: () => T) =>
    withExecutionContext('discussion_request_store', fn, undefined, TENANT);
  const reservation = path.join(directory(), 'reservation.json');
  asFormerRole(() => {
    expect(guard.validateReadPermission(session()).allowed).toBe(false);
    expect(guard.validateWritePermission(reservation).allowed).toBe(false);
  });
  const { runInResourceAccessScope } = await import('../foundation/resource-access-scope.js');
  runInResourceAccessScope(
    {
      tenantSlug: TENANT,
      readExact: [path.relative(ROOT, session()), path.relative(ROOT, reservation)],
      writeExact: [path.relative(ROOT, session()), path.relative(ROOT, reservation)],
      mkdirExact: [],
    },
    () =>
      asFormerRole(() => {
        expect(guard.validateReadPermission(session()).allowed).toBe(false);
        expect(guard.validateWritePermission(session()).allowed).toBe(false);
        expect(guard.validateWritePermission(reservation).allowed).toBe(false);
      })
  );
  process.env.SYSTEM_ROLE = 'discussion_request_store';
  try {
    expect(guard.validateReadPermission(session()).allowed).toBe(false);
    expect(guard.validateWritePermission(session()).allowed).toBe(false);
  } finally {
    delete process.env.SYSTEM_ROLE;
  }
});
it('requires an exact selected tenant and rejects other surfaces', async () => {
  const { withDiscussionRequestReceiptAccess } =
    await import('../discussion/discussion-request-storage-scope.js');
  expect(() =>
    withDiscussionRequestReceiptAccess(
      { directory: directory(), scope: { tier: 'confidential' }, write: false },
      () => undefined
    )
  ).toThrow(/RESOURCE_SCOPE_INVALID/);
  expect(() =>
    withDiscussionRequestReceiptAccess(
      { directory: directory(), scope: { tier: 'confidential', tenant_slug: OTHER }, write: false },
      () => undefined
    )
  ).toThrow(/RESOURCE_SCOPE_INVALID/);
  // Only the surface that owns discussions (Concierge, /api/ops/discussions) holds the
  // issuance right (role-assumption-policy may_assume); the Chronos redirect app and every
  // other surface cannot issue the grant, and their callback never runs.
  for (const systemRole of ['slack_bridge', 'chronos_mirror_v2']) {
    process.env.SYSTEM_ROLE = systemRole;
    try {
      let ran = false;
      await expect(
        receiptAccess(false, () => {
          ran = true;
        }),
        systemRole
      ).rejects.toThrow(/ROLE_ASSUMPTION_DENIED/);
      expect(ran, systemRole).toBe(false);
    } finally {
      delete process.env.SYSTEM_ROLE;
    }
  }
  process.env.SYSTEM_ROLE = 'concierge';
  try {
    await receiptAccess(false, () =>
      expect(guard.validateReadPermission(path.join(directory(), 'reservation.json')).allowed).toBe(
        true
      )
    );
  } finally {
    delete process.env.SYSTEM_ROLE;
  }
});
it('binds the I/O to the grant tenant, keeps the caller role and refuses another tenant', async () => {
  const { currentExecutionScope } = await import('../foundation/execution-scope.js');
  const { resolvePolicyIdentityContext } = await import('../identity-context-bridge.js');
  await withExecutionContext(
    'chronos_tenant_runner',
    () =>
      receiptAccess(false, () => {
        const scope = currentExecutionScope();
        expect(scope?.assumedRole).toBe('chronos_tenant_runner');
        expect(scope?.tenantSlug).toBe(TENANT);
        expect(scope?.organizationId).toBeUndefined();
        expect(resolvePolicyIdentityContext().tenantSlug).toBe(TENANT);
      }),
    undefined,
    TENANT,
    'org-a'
  );
  let ran = false;
  await expect(
    withExecutionContext(
      'chronos_tenant_runner',
      () =>
        receiptAccess(false, () => {
          ran = true;
        }),
      undefined,
      OTHER
    )
  ).rejects.toThrow(/ROLE_TENANT_SCOPE_MISMATCH/);
  expect(ran).toBe(false);
});
it('cannot follow symlink or hard-link receipt aliases outside its exact capability', async () => {
  const reservation = path.join(directory(), 'reservation.json');
  privileged(() => safeSymlinkSync(session(OTHER), reservation));
  await receiptAccess(false, () =>
    expect(() => safeReadFile(reservation)).toThrow(/SECURITY|POLICY|RESOURCE/)
  );
  privileged(() => {
    safeRmSync(reservation);
    safeLinkExclusiveSync(session(OTHER), reservation);
  });
  await receiptAccess(false, () =>
    expect(() => safeReadFile(reservation)).toThrow(/SECURITY|POLICY|RESOURCE/)
  );
});

it('read-only recovery cannot create directories and missing/corrupt policy remains closed', async () => {
  const { safeMkdir } = await import('../secure-io.js');
  await receiptAccess(false, () =>
    expect(() => safeMkdir(directory(), { recursive: true })).toThrow(/RESOURCE_SCOPE_DENIED/)
  );
  for (const mode of ['missing', 'corrupt'] as const) {
    policyState[mode] = true;
    try {
      await receiptAccess(false, () =>
        expect(() => safeReadFile(path.join(directory(), 'reservation.json'))).toThrow(
          /SECURITY|POLICY|security-policy/
        )
      );
    } finally {
      policyState[mode] = false;
    }
  }
});

it('creates only its structural confidential container for a registered active selected tenant', async () => {
  privileged(() => {
    safeWriteFile(
      path.join(ROOT, 'knowledge/personal/tenants', TENANT + '.json'),
      JSON.stringify({ tenant_slug: TENANT, status: 'active' })
    );
    safeRmSync(path.join(ROOT, STORE), { recursive: true, force: true });
  });
  const record = path.join(directory(), 'reservation.json');
  await receiptAccess(true, () => {
    safeWriteFile(record, 'fixture');
    expect(safeReadFile(record)).toBe('fixture');
  });
});
it('does not bootstrap a protected container for an inactive tenant', async () => {
  privileged(() => {
    safeWriteFile(
      path.join(ROOT, 'knowledge/personal/tenants', TENANT + '.json'),
      JSON.stringify({ tenant_slug: TENANT, status: 'inactive' })
    );
    safeRmSync(path.join(ROOT, STORE), { recursive: true, force: true });
  });
  await receiptAccess(true, () =>
    expect(() => safeWriteFile(path.join(directory(), 'reservation.json'), 'fixture')).toThrow(
      /tenant.scope_invalid_prefix/
    )
  );
});

describe('the Discussion request grant is opaque and live-only', () => {
  const binding = (write = true) => ({
    directory: path.relative(ROOT, directory()).split(path.sep).join('/'),
    tenant: TENANT,
    write,
  });
  // G2: the live grant alone authorizes; every lookalike authorizes nothing.
  const reservation = () => path.join(directory(), 'reservation.json');
  const authorized = () =>
    guard.validateWritePermission(reservation()).allowed ||
    guard.validateReadPermission(reservation()).allowed;
  async function grantModules() {
    const capability = await import('../foundation/discussion-request-capability.js');
    const scope = await import('../foundation/resource-access-scope.js');
    return { ...capability, ...scope };
  }

  it('resolves only inside its issuer', async () => {
    const {
      withDiscussionRequestCapability,
      isDiscussionRequestCapability,
      currentResourceAccessScope,
    } = await grantModules();
    expect(isDiscussionRequestCapability(currentResourceAccessScope())).toBe(false);
    withDiscussionRequestCapability(binding(), () => {
      expect(isDiscussionRequestCapability(currentResourceAccessScope())).toBe(true);
      expect(authorized()).toBe(true);
    });
    expect(authorized()).toBe(false);
  });

  it('denies a forged scope with the exact ceiling and a fake token', async () => {
    const {
      withDiscussionRequestCapability,
      runInResourceAccessScope,
      currentResourceAccessScope,
    } = await grantModules();
    let ceiling!: import('../foundation/resource-access-scope.js').ResourceAccessScope;
    withDiscussionRequestCapability(binding(), () => {
      ceiling = { ...currentResourceAccessScope()! };
    });
    expect(Object.hasOwn(ceiling, 'opaqueStoreToken')).toBe(false);
    runInResourceAccessScope(ceiling, () => expect(authorized()).toBe(false));
    runInResourceAccessScope({ ...ceiling, opaqueStoreToken: {} } as never, () =>
      expect(authorized()).toBe(false)
    );
  });

  it('denies a copy of the live grant nested inside it', async () => {
    const {
      withDiscussionRequestCapability,
      runInResourceAccessScope,
      currentResourceAccessScope,
    } = await grantModules();
    withDiscussionRequestCapability(binding(), () => {
      const live = currentResourceAccessScope()!;
      runInResourceAccessScope({ ...live }, () => expect(authorized()).toBe(false));
    });
  });

  it('cannot return its grant, and an escaped or expired scope resolves nothing', async () => {
    const {
      withDiscussionRequestCapability,
      isDiscussionRequestCapability,
      runInResourceAccessScope,
      currentResourceAccessScope,
    } = await grantModules();
    expect(() =>
      withDiscussionRequestCapability(binding(), () => currentResourceAccessScope())
    ).toThrow(/DISCUSSION_REQUEST_CAPABILITY_ESCAPE/);
    let escaped: ReturnType<typeof currentResourceAccessScope>;
    withDiscussionRequestCapability(binding(), () => {
      escaped = currentResourceAccessScope();
    });
    expect(isDiscussionRequestCapability(escaped)).toBe(false);
    expect(runInResourceAccessScope(escaped!, authorized)).toBe(false);
  });

  it('is synchronous only: an async body loses the grant before it can run', async () => {
    const {
      withDiscussionRequestCapability,
      isDiscussionRequestCapability,
      currentResourceAccessScope,
    } = await grantModules();
    let later: boolean | undefined;
    expect(() =>
      withDiscussionRequestCapability(binding(), () =>
        Promise.resolve().then(() => {
          later = isDiscussionRequestCapability(currentResourceAccessScope());
        })
      )
    ).toThrow(/DISCUSSION_REQUEST_CAPABILITY_ASYNC/);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(later).toBe(false);
  });

  it('does not accept a counterfeit issuer with the same ceiling', async () => {
    const {
      withDiscussionRequestCapability,
      createSynchronousResourceGrantIssuer,
      currentResourceAccessScope,
    } = await grantModules();
    let ceiling!: import('../foundation/resource-access-scope.js').ResourceAccessScope;
    withDiscussionRequestCapability(binding(), () => {
      ceiling = { ...currentResourceAccessScope()! };
    });
    const counterfeit = createSynchronousResourceGrantIssuer('DISCUSSION_REQUEST_CAPABILITY');
    counterfeit.run(Object.freeze(binding()), ceiling, () => expect(authorized()).toBe(false));
  });

  it('rejects invalid bindings before issuing', async () => {
    const { withDiscussionRequestCapability } = await grantModules();
    for (const bad of [
      { ...binding(), tenant: OTHER },
      { ...binding(), directory: binding().directory + '/..' },
      { ...binding(), directory: binding().directory.replace('a'.repeat(64), 'x') },
      { ...binding(), write: 'yes' as never },
    ])
      expect(() => withDiscussionRequestCapability(bad, () => undefined)).toThrow(
        /RESOURCE_SCOPE_INVALID/
      );
  });

  it('a read-only grant never writes and a write grant covers only its two records', async () => {
    const { withDiscussionRequestCapability } = await grantModules();
    withDiscussionRequestCapability(binding(false), () => {
      expect(guard.validateReadPermission(reservation()).allowed).toBe(true);
      expect(guard.validateWritePermission(reservation()).allowed).toBe(false);
      expect(guard.validateWritePermission(directory(), 'mkdir').allowed).toBe(false);
    });
    withDiscussionRequestCapability(binding(true), () => {
      expect(guard.validateWritePermission(reservation()).allowed).toBe(true);
      expect(guard.validateWritePermission(path.join(directory(), 'receipt.json')).allowed).toBe(
        true
      );
      for (const file of [
        path.join(directory(), 'other.json'),
        session(),
        session(OTHER),
        path.join(ROOT, 'knowledge/confidential', TENANT, 'other.md'),
      ]) {
        expect(guard.validateWritePermission(file).allowed, file).toBe(false);
        expect(guard.validateReadPermission(file).allowed, file).toBe(false);
      }
    });
  });

  it('gives a caller bound to another tenant nothing from the grant', async () => {
    const { withDiscussionRequestCapability } = await grantModules();
    withExecutionContext(
      'chronos_tenant_runner',
      () => withDiscussionRequestCapability(binding(), () => expect(authorized()).toBe(false)),
      undefined,
      OTHER
    );
  });
});
