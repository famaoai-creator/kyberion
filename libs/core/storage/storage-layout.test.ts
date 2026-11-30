import * as path from 'node:path';
import { PARTITIONED_RUNTIME_STATE_ROOTS as FOUNDATION_STATE_ROOTS } from '../foundation/runtime-state-roots.js';
import { describe, expect, it, vi } from 'vitest';
import * as paths from '../path-resolver.js';
import { rootDir } from '../path-resolver.js';
import { currentResourceAccessScope } from '../foundation/resource-access-scope.js';
import { safeReadFile } from '../secure-io.js';
import {
  autonomyLearningCapability,
  isAutonomyLearningCapability,
  withAutonomyLearningCapability,
} from '../foundation/autonomy-learning-capability.js';
import {
  SYSTEM_PARTITION,
  PARTITIONED_RUNTIME_LEDGER_ROOTS,
  PARTITIONED_RUNTIME_STATE_ROOTS,
  partitionedRuntimeStateKnowledgePath,
  partitionedRuntimeStateTierInPath,
  protectedRuntimeStatePrefixes,
  classifyStorageFloorPath,
  protectedStorageFloorPrefixes,
  resolveStorageFloor,
  storageFloorRelativePath,
  storageFloorTier,
  storageFloorTierInPath,
  STORAGE_FLOORS,
  STORAGE_DATA_TIERS,
  TENANT_RUNTIME_PARTITION_ROOTS,
  TENANT_STORE_LEDGER_ROOTS,
  tenantRuntimePartitionOf,
  tenantRuntimePartitionPaths,
} from '../storage-layout.js';

describe('storage-layout floors', () => {
  it('classifies a nested checkout by the partition inside its own root', () => {
    const root = path.join(rootDir(), 'active/shared/tmp/public/shared/nested-repo');
    const locator = vi.spyOn(paths, 'rootDir').mockReturnValue(root);
    try {
      expect(
        storageFloorTierInPath(path.join(root, 'active/shared/tmp/system/log'))
      ).toBeUndefined();
      expect(
        storageFloorTierInPath(path.join(root, 'active/shared/cache/personal/shared/file'))
      ).toBe('personal');
      expect(
        partitionedRuntimeStateTierInPath(
          path.join(
            root,
            'active/shared/runtime/model-performance/confidential/acme/outcomes.jsonl'
          )
        )
      ).toBe('confidential');
    } finally {
      locator.mockRestore();
    }
  });
  it('round-trips every purpose and custody combination without aliasing distinct placements', () => {
    const floors = {
      scratch: 'active/shared/tmp',
      staging: 'active/shared/staging',
      cache: 'active/shared/cache',
      artifact: 'active/shared/artifacts',
    } as const;
    expect([...STORAGE_FLOORS].sort()).toEqual(Object.keys(floors).sort());
    const tiers = ['personal', 'confidential', 'public'] as const;
    expect([...STORAGE_DATA_TIERS].sort()).toEqual([...tiers].sort());
    const placements = [];
    for (const floor of Object.keys(floors) as (keyof typeof floors)[]) {
      const cases = [
        { segment: 'system', partition: SYSTEM_PARTITION },
        ...tiers.flatMap((tier) =>
          [undefined, 'tenant-a', 'tenant-b'].map((tenant) => ({
            segment: `${tier}/${tenant ?? 'shared'}`,
            partition: { kind: 'tier' as const, tier, tenant },
          }))
        ),
      ];
      for (const { segment, partition } of cases) {
        const relative = storageFloorRelativePath(floor, partition, 'model', 'sub', 'data.json');
        placements.push(relative);
        expect(relative).toBe(`${floors[floor]}/${segment}/model/sub/data.json`);
        const absolute = resolveStorageFloor(floor, partition, 'model', 'sub', 'data.json');
        expect(absolute).toBe(path.join(rootDir(), relative));
        for (const input of [relative, absolute]) {
          expect(classifyStorageFloorPath(input)).toEqual({ floor, partition });
          expect(storageFloorTier(input)).toBe(
            partition.kind === 'tier' ? partition.tier : undefined
          );
          expect(storageFloorTierInPath(input)).toBe(
            partition.kind === 'tier' ? partition.tier : undefined
          );
        }
      }
    }
    expect(new Set(placements).size).toBe(40);
  });

  it('re-exports the single foundation state-root registry used by secure I/O', () => {
    expect(PARTITIONED_RUNTIME_STATE_ROOTS).toBe(FOUNDATION_STATE_ROOTS);
  });

  it('places platform-wide data under the system partition', () => {
    expect(storageFloorRelativePath('cache', SYSTEM_PARTITION, 'voice', 'whisper.cpp')).toBe(
      'active/shared/cache/system/voice/whisper.cpp'
    );
    expect(resolveStorageFloor('scratch', SYSTEM_PARTITION, 'ocr', 'job-1')).toBe(
      path.join(rootDir(), 'active/shared/tmp/system/ocr/job-1')
    );
  });

  it('places data-bearing content under <tier>/<tenant|shared>', () => {
    expect(
      storageFloorRelativePath(
        'staging',
        { kind: 'tier', tier: 'confidential', tenant: 'acme' },
        'ingest',
        'job-7/contract.pdf'
      )
    ).toBe('active/shared/staging/confidential/acme/ingest/job-7/contract.pdf');
    expect(storageFloorRelativePath('artifact', { kind: 'tier', tier: 'public' }, 'reports')).toBe(
      'active/shared/artifacts/public/shared/reports'
    );
  });

  it('rejects reserved or malformed tenants and traversal segments', () => {
    const tier = (tenant: string) => ({
      kind: 'tier' as const,
      tier: 'confidential' as const,
      tenant,
    });
    expect(() => storageFloorRelativePath('cache', tier('shared'), 'x')).toThrow(/TENANT_INVALID/);
    expect(() => storageFloorRelativePath('cache', tier('public'), 'x')).toThrow(/TENANT_INVALID/);
    expect(() => storageFloorRelativePath('cache', tier('../acme'), 'x')).toThrow(/TENANT_INVALID/);
    expect(() => storageFloorRelativePath('cache', SYSTEM_PARTITION, '..')).toThrow(/SEGMENT/);
    expect(() => storageFloorRelativePath('cache', SYSTEM_PARTITION, 'd', 'a/../b')).toThrow(
      /SEGMENT/
    );
    expect(() =>
      storageFloorRelativePath(
        'cache',
        { kind: 'tier', tier: 'secret' as unknown as 'public' },
        'd'
      )
    ).toThrow(/TIER_INVALID/);
  });

  it('classifies floor paths, including legacy unpartitioned ones', () => {
    expect(classifyStorageFloorPath('active/shared/tmp/system/ocr/a.png')).toEqual({
      floor: 'scratch',
      partition: SYSTEM_PARTITION,
    });
    expect(
      classifyStorageFloorPath(path.join(rootDir(), 'active/shared/cache/personal/acme/x'))
    ).toEqual({
      floor: 'cache',
      partition: { kind: 'tier', tier: 'personal', tenant: 'acme' },
    });
    expect(classifyStorageFloorPath('active/shared/artifacts/public/shared/r.md')).toEqual({
      floor: 'artifact',
      partition: { kind: 'tier', tier: 'public', tenant: undefined },
    });
    expect(classifyStorageFloorPath('active/shared/tmp/voice-out/a.wav')).toEqual({
      floor: 'scratch',
      partition: { kind: 'legacy' },
    });
    expect(classifyStorageFloorPath('active/shared/runtime/x')).toBeNull();
    expect(classifyStorageFloorPath('active/shared/tmpfoo/x')).toBeNull();
  });

  it('finds a floor tier anywhere in a path, independent of the project root', () => {
    expect(storageFloorTierInPath('/elsewhere/checkout/active/shared/cache/confidential/a/x')).toBe(
      'confidential'
    );
    expect(storageFloorTierInPath('C:\\repo\\active\\shared\\tmp\\personal\\shared\\x')).toBe(
      'personal'
    );
    expect(storageFloorTierInPath('/repo/active/shared/tmp/system/x')).toBeUndefined();
    expect(storageFloorTierInPath('/repo/active/shared/tmp/confidential-notes/x')).toBeUndefined();
  });

  it('reports the tier of tier partitions only', () => {
    expect(storageFloorTier('active/shared/staging/confidential/acme/a')).toBe('confidential');
    expect(storageFloorTier('active/shared/staging/system/a')).toBeUndefined();
    expect(storageFloorTier('active/shared/tmp/foo')).toBeUndefined();
  });

  it('lists personal and confidential prefixes for every floor', () => {
    expect(protectedStorageFloorPrefixes()).toEqual([
      'active/shared/tmp/personal/',
      'active/shared/tmp/confidential/',
      'active/shared/staging/personal/',
      'active/shared/staging/confidential/',
      'active/shared/cache/personal/',
      'active/shared/cache/confidential/',
      'active/shared/artifacts/personal/',
      'active/shared/artifacts/confidential/',
    ]);
  });

  it('keeps security-policy tenant_scope.protected_prefixes in sync with the floors', () => {
    const policy = JSON.parse(
      safeReadFile(path.join(rootDir(), 'knowledge/product/governance/security-policy.json'), {
        encoding: 'utf8',
      }) as string
    ) as { default_allow: string[]; tenant_scope: { protected_prefixes: string[] } };
    for (const prefix of protectedStorageFloorPrefixes()) {
      expect(policy.tenant_scope.protected_prefixes).toContain(prefix);
    }
    for (const root of ['tmp', 'staging', 'cache', 'artifacts']) {
      expect(policy.default_allow).toContain(`active/shared/${root}/`);
    }
  });
});

describe('durable partitioned runtime state', () => {
  it('registers hearing independently of metrics-ledger lifecycle', () => {
    expect(PARTITIONED_RUNTIME_STATE_ROOTS.hearing).toBe('active/shared/runtime/hearing');
    expect(PARTITIONED_RUNTIME_STATE_ROOTS.grants).toBe('active/shared/runtime/grants');
    expect(
      partitionedRuntimeStateKnowledgePath(
        'active/shared/runtime/grants/confidential/acme/GRT-20261019-aaaaaaaaaaaa.json'
      )
    ).toBe('knowledge/confidential/acme/GRT-20261019-aaaaaaaaaaaa.json');
    expect(
      partitionedRuntimeStateKnowledgePath(
        'active/shared/runtime/hearing/personal/shared/all/a.json'
      )
    ).toBe('knowledge/personal/shared/all/a.json');
    expect(
      partitionedRuntimeStateKnowledgePath(
        'active/shared/runtime/hearing/confidential/acme/tenant/a.json'
      )
    ).toBe('knowledge/confidential/acme/tenant/a.json');
    expect(
      partitionedRuntimeStateKnowledgePath(
        'active/shared/runtime/hearing-else/personal/shared/a.json'
      )
    ).toBeUndefined();
    expect(
      partitionedRuntimeStateKnowledgePath(
        'active/shared/runtime/usage-ledger/personal/shared/a.json'
      )
    ).toBeUndefined();
  });

  it('recognizes state tiers across roots and separators without matching adjacent names', () => {
    expect(
      partitionedRuntimeStateTierInPath(
        '/other/root/active/shared/runtime/hearing/personal/shared/a'
      )
    ).toBe('personal');
    expect(
      partitionedRuntimeStateTierInPath(
        'C:\\repo\\active\\shared\\runtime\\hearing\\confidential\\acme\\a'
      )
    ).toBe('confidential');
    expect(partitionedRuntimeStateTierInPath('active/shared/runtime/hearing/personal')).toBe(
      'personal'
    );
    expect(
      partitionedRuntimeStateTierInPath('active/shared/runtime/hearing/personal-notes/a')
    ).toBeUndefined();
    expect(
      partitionedRuntimeStateTierInPath('active/shared/runtime/hearing-else/personal/a')
    ).toBeUndefined();
  });

  it('registers protected state partitions with no role grant on receipts and no shared exemptions', () => {
    const policy = JSON.parse(
      safeReadFile(path.join(rootDir(), 'knowledge/product/governance/security-policy.json'), {
        encoding: 'utf8',
      }) as string
    );
    expect(protectedRuntimeStatePrefixes()).toEqual([
      'active/shared/runtime/workspaces/personal/',
      'active/shared/runtime/workspaces/confidential/',
      'active/shared/runtime/dot/personal/',
      'active/shared/runtime/dot/confidential/',
      'active/shared/runtime/pipeline-library-runs/personal/',
      'active/shared/runtime/pipeline-library-runs/confidential/',
      'active/shared/runtime/autonomy-learning/personal/',
      'active/shared/runtime/autonomy-learning/confidential/',
      'active/shared/runtime/external-operations/personal/',
      'active/shared/runtime/external-operations/confidential/',
      'active/shared/runtime/hearing/personal/',
      'active/shared/runtime/hearing/confidential/',
      'active/shared/runtime/discussion-create-requests/personal/',
      'active/shared/runtime/discussion-create-requests/confidential/',
      'active/shared/runtime/grants/personal/',
      'active/shared/runtime/grants/confidential/',
      'active/shared/runtime/customer-decision-invites/personal/',
      'active/shared/runtime/customer-decision-invites/confidential/',
      'active/shared/runtime/browser-bridge-mailbox/personal/',
      'active/shared/runtime/browser-bridge-mailbox/confidential/',
      'active/shared/runtime/seam-selection-defaults/personal/',
      'active/shared/runtime/seam-selection-defaults/confidential/',
      'active/shared/runtime/delegation-idempotency/personal/',
      'active/shared/runtime/delegation-idempotency/confidential/',
      'active/shared/runtime/media-generation/cost-settlements/personal/',
      'active/shared/runtime/media-generation/cost-settlements/confidential/',
      'active/shared/runtime/health/api-verification/personal/',
      'active/shared/runtime/health/api-verification/confidential/',
      'active/shared/runtime/provider-attestations/personal/',
      'active/shared/runtime/provider-attestations/confidential/',
      'active/shared/runtime/hints/personal/',
      'active/shared/runtime/hints/confidential/',
      'active/shared/runtime/operator-notification-receipts/personal/',
      'active/shared/runtime/operator-notification-receipts/confidential/',
      'active/shared/runtime/model-performance/personal/',
      'active/shared/runtime/model-performance/confidential/',
      'active/shared/runtime/provider-installs/personal/',
      'active/shared/runtime/provider-installs/confidential/',
      'active/shared/runtime/model-performance/public/',
    ]);
    expect(
      partitionedRuntimeStateTierInPath(
        'active/shared/runtime/workspaces/personal/shared/development/code.ts'
      )
    ).toBe('personal');
    expect(
      partitionedRuntimeStateTierInPath(
        'active/shared/runtime/workspaces/confidential/acme/development/code.ts'
      )
    ).toBe('confidential');
    expect(
      partitionedRuntimeStateTierInPath('active/shared/runtime/workspaces/ws-legacy/code.ts')
    ).toBeUndefined();
    for (const prefix of protectedRuntimeStatePrefixes())
      expect(policy.tenant_scope.protected_prefixes).toContain(prefix);
    expect(
      policy.tenant_scope.shared_prefixes.some((prefix: string) =>
        prefix.includes('/discussion-create-requests/')
      )
    ).toBe(false);
    for (const field of ['default_allow', 'authority_permissions'])
      expect(JSON.stringify(policy[field])).not.toContain('runtime/discussion-create-requests');
    // Discussion request receipts (G2): no role grants them; only the opaque request grant does.
    expect(policy.authority_role_permissions.discussion_request_store).toBeUndefined();
    for (const grant of Object.values(policy.authority_role_permissions))
      expect(JSON.stringify(grant)).not.toContain('runtime/discussion-create-requests');
    // Invite records (G2): no role grants them; only the exact invite capability does.
    expect(policy.authority_role_permissions.customer_decision_invite_store).toBeUndefined();
    for (const grant of Object.values(policy.authority_role_permissions))
      expect(JSON.stringify(grant)).not.toContain('runtime/customer-decision-invites');
    for (const field of ['default_allow', 'authority_permissions'])
      expect(JSON.stringify(policy[field])).not.toContain('runtime/customer-decision-invites');
    // Credential allocation administration and dispatch metadata access reuse
    // the existing GrantStore. Both grants are confined to the selected tenant;
    // the dispatch reader cannot mutate approvals or allocation records.
    const allocationPartition = 'active/shared/runtime/grants/confidential/${KYBERION_TENANT}/';
    // S4: the allocation store is a declared store grant, not an Authority Role.
    expect(policy.authority_role_permissions.credential_allocation_manager).toBeUndefined();
    expect(policy.store_grants.credential_allocation_store).toMatchObject({
      allow_read: expect.arrayContaining([allocationPartition]),
      allow_write: expect.arrayContaining([allocationPartition]),
    });
    // S4: the dispatch reader is a declared store grant, not an Authority Role.
    // The state partition evaluates through its knowledge mirror, so the
    // knowledge/confidential/<tenant>/ projection stands in allow_read.
    expect(policy.authority_role_permissions.credential_allocation_reader).toBeUndefined();
    expect(policy.store_grants.credential_allocation_reader).toMatchObject({
      allow_read: [allocationPartition, 'knowledge/confidential/${KYBERION_TENANT}/'],
    });
    expect(policy.store_grants.credential_allocation_reader.allow_write).toBeUndefined();
    for (const store of ['hearing', 'grants', 'autonomy-learning']) {
      expect(
        policy.tenant_scope.shared_prefixes.some((prefix: string) => prefix.includes(`/${store}/`))
      ).toBe(false);
      for (const field of ['default_allow', 'authority_permissions']) {
        expect(JSON.stringify(policy[field])).not.toContain(`runtime/${store}`);
      }
      for (const grant of Object.values(policy.authority_role_permissions)) {
        expect(JSON.stringify(grant)).not.toContain(`runtime/${store}`);
      }
    }
    // G2: no role holds a learning grant; the private issuer's exact ceiling is the authority.
    const runtime = 'active/shared/runtime/autonomy-learning';
    expect(policy.authority_role_permissions.autonomy_learning_store).toBeUndefined();
    const capability = autonomyLearningCapability('tenant-a');
    const tenantRoot = runtime + '/confidential/tenant-a';
    expect(capability).toEqual({
      tenantSlug: 'tenant-a',
      readExact: [
        tenantRoot + '/autonomy-outcomes.jsonl',
        tenantRoot + '/autonomy-action-overrides.json',
      ],
      writeExact: [
        tenantRoot + '/autonomy-outcomes.jsonl',
        tenantRoot + '/autonomy-action-overrides.json',
      ],
      mkdirExact: [
        runtime,
        runtime + '/confidential',
        tenantRoot,
        tenantRoot + '/compaction-archive',
      ],
      // Write-time window retention: only the outcomes ledger's own rewrite
      // siblings and its sibling archive (one path component each).
      namePrefixExact: [
        tenantRoot + '/autonomy-outcomes.jsonl.compacting-',
        tenantRoot + '/autonomy-outcomes.jsonl.compact-out-',
        tenantRoot + '/autonomy-outcomes.jsonl.compact-restore-',
        tenantRoot + '/compaction-archive/',
      ],
    });
    // G2: the ceiling is data; only the private issuer's live grant is the capability.
    expect(isAutonomyLearningCapability(capability)).toBe(false);
    expect(
      withAutonomyLearningCapability('tenant-a', tenantRoot, () =>
        isAutonomyLearningCapability(currentResourceAccessScope())
      )
    ).toBe(true);
  });
});

describe('tenant approval partitions', () => {
  it('registers the ledger root for tenant stores and the exact personal owner store', () => {
    expect(PARTITIONED_RUNTIME_LEDGER_ROOTS.tenant_approvals).toBe(
      'active/shared/runtime/tenant-approvals'
    );
    expect(Object.values(PARTITIONED_RUNTIME_STATE_ROOTS)).not.toContain(
      'active/shared/runtime/tenant-approvals'
    );
    const policy = JSON.parse(
      safeReadFile(path.join(rootDir(), 'knowledge/product/governance/security-policy.json'), {
        encoding: 'utf8',
      }) as string
    );
    for (const tier of ['personal', 'confidential'])
      expect(policy.tenant_scope.protected_prefixes).toContain(
        `active/shared/runtime/tenant-approvals/${tier}/`
      );
    expect(
      policy.tenant_scope.shared_prefixes.some((prefix: string) =>
        prefix.includes('/tenant-approvals/')
      )
    ).toBe(false);
    for (const field of ['default_allow', 'authority_permissions'])
      expect(JSON.stringify(policy[field])).not.toContain('runtime/tenant-approvals');
    const own = [
      'active/shared/runtime/tenant-approvals/personal/${KYBERION_TENANT}/',
      'active/shared/runtime/tenant-approvals/confidential/${KYBERION_TENANT}/',
    ];
    // S4: both are declared store grants (store_grants), not Authority Roles.
    const withoutDescription = ({ description: _d, ...rules }: Record<string, unknown>) => rules;
    expect(policy.authority_role_permissions.tenant_approval_store).toBeUndefined();
    expect(withoutDescription(policy.store_grants.tenant_approval_store)).toEqual({
      allow_read: own,
      allow_write: own,
    });
    const tiers = [
      'active/shared/runtime/tenant-approvals/personal/',
      'active/shared/runtime/tenant-approvals/confidential/',
    ];
    expect(
      policy.authority_role_permissions.tenant_approval_partition_index_reader
    ).toBeUndefined();
    expect(withoutDescription(policy.store_grants.tenant_approval_partition_index_reader)).toEqual({
      allow_read: tiers,
      deny_read_descendants: tiers,
      allow_write: [],
    });
    for (const grant of Object.values(policy.authority_role_permissions))
      expect(JSON.stringify(grant)).not.toContain('runtime/tenant-approvals');
    for (const [name, grant] of Object.entries(policy.store_grants))
      if (name !== 'tenant_approval_store' && name !== 'tenant_approval_partition_index_reader')
        expect(JSON.stringify(grant)).not.toContain('runtime/tenant-approvals');
    // G2: the personal owner partitions are reached through the owner window, not a role.
    expect(policy.authority_role_permissions.personal_approval_store).toBeUndefined();
  });
});

describe('tenant runtime partitions', () => {
  it('enumerates every key of both partition registries exactly once', () => {
    const keys = TENANT_RUNTIME_PARTITION_ROOTS.map((entry) => entry.key).sort();
    expect(keys).toEqual(
      [
        ...Object.keys(PARTITIONED_RUNTIME_LEDGER_ROOTS),
        ...Object.keys(PARTITIONED_RUNTIME_STATE_ROOTS),
      ].sort()
    );
    for (const entry of TENANT_RUNTIME_PARTITION_ROOTS) {
      const ledger = Object.hasOwn(PARTITIONED_RUNTIME_LEDGER_ROOTS, entry.key);
      expect(entry.family).toBe(ledger ? 'ledger' : 'state');
      expect(entry.appendOnly).toBe(ledger);
      expect(entry.hashChained).toBe(entry.key === 'tenant_ledger');
      const store = Object.values(TENANT_STORE_LEDGER_ROOTS).find((s) => s.root === entry.root);
      expect(entry.storeRole).toBe(store?.storeRole);
    }
  });

  it('lists one partition per tier and root, filtered by the exists probe', () => {
    const all = tenantRuntimePartitionPaths('acme');
    const expected = TENANT_RUNTIME_PARTITION_ROOTS.reduce(
      (count, entry) => count + (entry.tenantTiers ?? STORAGE_DATA_TIERS).length,
      0
    );
    expect(all).toHaveLength(expected);
    expect(all.map((p) => p.path)).toContain(
      'active/shared/runtime/tenant-ledger/confidential/acme'
    );
    // The derivation ledger's `personal/` partitions are member-keyed — a
    // tenant never sweeps them (and `public/` is not a tenant tier there).
    const derivations = all.filter((p) => p.key === 'asset_derivations');
    expect(derivations.map((p) => p.tier)).toEqual(['confidential']);
    const present = new Set(['active/shared/runtime/grants/personal/acme']);
    expect(tenantRuntimePartitionPaths('acme', (p) => present.has(p))).toEqual([
      expect.objectContaining({ key: 'grants', tier: 'personal', tenant: 'acme' }),
    ]);
  });

  it('rejects invalid and reserved tenant slugs', () => {
    for (const bad of ['shared', 'system', 'public', 'confidential', 'Acme', '../x', 'a', ''])
      expect(() => tenantRuntimePartitionPaths(bad)).toThrow(/STORAGE_LAYOUT_TENANT_INVALID/);
  });

  it('never reports system/ or <tier>/shared as a tenant and round-trips real partitions', () => {
    for (const entry of TENANT_RUNTIME_PARTITION_ROOTS) {
      expect(tenantRuntimePartitionOf(`${entry.root}/system/x.jsonl`)).toBeUndefined();
      expect(tenantRuntimePartitionOf(`${entry.root}/confidential/shared/x`)).toBeUndefined();
      expect(tenantRuntimePartitionOf(`${entry.root}/confidential/system/x`)).toBeUndefined();
      expect(tenantRuntimePartitionOf(`${entry.root}/confidential`)).toBeUndefined();
    }
    for (const partition of tenantRuntimePartitionPaths('acme')) {
      const expected = {
        key: partition.key,
        root: partition.root,
        tier: partition.tier,
        tenant: 'acme',
      };
      expect(tenantRuntimePartitionOf(partition.path)).toEqual(expected);
      expect(tenantRuntimePartitionOf(path.join(rootDir(), partition.path, 'f.jsonl'))).toEqual(
        expected
      );
    }
    expect(tenantRuntimePartitionOf('active/shared/runtime/unregistered/confidential/acme')).toBe(
      undefined
    );
  });
});
