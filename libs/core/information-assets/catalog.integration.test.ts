import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withExecutionContext as initialContext } from '../authority.js';
import { rootDir } from '../path-resolver.js';
import * as initialIO from '../secure-io.js';
import type { InformationAssetLocation } from './types.js';
import { sha256Hex } from '../foundation/hash.js';

const SOURCE = rootDir();
const ROOT = path.join(SOURCE, 'active/shared/tmp/information-catalog-integration-' + process.pid);
const keys = [
  'KYBERION_ROOT',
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
let io = initialIO;
let context = initialContext;
let catalog: typeof import('./catalog.js');
let resolver: typeof import('../path-resolver.js');
const privileged = <T>(fn: () => T) => context('sovereign_concierge', fn);
const scope = { tenant_slug: 'assets-acme', organization_id: 'assets-org' };
const auth = {
  actorId: 'user:assets-owner',
  memberId: 'assets-owner',
  tenantSlug: scope.tenant_slug,
  allowedOrganizationIds: 'all' as const,
  allowedProjectIds: 'all' as const,
};
const now = '2026-11-02T00:00:00Z';
const location: InformationAssetLocation = {
  location_id: 'requests',
  asset_type: 'customer.request',
  scope,
  binding_id: 'assets-mail',
  service_id: 'gmail',
  collector_id: 'gmail',
  selectors: { query: 'is:unread' },
  tier: 'confidential',
  authoritative: true,
  freshness_seconds: 3600,
  enabled: true,
  version: 1,
  updated_at: now,
};
function provision() {
  initialContext('ecosystem_architect', () => {
    initialIO.safeRmSync(ROOT, { recursive: true, force: true });
    initialIO.safeWriteFile(path.join(ROOT, 'package.json'), '{"name":"information-assets-test"}');
    const copy = (relative: string) => {
      initialIO.safeMkdir(path.join(ROOT, relative), { recursive: true });
      for (const name of initialIO.safeReaddir(path.join(SOURCE, relative))) {
        const file = path.join(relative, name);
        const stat = initialIO.safeLstat(path.join(SOURCE, file));
        if (stat.isSymbolicLink()) throw Error('Linked governance fixture');
        if (stat.isDirectory()) copy(file);
        else if (/\.(json|yaml)$/.test(name))
          initialIO.safeCopyFileSync(path.join(SOURCE, file), path.join(ROOT, file));
      }
    };
    copy('knowledge/product/governance');
    copy('knowledge/product/schemas');
    for (const file of [
      'knowledge/product/orchestration/information-asset-types.json',
      'knowledge/product/orchestration/information-classes.json',
    ]) {
      initialIO.safeMkdir(path.join(ROOT, path.dirname(file)), { recursive: true });
      initialIO.safeCopyFileSync(path.join(SOURCE, file), path.join(ROOT, file));
    }
  });
}
beforeAll(async () => {
  provision();
  process.env.KYBERION_ROOT = ROOT;
  vi.resetModules();
  io = await import('../secure-io.js');
  ({ withExecutionContext: context } = await import('../authority.js'));
  resolver = await import('../path-resolver.js');
  catalog = await import('./catalog.js');
}, 30000);
beforeEach(() => {
  for (const key of keys) if (key !== 'KYBERION_ROOT') delete process.env[key];
  // Resetting an entire runtime ancestor also covers protected producer receipts.
  context(
    'mission_controller',
    () => io.safeRmSync(path.join(ROOT, 'active'), { recursive: true, force: true }),
    'sovereign'
  );
  privileged(() => {
    const write = (file: string, value: unknown) =>
      io.safeWriteFile(path.join(ROOT, file), JSON.stringify(value));
    write('knowledge/personal/members/assets-owner.json', {
      member_id: 'assets-owner',
      display_name: 'Owner',
      status: 'active',
      memberships: [{ tenant_slug: scope.tenant_slug, role: 'owner' }],
      access_registrations: [],
      created_at: now,
      updated_at: now,
    });
    write('knowledge/personal/tenants/assets-acme.json', {
      tenant_slug: scope.tenant_slug,
      display_name: 'Acme',
      status: 'active',
      assigned_role: 'owner',
    });
    write(
      'active/organizations/confidential/assets-acme/assets-org/state/organization-state.json',
      {
        organization_id: scope.organization_id,
        name: 'Assets',
        tier: 'confidential',
        tenant_slug: scope.tenant_slug,
        status: 'active',
        updated_at: now,
      }
    );
    write('active/shared/runtime/projects/assets-project.json', {
      project_id: 'assets-project',
      name: 'Project',
      summary: 'Fixture',
      status: 'active',
      tier: 'confidential',
      tenant_slug: scope.tenant_slug,
      organization_id: scope.organization_id,
    });
    write('active/shared/runtime/service-bindings/assets-mail.json', {
      binding_id: 'assets-mail',
      service_type: 'gmail',
      scope: 'tenant',
      target: 'mailbox',
      allowed_actions: ['gmail_messages_list'],
      secret_refs: ['secret:test-mail'],
      approval_policy: { gmail_messages_list: 'allowed' },
      tenant_slug: scope.tenant_slug,
      owner_kind: 'organization',
      owner_ref: scope.tenant_slug,
      service_id: 'gmail',
    });
  });
});
afterAll(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  initialContext('ecosystem_architect', () =>
    initialIO.safeRmSync(ROOT, { recursive: true, force: true })
  );
});
describe('catalog real governed IO', () => {
  it('registers tenant classes and inventoried places with CAS and reports them per class', async () => {
    const vendorInvoice = {
      class_id: 'acme.vendor-invoice',
      title: 'Vendor invoice',
      aliases: ['vendor invoice'],
      broader: 'finance.invoice',
    };
    const entry = {
      inventory_id: 'invoice-archive',
      scope,
      title: 'Invoice archive folder',
      information_classes: ['acme.vendor-invoice'],
      container: { kind: 'storage_folder' as const, provider: 'box', ref: '123456' },
      tier: 'confidential' as const,
      authoritative: true,
      location_id: 'requests',
      reviewed_at: '2026-11-01T00:00:00Z',
      review_interval_seconds: 90 * 86400,
      enabled: true,
    };
    // Unknown tenant class is rejected before anything is written.
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, { scope, entry, expectedVersion: 0 })
    ).rejects.toThrow(/unknown information class/);
    const preview = await catalog.saveManagedInformationClass(auth, {
      scope,
      information_class: vendorInvoice,
      expectedVersion: 0,
      dryRun: true,
    });
    expect(preview.version).toBe(1);
    expect((await catalog.listManagedInformationAssetLocations(auth, scope)).version).toBe(0);
    await catalog.saveManagedInformationClass(auth, {
      scope,
      information_class: vendorInvoice,
      expectedVersion: 0,
    });
    // Inventory may link only an existing connected location.
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, { scope, entry, expectedVersion: 1 })
    ).rejects.toThrow(/missing location/);
    await catalog.saveManagedInformationAssetLocation(auth, {
      scope,
      location: { ...location, information_classes: ['finance.invoice'] },
      expectedVersion: 1,
    });
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, {
        scope,
        entry: {
          ...entry,
          container: { kind: 'storage_folder', ref: 'https://x.example/?token=abc' },
        },
        expectedVersion: 2,
      })
    ).rejects.toThrow(/credential/);
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, { scope, entry, expectedVersion: 1 })
    ).rejects.toThrow(/changed/);
    const saved = await catalog.saveManagedInformationAssetInventory(auth, {
      scope,
      entry,
      expectedVersion: 2,
    });
    expect(saved.inventory).toEqual([
      expect.objectContaining({ inventory_id: 'invoice-archive', version: 1 }),
    ]);
    await expect(
      catalog.removeManagedInformationClass(auth, {
        scope,
        class_id: 'acme.vendor-invoice',
        expectedVersion: 3,
      })
    ).rejects.toThrow(/unknown information class/);
    await expect(
      catalog.removeManagedInformationAssetLocation(auth, {
        scope,
        location_id: 'requests',
        expectedVersion: 3,
      })
    ).rejects.toThrow(/unlink them first/);
    const classes = await catalog.listManagedInformationClasses(auth, scope);
    expect(classes.classes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ class_id: 'acme.vendor-invoice', origin: 'tenant' }),
      ])
    );
    const report = await catalog.reportManagedInformationClasses(auth, scope, {
      now: '2026-12-03T00:00:00Z',
      classTerm: 'finance.invoice',
    });
    expect(report.rows.map((row) => [row.class_id, row.connected, row.inventoried])).toEqual([
      ['acme.vendor-invoice', 0, 1],
      ['finance.invoice', 1, 0],
    ]);
    const removed = await catalog.removeManagedInformationAssetInventory(auth, {
      scope,
      inventory_id: 'invoice-archive',
      expectedVersion: 3,
    });
    expect(removed.inventory).toBeUndefined();
    await catalog.removeManagedInformationClass(auth, {
      scope,
      class_id: 'acme.vendor-invoice',
      expectedVersion: 4,
    });
    // A batch saves every entry in one catalog version, or none of them.
    const second = {
      ...entry,
      inventory_id: 'design-root',
      information_classes: ['design.spec'],
      container: { kind: 'wiki_space' as const, provider: 'confluence', ref: 'DESIGN' },
    };
    const invoiceEntry = { ...entry, information_classes: ['finance.invoice'] };
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, {
        scope,
        entries: [invoiceEntry, invoiceEntry],
        expectedVersion: 5,
      })
    ).rejects.toThrow(/Duplicate inventory_id/);
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, {
        scope,
        entries: [invoiceEntry, { ...second, information_classes: ['nope'] }],
        expectedVersion: 5,
      })
    ).rejects.toThrow(/unknown information class/);
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, {
        scope,
        entries: [
          invoiceEntry,
          { ...second, container: { kind: 'other', ref: 'https://x.example/?token=abc' } },
        ],
        expectedVersion: 5,
      })
    ).rejects.toThrow(/credential/);
    await expect(
      catalog.saveManagedInformationAssetInventory(auth, {
        scope,
        entries: [invoiceEntry, null as never],
        expectedVersion: 5,
      })
    ).rejects.toThrow(/must be an object/);
    const batch = await catalog.saveManagedInformationAssetInventory(auth, {
      scope,
      entries: [invoiceEntry, second],
      expectedVersion: 5,
    });
    expect(batch.version).toBe(6);
    expect(batch.inventory?.map((item) => item.inventory_id).sort()).toEqual([
      'design-root',
      'invoice-archive',
    ]);
    const holdings = await catalog.reportManagedInformationAssetHoldings(auth, scope, {
      now: '2026-12-03T00:00:00Z',
    });
    expect(holdings.rows.find((row) => row.key === 'unowned')).toMatchObject({ inventoried: 2 });
  });

  it('migrates Project resource references into durable Assets and replays without changing the version', async () => {
    const projectId = 'assets-project';
    const file = path.join(ROOT, 'active/shared/runtime/projects/assets-project.json');
    privileged(() => {
      const project = JSON.parse(String(io.safeReadFile(file, { encoding: 'utf8' })));
      io.safeWriteFile(
        file,
        JSON.stringify({
          ...project,
          repositories: [
            {
              repo_id: 'REPO-SEARCH',
              kind: 'project-root',
              root_path: 'src/search',
              default_branch: 'main',
            },
          ],
          service_bindings: ['assets-mail'],
          vault_refs: ['vault:search'],
        })
      );
    });
    const request = { scope, projectId, expectedVersion: 0 };
    await expect(
      catalog.migrateManagedProjectAssetReferences(auth, {
        ...request,
        cutover: true,
      })
    ).rejects.toThrow(/requires matching catalog entries/);
    const preview = await catalog.migrateManagedProjectAssetReferences(auth, {
      ...request,
      dryRun: true,
    });
    expect(preview.asset_ids).toHaveLength(3);
    expect((await catalog.listManagedInformationAssetLocations(auth, scope)).version).toBe(0);
    const applied = await catalog.migrateManagedProjectAssetReferences(auth, request);
    expect(applied).toEqual(preview);
    const assets = (await catalog.listManagedInformationAssetLocations(auth, scope)).assets;
    expect(assets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resource_refs: [
            {
              kind: 'repository',
              ref: 'REPO-SEARCH',
              repository: { kind: 'project-root', root_path: 'src/search', default_branch: 'main' },
            },
          ],
        }),
      ])
    );
    expect(
      await catalog.migrateManagedProjectAssetReferences(auth, {
        ...request,
        expectedVersion: applied.version,
      })
    ).toEqual(applied);
    const saved = privileged(() => String(io.safeReadFile(file, { encoding: 'utf8' })));
    expect(JSON.parse(saved)).toMatchObject({
      service_bindings: ['assets-mail'],
      vault_refs: ['vault:search'],
    });
    const cutover = { ...request, expectedVersion: applied.version, cutover: true };
    expect(await catalog.migrateManagedProjectAssetReferences(auth, cutover)).toEqual(applied);
    const switched = privileged(() =>
      JSON.parse(String(io.safeReadFile(file, { encoding: 'utf8' })))
    );
    expect(switched.asset_ids).toEqual(applied.asset_ids);
    for (const key of ['repositories', 'service_bindings', 'vault_refs'])
      expect(switched).not.toHaveProperty(key);
    expect(await catalog.migrateManagedProjectAssetReferences(auth, cutover)).toEqual(applied);
    expect(
      await catalog.listManagedProjectAssetReferences(auth, { ...scope, project_id: projectId })
    ).toEqual({
      repositories: [
        {
          repo_id: 'REPO-SEARCH',
          kind: 'project-root',
          root_path: 'src/search',
          default_branch: 'main',
        },
      ],
      service_bindings: ['assets-mail'],
      vault_refs: ['vault:search'],
    });
    const { loadProjectRecord } = await import('../project/project-registry.js');
    const { resolveLinkedProjectRoot } = await import('../project/project-linked-repository.js');
    const linked = privileged(() => loadProjectRecord(projectId))!;
    const projectScope = { ...scope, project_id: projectId };
    const readReferences = () => catalog.readScopedProjectAssetReferences(projectScope);
    expect(
      context(
        'sovereign_concierge',
        readReferences,
        undefined,
        scope.tenant_slug,
        scope.organization_id,
        { projectId }
      )
    ).toMatchObject({ service_bindings: ['assets-mail'] });
    expect(() =>
      context(
        'sovereign_concierge',
        readReferences,
        undefined,
        scope.tenant_slug,
        scope.organization_id,
        { projectId: 'another-project' }
      )
    ).toThrow(/current execution scope/);
    await expect(
      context(
        'sovereign_concierge',
        () => resolveLinkedProjectRoot(linked),
        undefined,
        scope.tenant_slug,
        scope.organization_id,
        { projectId }
      )
    ).resolves.toBe('src/search');
    await expect(
      context(
        'sovereign_concierge',
        () => resolveLinkedProjectRoot(linked),
        undefined,
        scope.tenant_slug,
        'foreign-org',
        { projectId }
      )
    ).rejects.toThrow(/current execution scope/);
  });

  it.each(['existing', 'new'] as const)(
    'runs the organization-to-Asset delivery flow for a %s Project',
    async (origin) => {
      const { digestDeliverable, scopedDeliveryReceiptPath, verifyProjectDependencyAcceptance } =
        await import('../task/deliverable-dependency-receipt.js');
      const projectId = 'PRJ-ASSET-DELIVERY';
      const assetId = 'ASSET-DELIVERY';
      const receiptScope = { ...scope, tier: 'confidential' as const, project_id: projectId };
      const datasetBytes = Buffer.from('id,result\n1,verified\n');
      const artifactRef = 'artifact:ART-RELEASE';
      const secondRef = 'artifact:ART-INDEX';
      const secondBytes = Buffer.from('row_offset=0');
      const deliverables = [
        {
          deliverable_id: 'DEL-RELEASE',
          accepting_actor_id: auth.actorId,
          outcome: {
            outcome_id: 'OUT-DELIVERY',
            requested_result: 'Release',
            deliverable_kind: 'report' as const,
            success_criteria: ['Verified'],
            evidence_required: true,
            expected_artifacts: [],
            verification_method: 'human_acceptance' as const,
          },
        },
      ];
      if (origin === 'existing')
        privileged(() => {
          const file = path.join(ROOT, 'active/shared/runtime/projects/assets-project.json');
          const existing = JSON.parse(String(io.safeReadFile(file, { encoding: 'utf8' })));
          io.safeWriteFile(
            path.join(ROOT, `active/shared/runtime/projects/${projectId}.json`),
            JSON.stringify({
              ...existing,
              project_id: projectId,
              asset_ids: [assetId],
              deliverables,
            })
          );
        });
      privileged(() => {
        for (const [id, bytes] of [
          ['ART-RELEASE', datasetBytes],
          ['ART-INDEX', secondBytes],
        ] as const) {
          const artifactPath = `active/shared/tmp/assets-test/${id}.csv`;
          io.safeWriteFile(path.join(ROOT, artifactPath), bytes);
          io.safeWriteFile(
            path.join(ROOT, `active/shared/runtime/artifacts/${id}.json`),
            JSON.stringify({
              ...scope,
              project_id: projectId,
              artifact_id: id,
              kind: 'report',
              path: artifactPath,
              storage_class: 'repo',
              metadata: { tier: receiptScope.tier },
            })
          );
        }
      });
      const { buildOrganizationObjectiveAddition, saveOrganizationPurpose } =
        await import('../organization/organization-operating-model.js');
      const { archiveManagedProject, createManagedProject, updateManagedProject } =
        await import('../project/project-management.js');
      const assetScope = { tenantSlug: scope.tenant_slug, organizationId: scope.organization_id };
      const objectiveId = 'OBJ-VERIFIED-RELEASE';
      privileged(() => {
        saveOrganizationPurpose({
          version: '1.0.0',
          ...scope,
          name: 'Assets',
          purpose: 'Keep verified releases available to operations.',
          tier: 'confidential',
          owner_role: 'operator',
          approval_state: 'draft',
          updated_at: now,
        });
        saveOrganizationPurpose(
          buildOrganizationObjectiveAddition(
            {
              organizationId: scope.organization_id,
              tenantSlug: scope.tenant_slug,
              tier: 'confidential',
              objective: {
                objective_id: objectiveId,
                title: 'Deliver verified release data',
                status: 'active',
              },
            },
            now
          )
        );
        const linkObjective = (id: string) =>
          origin === 'existing'
            ? updateManagedProject(projectId, { objective_ids: [id] })
            : createManagedProject({
                ...receiptScope,
                name: 'Release Project',
                summary: 'Deliver the verified dataset and index',
                status: 'active',
                objective_ids: [id],
              });
        expect(() => linkObjective('OBJ-UNKNOWN')).toThrow(/Unknown objective/);
        expect(linkObjective(objectiveId).objective_ids).toEqual([objectiveId]);
        if (origin === 'new') updateManagedProject(projectId, { deliverables });
      });
      const { submitProjectDeliverable } =
        await import('../project/project-deliverable-submission.js');
      const { acceptInboxEntryWithHumanReceipt, finalizeAcceptedDeliverable } =
        await import('../task/deliverable-inbox.js');
      const { claimWorkItem, createWorkItem, releaseWorkItem } =
        await import('../workforce/work-coordination.js');
      const { readCanonicalWorkGraph } = await import('../workforce/work-graph-projection.js');
      const workContext = {
        ...scope,
        project_id: projectId,
        work_shape: 'routine_operation' as const,
      };
      const successor = privileged(() => {
        const predecessor = createWorkItem({
          title: 'Prepare the release',
          description: 'Produce the verified dataset and index',
          status: 'done',
          context: workContext,
        });
        return createWorkItem({
          title: 'Use the release',
          description: 'Start after the release has been accepted',
          status: 'ready',
          context: workContext,
          dependsOn: [
            {
              predecessor_item_id: predecessor.item_id,
              condition: 'accepted',
              deliverable_id: 'DEL-RELEASE',
            },
          ],
        });
      });
      const graph = () =>
        privileged(
          () =>
            readCanonicalWorkGraph(projectId, {
              tenantSlug: scope.tenant_slug,
            }).graph
        );
      expect(graph().blocked_item_ids).toContain(successor.item_id);
      const claim = (actorPeerId = 'assets-worker') =>
        privileged(() =>
          claimWorkItem({
            itemId: successor.item_id,
            actorPeerId,
            purpose: 'Use the verified release',
            requireNewLease: true,
          })
        );
      expect(claim).toThrow(/dependenc/i);
      const { entry, proof, receiptId } = privileged(() => {
        const submission = submitProjectDeliverable({
          projectId,
          deliverableId: 'DEL-RELEASE',
          artifactIds: ['ART-RELEASE', 'ART-INDEX'],
          evidence: { Verified: ['ART-RELEASE'] },
        });
        expect(graph().blocked_item_ids).toContain(successor.item_id);
        const approval = {
          scope: receiptScope,
          entryId: submission.entry_id,
          actorId: auth.actorId,
          authenticated: true,
          authMethod: 'passkey' as const,
        };
        const entry = acceptInboxEntryWithHumanReceipt({
          ...approval,
          responsibilityStatement: 'Accepted',
        })!;
        const delivered = finalizeAcceptedDeliverable({
          ...approval,
          destination: `asset:${assetId}`,
        })!;
        return {
          entry,
          receiptId: delivered.delivery_receipt!.receipt_id,
          proof: {
            actor_id: auth.actorId,
            actor_type: 'human',
            authenticated: true,
            auth_method: 'passkey',
            artifact_digest: digestDeliverable(entry),
          },
        };
      });
      expect(graph().ready_item_ids).toContain(successor.item_id);
      privileged(() => {
        const verification = {
          scope: receiptScope,
          acceptanceRef: `receipt:${entry.acceptance_receipt!.receipt_id}`,
          deliverableId: 'DEL-RELEASE',
          artifactRefs: [artifactRef, secondRef],
          evidenceRefs: [artifactRef],
        };
        expect(verifyProjectDependencyAcceptance(verification)).toBe(true);
        expect(
          verifyProjectDependencyAcceptance({ ...verification, deliverableId: 'DEL-OTHER' })
        ).toBe(false);
        expect(
          verifyProjectDependencyAcceptance({ ...verification, deliverableId: undefined })
        ).toBe(false);
        for (const otherScope of [{ mission_id: 'MSN-OTHER' }, { tenant_slug: 'assets-other' }]) {
          expect(
            verifyProjectDependencyAcceptance({
              ...verification,
              scope: { ...receiptScope, ...otherScope },
            })
          ).toBe(false);
        }
      });
      const firstClaim = claim();
      const recoveryWorker = 'assets-recovery-worker';
      expect(() => claim(recoveryWorker)).toThrow(/lease|claim/i);
      const release = (leaseId: string, actorPeerId: string, nextStatus: 'ready' | 'done') =>
        privileged(() =>
          releaseWorkItem({ itemId: successor.item_id, leaseId, actorPeerId, nextStatus })
        );
      expect(() => release(firstClaim.lease.lease_id, recoveryWorker, 'done')).toThrow(
        /owner mismatch/
      );
      expect(release(firstClaim.lease.lease_id, 'assets-worker', 'ready').item.status).toBe(
        'ready'
      );
      const recoveryClaim = claim(recoveryWorker);
      expect(recoveryClaim.lease.lease_id).not.toBe(firstClaim.lease.lease_id);
      expect(() => release(firstClaim.lease.lease_id, 'assets-worker', 'done')).toThrow(
        /lease mismatch/
      );
      expect(release(recoveryClaim.lease.lease_id, recoveryWorker, 'done').item.status).toBe(
        'done'
      );
      const asset = {
        asset_id: assetId,
        kind: 'dataset' as const,
        name: 'Release data',
        resource_refs: [],
      };
      const initial = await catalog.saveManagedInformationAsset(auth, {
        scope,
        asset,
        expectedVersion: 0,
      });
      if (origin === 'new') {
        privileged(() => updateManagedProject(projectId, { asset_ids: [assetId] }, assetScope));
      }
      const request = {
        scope,
        projectId,
        assetId,
        receiptId,
        expectedVersion: initial.version,
      };
      const applied = await catalog.recordManagedAssetDelivery(auth, request);
      const scoped = await catalog.listManagedInformationAssetLocations(auth, {
        ...scope,
        project_id: projectId,
      });
      expect(scoped.assets?.[0]?.current_delivery).toEqual(applied.assets?.[0]?.deliveries?.[0]);
      expect(scoped.assets?.[0]?.current_delivery?.artifact_versions).toEqual(
        entry.artifact_versions
      );
      expect(applied.assets?.[0]?.deliveries).toMatchObject([{ delivery_receipt_id: receiptId }]);
      expect(
        await catalog.recordManagedAssetDelivery(auth, {
          ...request,
          expectedVersion: applied.version,
        })
      ).toEqual(applied);
      await expect(
        catalog.recordManagedAssetDelivery(auth, {
          ...request,
          receiptId: 'FORGED',
          expectedVersion: applied.version,
        })
      ).rejects.toThrow(/receipt does not match/);
      const older = {
        ...entry,
        entry_id: 'OUT-OLDER',
        artifact_paths: [artifactRef],
        artifact_versions: [
          { artifact_ref: 'artifact:ART-RELEASE', record_sha256: 'b'.repeat(64) },
        ],
      };
      const olderAt = new Date(Date.parse(now) - 60_000).toISOString();
      const olderProof = { ...proof, artifact_digest: digestDeliverable(older) };
      privileged(() => {
        const file = scopedDeliveryReceiptPath(receiptScope);
        const existing = io.safeReadFile(file, { encoding: 'utf8' });
        io.safeWriteFile(
          file,
          String(existing) +
            JSON.stringify({
              ...older,
              acceptance_receipt: {
                ...olderProof,
                receipt_id: 'ACCEPT-OLDER',
                accepted_at: olderAt,
                responsibility_statement: 'Accepted',
              },
              delivery_receipt: {
                ...olderProof,
                receipt_id: 'DELIVER-OLDER',
                delivered_at: olderAt,
                destination: `asset:${assetId}`,
              },
            }) +
            '\n'
        );
      });
      const delayed = await catalog.recordManagedAssetDelivery(auth, {
        ...request,
        receiptId: 'DELIVER-OLDER',
        expectedVersion: applied.version,
      });
      expect(delayed.assets?.[0]?.deliveries).toHaveLength(2);
      expect(delayed.assets?.[0]?.current_delivery?.delivery_receipt_id).toBe(receiptId);
      const datasetRequest = {
        ...request,
        expectedVersion: delayed.version,
        datasetContent: { artifactRef, bytes: datasetBytes },
      };
      const key = sha256Hex(JSON.stringify([assetId, request.receiptId]));
      const versionFile = path.join(
        path.dirname(catalog.informationAssetCatalogPath(scope)),
        'asset-versions',
        key + '.bin'
      );
      await catalog.recordManagedAssetDelivery(auth, { ...datasetRequest, dryRun: true });
      expect(privileged(() => io.safeExistsSync(versionFile))).toBe(false);
      await expect(
        catalog.recordManagedAssetDelivery(auth, {
          ...datasetRequest,
          datasetContent: { artifactRef, bytes: Buffer.from('different') },
        })
      ).rejects.toThrow(/bytes do not match/);
      const adopted = await catalog.recordManagedAssetDelivery(auth, datasetRequest);
      expect(privileged(() => io.safeReadFileSnapshot(versionFile, 1024))).toEqual(datasetBytes);
      expect(adopted.assets?.[0]?.current_delivery?.dataset_artifact_ref).toBe(artifactRef);
      expect(
        await catalog.recordManagedAssetDelivery(auth, {
          ...datasetRequest,
          expectedVersion: adopted.version,
        })
      ).toEqual(adopted);
      const readIndex = () =>
        catalog.readManagedDatasetVersion(auth, { scope, assetId, artifactRef: secondRef });
      await expect(readIndex()).rejects.toThrow(/unavailable/);
      const second = await catalog.recordManagedAssetDelivery(auth, {
        ...datasetRequest,
        expectedVersion: adopted.version,
        datasetContent: { artifactRef: secondRef, bytes: secondBytes },
      });
      expect(second.assets?.[0]?.current_delivery?.additional_dataset_artifact_refs).toEqual([
        secondRef,
      ]);
      expect((await readIndex()).bytes).toEqual(secondBytes);
      const readDataset = () => catalog.readManagedDatasetVersion(auth, { scope, assetId });
      expect((await readDataset()).bytes).toEqual(datasetBytes);
      const repositoryAsset = 'ASSET-PUBLISHED-REPOSITORY';
      const repositoryReceipt = 'DELIVER-REPO';
      const repositoryRoot = 'active/shared/tmp/release-repository';
      const commitDataset = (bytes: Buffer, initialize = false) =>
        privileged(() => {
          const cwd = path.join(ROOT, repositoryRoot);
          io.safeWriteFile(path.join(cwd, 'data.csv'), bytes);
          const git = (args: string[]) => io.safeExec('git', args, { cwd }).trim();
          if (initialize) git(['init', '--quiet', '--initial-branch=main', '--object-format=sha1']);
          const hooks = path.join(cwd, '.git', 'disabled-test-hooks');
          io.safeMkdir(hooks, { recursive: true });
          git(['add', 'data.csv']);
          git([
            '-c',
            'user.name=Asset test',
            '-c',
            'user.email=asset-test@example.invalid',
            '-c',
            `core.hooksPath=${hooks}`,
            '-c',
            'commit.gpgsign=false',
            'commit',
            '--quiet',
            '-m',
            'Publish accepted dataset',
          ]);
          return git(['rev-parse', 'HEAD']);
        });
      const commit = commitDataset(datasetBytes, true);
      privileged(() => {
        updateManagedProject(projectId, { asset_ids: [repositoryAsset] }, assetScope);
        const inbox = scopedDeliveryReceiptPath(receiptScope);
        const existing = io.safeReadFile(inbox, { encoding: 'utf8' });
        io.safeWriteFile(
          inbox,
          String(existing) +
            JSON.stringify({
              ...entry,
              acceptance_receipt: {
                ...proof,
                receipt_id: 'ACCEPT-REPO',
                accepted_at: now,
                responsibility_statement: 'Accepted',
              },
              delivery_receipt: {
                ...proof,
                receipt_id: repositoryReceipt,
                delivered_at: now,
                destination: `asset:${repositoryAsset}`,
              },
            }) +
            '\n'
        );
      });
      const repository = await catalog.saveManagedInformationAsset(auth, {
        scope,
        expectedVersion: second.version,
        asset: {
          asset_id: repositoryAsset,
          kind: 'repository',
          name: 'Repository',
          resource_refs: [
            {
              kind: 'repository',
              ref: 'REPO-DELIVERY',
              repository: {
                kind: 'project-root',
                root_path: repositoryRoot,
                default_branch: 'main',
              },
            },
          ],
        },
      });
      const delivered = await catalog.recordManagedAssetDelivery(auth, {
        ...request,
        assetId: repositoryAsset,
        receiptId: repositoryReceipt,
        expectedVersion: repository.version,
      });
      const blob = createHash('sha1')
        .update(`blob ${datasetBytes.byteLength}\0`)
        .update(datasetBytes)
        .digest('hex');
      const { verifyManagedRepositoryAssetVersion } = await import('./repository-asset-proof.js');
      const verification = {
        scope,
        assetId: repositoryAsset,
        receiptId: repositoryReceipt,
        repositoryId: 'REPO-DELIVERY',
        artifactRef,
        repositoryPath: 'data.csv',
        bytes: datasetBytes,
        expectedVersion: delivered.version,
      };
      const verified = await verifyManagedRepositoryAssetVersion(auth, verification);
      expect(verified).toMatchObject({ commit, blob, catalog_version: delivered.version + 1 });
      const changedBytes = Buffer.from('Different repository bytes');
      privileged(() => io.safeWriteFile(path.join(ROOT, repositoryRoot, 'data.csv'), changedBytes));
      expect(
        await verifyManagedRepositoryAssetVersion(auth, {
          ...verification,
          expectedVersion: verified.catalog_version,
        })
      ).toEqual(verified);
      expect(commitDataset(changedBytes)).not.toBe(commit);
      await expect(
        verifyManagedRepositoryAssetVersion(auth, {
          ...verification,
          expectedVersion: verified.catalog_version,
        })
      ).rejects.toThrow(/branch content differs/);
      const archived = privileged(() => archiveManagedProject(projectId, 'Release handed over'));
      expect(archived.status).toBe('archived');
      expect(archived.objective_ids).toEqual([objectiveId]);
      expect((await readDataset()).bytes).toEqual(datasetBytes);
      expect((await readIndex()).bytes).toEqual(secondBytes);
      const view = await catalog.listManagedInformationAssetLocations(auth, scope);
      expect(
        view.assets?.find((asset) => asset.asset_id === repositoryAsset)?.current_delivery
          ?.repository_proofs
      ).toEqual([expect.objectContaining({ commit, blob })]);
      privileged(() => io.safeWriteFile(versionFile, Buffer.from('corrupt dataset')));
      await expect(readDataset()).rejects.toThrow(/does not match the accepted Artifact version/);
    }
  );

  it('keeps nested durable assets in organization custody after a project ends', async () => {
    const repository = {
      asset_id: 'ASSET-REPO',
      kind: 'repository' as const,
      name: 'Repository',
      resource_refs: [{ kind: 'repository' as const, ref: 'REPO-SEARCH' }],
    };
    const child = {
      asset_id: 'ASSET-DATASET',
      kind: 'dataset' as const,
      name: 'Search dataset',
      parent_asset_id: repository.asset_id,
      resource_refs: [],
    };
    const preview = await catalog.saveManagedInformationAsset(auth, {
      scope,
      asset: repository,
      expectedVersion: 0,
      dryRun: true,
    });
    expect(preview.assets).toEqual([repository]);
    expect(await catalog.listManagedInformationAssetLocations(auth, scope)).toMatchObject({
      version: 0,
      locations: [],
    });
    const first = await catalog.saveManagedInformationAsset(auth, {
      scope,
      asset: repository,
      expectedVersion: 0,
    });
    const second = await catalog.saveManagedInformationAsset(auth, {
      scope,
      asset: child,
      expectedVersion: first.version,
    });
    await expect(
      catalog.saveManagedInformationAsset(auth, {
        scope,
        asset: { ...repository, parent_asset_id: child.asset_id },
        expectedVersion: second.version,
      })
    ).rejects.toThrow(/asset cycle/);

    const scoped = await catalog.listManagedInformationAssetLocations(auth, {
      ...scope,
      project_id: 'assets-project',
    });
    expect(scoped.assets).toBeUndefined();
    privileged(() => {
      const file = path.join(ROOT, 'active/shared/runtime/projects/assets-project.json');
      const project = JSON.parse(String(io.safeReadFile(file, { encoding: 'utf8' })));
      io.safeWriteFile(file, JSON.stringify({ ...project, asset_ids: [repository.asset_id] }));
    });
    const linked = await catalog.listManagedInformationAssetLocations(auth, {
      ...scope,
      project_id: 'assets-project',
    });
    expect(linked.assets).toEqual([repository]);
    const { archiveManagedProject } = await import('../project/project-management.js');
    expect(privileged(() => archiveManagedProject('assets-project')).status).toBe('archived');
    const durable = await catalog.listManagedInformationAssetLocations(auth, scope);
    expect(durable.assets).toEqual([repository, child]);
    expect(durable.version).toBe(second.version);
  });

  it('binds a project checkpoint to the canonical active project and exact project capability', async () => {
    const projectScope = { ...scope, project_id: 'assets-project' };
    privileged(() => {
      const file = path.join(ROOT, 'active/shared/runtime/service-bindings/assets-mail.json');
      const binding = JSON.parse(io.safeReadFile(file, { encoding: 'utf8' }) as string);
      binding.project_id = projectScope.project_id;
      io.safeWriteFile(file, JSON.stringify(binding));
    });
    await catalog.saveManagedInformationAssetLocation(auth, {
      scope: projectScope,
      location: { ...location, scope: projectScope },
      expectedVersion: 0,
    });
    const registered = (await catalog.listManagedInformationAssetLocations(auth, projectScope))
      .locations[0]!;
    const {
      informationAssetCollectionStatePath,
      readInformationAssetCollectionCoverage,
      canonicalInformationJson,
    } = await import('./collector.js');
    privileged(() =>
      io.safeWriteFile(
        informationAssetCollectionStatePath(registered),
        JSON.stringify({
          version: 1,
          identity: sha256Hex(
            canonicalInformationJson({ location: registered, adapter_version: 1 })
          ),
          cursor: {},
          coverage: { status: 'complete', observed_at: now, page_count: 1, accepted_count: 1 },
        })
      )
    );
    const result = await catalog.resolveManagedInformationAssets(
      auth,
      { scope: projectScope, asset_type: 'email', now },
      {
        coverage: readInformationAssetCollectionCoverage,
        coverageResources: (loc) => [informationAssetCollectionStatePath(loc)],
      }
    );
    expect(result.locations[0]?.current).toBe(true);
  });
  it('reads persisted coverage under an exact read-only checkpoint capability', async () => {
    await catalog.saveManagedInformationAssetLocation(auth, {
      scope,
      location,
      expectedVersion: 0,
    });
    const registered = (await catalog.listManagedInformationAssetLocations(auth, scope))
      .locations[0]!;
    const {
      informationAssetCollectionStatePath,
      readInformationAssetCollectionCoverage,
      canonicalInformationJson,
    } = await import('./collector.js');
    const file = informationAssetCollectionStatePath(registered);
    privileged(() =>
      io.safeWriteFile(
        file,
        JSON.stringify({
          version: 1,
          identity: sha256Hex(
            canonicalInformationJson({ location: registered, adapter_version: 1 })
          ),
          cursor: {},
          coverage: { status: 'complete', observed_at: now, page_count: 2, accepted_count: 3 },
        })
      )
    );
    const result = await catalog.resolveManagedInformationAssets(
      auth,
      { scope, asset_type: 'email', now },
      {
        coverage: readInformationAssetCollectionCoverage,
        coverageResources: (loc) => [informationAssetCollectionStatePath(loc)],
      }
    );
    expect(result.locations[0]).toMatchObject({
      current: true,
      freshness: 'fresh',
      coverage: { status: 'complete', page_count: 2, accepted_count: 3 },
    });
    const { collectInformationAssets } =
      await import('../../../presence/displays/concierge/src/lib/ops/information-assets.js');
    const projected = collectInformationAssets(
      {
        role: 'readonly',
        source: 'token',
        principalId: 'user:assets-owner',
        memberId: 'assets-owner',
        tenantSlugs: [scope.tenant_slug],
        organizationIds: [scope.organization_id],
        projectIds: 'all',
        tierAccess: ['confidential'],
      },
      { ...scope, tier: 'confidential' }
    );
    expect(projected.locations[0]?.coverage).toMatchObject({
      status: 'complete',
      accepted_count: 3,
    });
    const observation = path.join(path.dirname(file), 'observations', 'private.json');
    const foreign = file.replace('/organizations/assets-org/', '/organizations/other-org/');
    const project = file.replace(
      '/information-assets/',
      '/projects/assets-project/information-assets/'
    );
    privileged(() => {
      for (const target of [observation, foreign, project]) io.safeWriteFile(target, 'private');
    });
    const { runInResourceAccessScope } = await import('../foundation/resource-access-scope.js');
    const relative = (target: string) => path.relative(ROOT, target).split(path.sep).join('/');
    const { withConciergeManagementAccess } =
      await import('../surface/concierge-management-access.js');
    const reads = [file, observation, foreign, project].map(relative);
    const checks = () => {
      expect(() => io.safeReadFile(file, { encoding: 'utf8' })).not.toThrow();
      for (const target of [observation, foreign, project])
        expect(() => io.safeReadFile(target, { encoding: 'utf8' })).toThrow();
      expect(() => io.safeWriteFile(file, 'overwrite')).toThrow();
    };
    // G2: the Concierge management reader is its live grant, opened by the governed facade.
    withConciergeManagementAccess(
      {
        tenantSlug: scope.tenant_slug,
        organizationId: scope.organization_id,
        reads,
        writes: [],
        mkdir: [],
        identity: { projectId: null },
      },
      checks
    );
    for (const role of ['chronos_operator', 'chronos_localadmin'])
      runInResourceAccessScope(
        {
          tenantSlug: scope.tenant_slug,
          organizationId: scope.organization_id,
          readExact: reads,
          writeExact: [],
          mkdirExact: [],
        },
        () =>
          context(role, checks, undefined, scope.tenant_slug, scope.organization_id, {
            projectId: null,
          })
      );
  });
  it('registers a tenant binding with exact capability and CAS under concurrent mutation', async () => {
    const results = await Promise.allSettled([
      catalog.saveManagedInformationAssetLocation(auth, { scope, location, expectedVersion: 0 }),
      catalog.saveManagedInformationAssetLocation(auth, { scope, location, expectedVersion: 0 }),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
      results
        .map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))
        .join('\n')
    ).toHaveLength(1);
    const stored = await catalog.listManagedInformationAssetLocations(auth, scope);
    expect(stored.version).toBe(1);
    expect(stored.locations[0]?.binding_id).toBe('assets-mail');
    const resolved = await catalog.resolveManagedInformationAssets(auth, {
      scope,
      asset_type: 'email',
    });
    expect(resolved.locations[0]).toMatchObject({
      connected: true,
      freshness: 'unobserved',
      available: true,
      current: false,
    });
    const capture = () =>
      context(
        'organization_operator',
        () =>
          catalog.authorizeInformationAssetCapture(
            scope,
            location.location_id,
            'gmail_messages_list'
          ),
        undefined,
        scope.tenant_slug,
        scope.organization_id
      );
    expect((await capture()).binding_id).toBe('assets-mail');
    privileged(() => {
      const file = path.join(ROOT, 'active/shared/runtime/service-bindings/assets-mail.json');
      const binding = JSON.parse(io.safeReadFile(file, { encoding: 'utf8' }) as string);
      binding.approval_policy.gmail_messages_list = 'denied';
      io.safeWriteFile(file, JSON.stringify(binding));
    });
    await expect(capture()).rejects.toThrow('not explicitly allowed');
  });
  it('rejects cross-tenant parents, project lineage, and suspended owner', async () => {
    await expect(
      catalog.saveManagedInformationAssetLocation(auth, {
        scope: { ...scope, tenant_slug: 'other-tenant' },
        location,
        expectedVersion: 0,
      })
    ).rejects.toThrow();
    const projectScope = { ...scope, project_id: 'assets-project' };
    privileged(() => {
      const file = path.join(ROOT, 'active/shared/runtime/projects/assets-project.json');
      const project = JSON.parse(io.safeReadFile(file, { encoding: 'utf8' }) as string);
      project.organization_id = 'foreign-org';
      io.safeWriteFile(file, JSON.stringify(project));
    });
    await expect(
      catalog.saveManagedInformationAssetLocation(auth, {
        scope: projectScope,
        location: { ...location, scope: projectScope },
        expectedVersion: 0,
      })
    ).rejects.toThrow();
    privileged(() => {
      const file = path.join(ROOT, 'knowledge/personal/members/assets-owner.json');
      const member = JSON.parse(io.safeReadFile(file, { encoding: 'utf8' }) as string);
      member.status = 'suspended';
      io.safeWriteFile(file, JSON.stringify(member));
    });
    await expect(catalog.listManagedInformationAssetLocations(auth, scope)).rejects.toThrow();
  });
  it('rejects symlink catalog and mismatched active execution scope', async () => {
    const file = catalog.informationAssetCatalogPath(scope);
    privileged(() => {
      io.safeMkdir(path.dirname(file), { recursive: true });
      const target = path.join(ROOT, 'active/shared/tmp/catalog.json');
      io.safeWriteFile(target, JSON.stringify({ version: 0, scope, locations: [] }));
      io.safeSymlinkSync(target, file);
    });
    await expect(catalog.listManagedInformationAssetLocations(auth, scope)).rejects.toThrow();
    context(
      'organization_operator',
      () =>
        expect(() =>
          catalog.readInformationAssetCatalog({ ...scope, organization_id: 'foreign-org' })
        ).toThrow(),
      undefined,
      scope.tenant_slug,
      scope.organization_id
    );
    expect(resolver.rootDir()).toBe(ROOT);
  });
});
