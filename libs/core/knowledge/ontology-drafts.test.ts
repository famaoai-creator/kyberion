import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const root = path.join(source, 'active/shared/tmp', 'vitest-ontology-drafts-' + randomUUID());
const mission = 'MSN-ONTOLOGY-DRAFT-FIXTURE';
const tenant = 'ontology-fixture';
const otherTenant = 'ontology-neighbor';
let scopes: typeof import('../scope-envelope.js');
let artifacts: typeof import('../workforce/artifact-store.js');
let io: typeof import('../secure-io.js');
let authority: typeof import('../authority.js');
let evaluation: typeof import('./ontology-evaluation.js');
let bootstrap: typeof import('../secure-io.js');

const candidate = {
  version: 1,
  tenant,
  concepts: [
    {
      id: tenant + ':change',
      label: 'Change draft',
      pref_label: { en: 'Change draft', ja: '変更案' },
      alt_labels: { en: ['Change proposal'] },
      definition: 'A proposed change.',
    },
  ],
  assertions: [],
  questions: [],
  shapes: [],
};

beforeAll(async () => {
  bootstrap = await import('../secure-io.js');
  for (const file of [
    'knowledge/product/governance/security-policy.json',
    'knowledge/product/schemas/member-profile.schema.json',
    'knowledge/product/schemas/tenant-profile.schema.json',
    'knowledge/product/schemas/ingest-asset-record.schema.json',
    'knowledge/product/schemas/memory-candidate.schema.json',
    'knowledge/product/governance/knowledge-promotion-policy.json',
    'knowledge/product/schemas/knowledge-promotion-policy.schema.json',
    'knowledge/product/governance/reasoning-providers/codex-cli.json',
    'knowledge/product/schemas/reasoning-provider-registry.schema.json',
    'knowledge/product/governance/standard-intents.json',
    'knowledge/product/schemas/standard-intents.schema.json',
    'knowledge/product/schemas/work-scope-policy.schema.json',
    'knowledge/product/governance/work-scope-policy.json',
    'knowledge/product/governance/work-policy.json',
    'knowledge/product/governance/runtime-design-profiles.json',
    'knowledge/product/governance/execution-boundary-profiles.json',
    'knowledge/product/schemas/execution-boundary-profiles.schema.json',
    'knowledge/product/schemas/runtime-design-profiles.schema.json',
    'knowledge/product/governance/outcome-catalog.json',
    'knowledge/product/schemas/outcome-catalog.schema.json',
    'knowledge/product/schemas/artifact-kind.schema.json',
    'knowledge/product/orchestration/specialist-catalog.json',
    'knowledge/product/schemas/specialist-catalog.schema.json',
    'knowledge/product/governance/mission-classification-policy.json',
    'knowledge/product/governance/mission-workflow-catalog.json',
    'knowledge/product/governance/mission-review-gate-registry.json',
    'knowledge/product/schemas/mission-review-gate-registry.schema.json',
    'knowledge/product/schemas/mission-workflow-catalog.schema.json',
    'knowledge/product/governance/intent-domain-ontology.json',
    'knowledge/product/schemas/intent-domain-ontology.schema.json',
    'knowledge/product/governance/approval-policy.json',
    'knowledge/product/schemas/approval-policy.schema.json',
    'knowledge/product/schemas/mission-classification-policy.schema.json',
    'knowledge/product/schemas/mission-classification.schema.json',
    'knowledge/product/schemas/work-policy.schema.json',
    'knowledge/product/governance/agent-policies.yaml',
    'knowledge/product/governance/knowledge-sync-rules.json',
    'knowledge/product/schemas/knowledge-sync-rules.schema.json',
    'knowledge/product/governance/concept-registry.json',
    'knowledge/product/governance/mission-management-config.json',
    'knowledge/product/schemas/scoped-artifact-index-entry.schema.json',
    'knowledge/product/governance/charter-decision-vocabulary.json',
    'knowledge/product/governance/authorization-registry.json',
    'knowledge/product/schemas/authorization-registry.schema.json',
    'knowledge/product/governance/charter-observation-policy.json',
    'knowledge/product/schemas/charter-observation-policy.schema.json',
    'knowledge/product/schemas/charter-decision-vocabulary.schema.json',
  ]) {
    bootstrap.safeMkdir(path.dirname(path.join(root, file)), { recursive: true });
    bootstrap.safeCopyFileSync(path.join(source, file), path.join(root, file));
  }
  bootstrap.safeWriteFile(path.join(root, 'package.json'), '{}');
  for (const [tenantSlug, id] of [
    [tenant, mission],
    [otherTenant, 'MSN-ONTOLOGY-NEIGHBOR'],
  ]) {
    const dir = path.join(root, 'active/missions/confidential', tenantSlug, id);
    bootstrap.safeMkdir(dir, { recursive: true });
    bootstrap.safeWriteFile(
      path.join(dir, 'mission-state.json'),
      JSON.stringify({
        mission_id: id,
        tenant_slug: tenantSlug,
        tier: 'confidential',
        status: 'active',
        execution_mode: 'local',
        priority: 1,
        org_role: 'worker',
        confidence_score: 1,
        git: { branch: 'fixture', start_commit: 'a', latest_commit: 'a', checkpoints: [] },
        history: [],
      })
    );
  }
  vi.stubEnv('KYBERION_ROOT', root);
  vi.stubEnv('MISSION_ROLE', 'mission_controller');
  vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
  vi.stubEnv('KYBERION_TIER', 'confidential');
  vi.resetModules();
  scopes = await import('../scope-envelope.js');
  artifacts = await import('../workforce/artifact-store.js');
  io = await import('../secure-io.js');
  authority = await import('../authority.js');
  evaluation = await import('./ontology-evaluation.js');
});

afterAll(() => {
  vi.unstubAllEnvs();
  bootstrap?.safeRmSync(root, { recursive: true, force: true });
  vi.resetModules();
});

function run<T>(
  operation: () => T,
  options: { tenant?: string; mission?: string; task?: string } = {}
) {
  const envelope = scopes.mintScopeEnvelope({
    env: {
      ...process.env,
      KYBERION_TENANT: options.tenant ?? tenant,
      MISSION_ID: options.mission ?? mission,
      KYBERION_TASK_ID: options.task,
      KYBERION_SCOPE_ENV_PATH: path.join(root, 'unused.env'),
    },
    policy: { purpose: 'ontology-drafts' },
  });
  return authority.withExecutionContext(
    'mission_controller',
    () => scopes.withScopeEnvelope(envelope, operation),
    'sovereign',
    options.tenant ?? tenant
  );
}

describe('ontology draft artifacts', () => {
  it('persists immutable revisions, reuses identical bytes and restores earlier versions', () => {
    run(() => {
      const first = evaluation.saveOntologyDraft(candidate);
      expect(evaluation.saveOntologyDraft(candidate)).toEqual(first);
      const changed = { ...candidate, concepts: [{ ...candidate.concepts[0], label: 'Changed' }] };
      const second = evaluation.saveOntologyDraft(changed);
      expect(second.revision).not.toBe(first.revision);
      expect(evaluation.loadOntologyDraft(first.revision)).toEqual(candidate);
      expect(evaluation.loadOntologyDraft(second.revision)).toEqual(changed);
      expect(artifacts.readScopedArtifactIndex({ mission, tenant })).toHaveLength(2);
    });
  });

  it('refuses missing authority and keeps revisions inside the matching entity scope', () => {
    expect(() => evaluation.saveOntologyDraft(candidate)).toThrow('active minted mission scope');
    run(() => {
      const issued = scopes.currentScopeEnvelope()!;
      expect(() =>
        scopes.withScopeEnvelope({ ...issued }, () => evaluation.saveOntologyDraft(candidate))
      ).toThrow('active minted mission scope');
    });
    const saved = run(() => evaluation.saveOntologyDraft(candidate));
    expect(run(() => evaluation.loadOntologyDraft(saved.revision), { task: 'task-x' })).toBeNull();
    expect(
      run(() => evaluation.loadOntologyDraft(saved.revision), {
        tenant: otherTenant,
        mission: 'MSN-ONTOLOGY-NEIGHBOR',
      })
    ).toBeNull();
    expect(() =>
      run(() => evaluation.saveOntologyDraft({ ...candidate, tenant: otherTenant }))
    ).toThrow('[ONTOLOGY_SCOPE]');
  });

  it('reevaluates a restored draft against current owner evidence', () => {
    run(() => {
      const by = { kind: 'tenant', id: tenant + ':approved-by' } as const;
      const subject = {
        kind: 'concept',
        concept: { kind: 'tenant', id: tenant + ':change' },
      } as const;
      const object = {
        kind: 'concept',
        concept: { kind: 'tenant', id: tenant + ':owner' },
      } as const;
      const started = evaluation.saveOntologyDraft({
        ...candidate,
        concepts: [
          ...candidate.concepts,
          { id: by.id, label: 'Approved by' },
          { id: object.concept.id, label: 'Owner' },
        ],
        assertions: [
          {
            id: 'example',
            subject,
            predicate: by,
            object,
            evidenceId: 'approval-note',
            evidenceSourceRef: 'owner:note',
            evidenceRevision: 'r1',
          },
        ],
        questions: [
          {
            id: 'expected',
            question: 'Who approves a change?',
            query: { subject, predicate: by },
            expected: [{ object, sourceRef: 'owner:note', revision: 'r1' }],
          },
        ],
      });
      const restored = evaluation.loadOntologyDraft(started.revision);
      const scope = scopes.contextSecurityScopeFromEnvelope(scopes.currentScopeEnvelope()!)!;
      const evidence = (revision: string): import('./domain-ontology.js').OntologyFragment => ({
        fragment_id: 'approval-note',
        source_ref: 'owner:note',
        source_tier: 'confidential',
        tenant_slug: tenant,
        mission_id: mission,
        content: { kind: 'evidence', revision },
      });
      expect(
        evaluation.evaluateOntologyCandidate(scope, restored, [evidence('r1')]).questions
      ).toMatchObject([{ passed: true }]);
      expect(
        evaluation.evaluateOntologyCandidate(scope, restored, [evidence('r2')]).unresolvedAssertions
      ).toMatchObject([{ id: 'example' }]);
    });
  });

  it('rejects indexed content modified outside its immutable revision', () => {
    run(() => {
      const saved = evaluation.saveOntologyDraft({
        ...candidate,
        concepts: [{ id: tenant + ':tamper', label: 'Tamper fixture' }],
      });
      const { dir } = artifacts.scopedArtifactDir({ mission, tenant }, 'state', 'confidential');
      const storagePath = path.join(dir, 'ontology-drafts', saved.revision + '.json');
      io.safeWriteFile(storagePath, JSON.stringify(candidate));
      expect(() => evaluation.loadOntologyDraft(saved.revision)).toThrow(
        'differs from its revision'
      );
    });
  });

  it('stores a candidate only after scope, source bytes and cited excerpt pass', async () => {
    const sourceText = 'The change references the release.';
    const revision = createHash('sha256').update(sourceText).digest('hex');
    const input = {
      sourceText,
      evidenceId: 'owner-note',
      ownerFragments: [
        {
          fragment_id: 'owner-note',
          source_tier: 'confidential' as const,
          tenant_slug: tenant,
          mission_id: mission,
          source_ref: 'owner:note',
          content: { kind: 'evidence' as const, revision },
        },
      ],
    };
    const terms = ['change', 'references', 'release'].map((name) => ({
      id: tenant + ':' + name,
      label: name,
    }));
    const proposal = {
      concepts: terms,
      assertions: [
        {
          id: 'linked-release',
          subject: { kind: 'concept', concept: { kind: 'tenant', id: terms[0].id } },
          predicate: { kind: 'tenant', id: terms[1].id },
          object: { kind: 'concept', concept: { kind: 'tenant', id: terms[2].id } },
          quote: sourceText,
        },
      ],
    };
    const model = vi.fn(async () => proposal);
    await expect(
      run(() => evaluation.extractOntologyDraft({ ...input, sourceText: 'Different text' }, model))
    ).rejects.toThrow('[ONTOLOGY_EVIDENCE]');
    expect(model).not.toHaveBeenCalled();
    const blocked = 'Example with a -----BEGIN PRIVATE KEY----- marker.';
    await expect(
      run(() =>
        evaluation.extractOntologyDraft(
          {
            ...input,
            sourceText: blocked,
            ownerFragments: [
              {
                ...input.ownerFragments[0],
                content: {
                  kind: 'evidence',
                  revision: createHash('sha256').update(blocked).digest('hex'),
                },
              },
            ],
          },
          model
        )
      )
    ).rejects.toThrow('[ONTOLOGY_PII]');
    expect(model).not.toHaveBeenCalled();

    await expect(
      run(() =>
        evaluation.extractOntologyDraft(input, async () => ({
          ...proposal,
          assertions: [{ ...proposal.assertions[0], quote: 'Fabricated excerpt' }],
        }))
      )
    ).rejects.toThrow('[ONTOLOGY_EVIDENCE]');
    await run(async () => {
      const saved = await evaluation.extractOntologyDraft(input, model);
      expect(saved.status).toBe('candidate');
      const ownerConcepts = terms.map(({ id, label }) => ({
        ...input.ownerFragments[0],
        fragment_id: id,
        source_ref: 'owner:manual',
        content: { kind: 'concept' as const, id, label },
      }));
      const { quote: _quote, id: _id, ...assertion } = proposal.assertions[0];
      const ownerAssertion = {
        ...input.ownerFragments[0],
        fragment_id: 'manual-relation',
        content: {
          ...assertion,
          kind: 'assertion' as const,
          state: 'ratified' as const,
          subject: {
            kind: 'concept' as const,
            concept: { kind: 'tenant' as const, id: terms[0].id },
          },
          predicate: { kind: 'tenant' as const, id: terms[1].id },
          object: {
            kind: 'concept' as const,
            concept: { kind: 'tenant' as const, id: terms[0].id },
          },
          evidenceId: input.evidenceId,
          evidenceRevision: revision,
          evidenceSourceRef: 'owner:note',
        },
      };
      const competing = await evaluation.extractOntologyDraft(
        {
          ...input,
          ownerFragments: [...input.ownerFragments, ...ownerConcepts, ownerAssertion],
        },
        model
      );
      expect(evaluation.loadOntologyDraft(competing.revision)).toMatchObject({
        concepts: [],
        assertions: [],
      });

      const extracted = evaluation.loadOntologyDraft(saved.revision);
      expect(extracted?.concepts[0].provenance).toMatchObject([
        {
          asset_ref: 'owner:note',
          source_revision: revision,
          excerpt_ref: { offset: 0, length: sourceText.length },
          extracted_by: 'wisdom:ontology_candidate_extract',
        },
      ]);
      expect(extracted?.assertions[0]).toMatchObject({
        provenance: extracted?.concepts[0].provenance,
        evidenceId: 'owner-note',
        evidenceRevision: revision,
        evidenceSourceRef: 'owner:note',
      });
    });
  });

  it('requests one review for the exact draft revision and work destination', async () => {
    const { loadApprovalRequest } = await import('../governance/approval-store-reader.js');
    const { loadMemoryPromotionCandidate } = await import('./memory-promotion-queue.js');
    const requester = { requestedBy: 'agent:fixture' };
    const revision = run(() => evaluation.saveOntologyDraft(candidate)).revision;
    expect(() => evaluation.requestOntologyRatification(revision, requester)).toThrow(
      '[ONTOLOGY_SCOPE]'
    );
    const first = run(() => evaluation.requestOntologyRatification(revision, requester));
    expect(first).toMatchObject({
      status: 'pending',
      ref: expect.stringMatching(/^ontology-ratification:/u),
    });
    expect(
      run(() =>
        loadMemoryPromotionCandidate('ontology-' + revision, {
          tier: 'confidential',
          tenant_slug: tenant,
          mission_id: mission,
        })
      )
    ).toMatchObject({
      status: 'queued',
      ratification_required: true,
      origin: { record_kind: 'ontology_revision', record_id: revision },
    });
    const [channel, id] = first.ref.split(':');
    const stored = run(() => loadApprovalRequest(channel, id));
    expect(stored).toMatchObject({
      scope: { tenant_slug: tenant, mission_id: mission },
      accountability: {
        finalDecision: 'human_only',
        payloadHash: revision,
        effectBinding:
          'ontology-ratification:' +
          revision +
          ':knowledge/confidential/' +
          tenant +
          '/missions/' +
          mission +
          '/ontology/' +
          revision +
          '.json',
      },
    });
    expect(
      run(() =>
        evaluation.requestOntologyRatification(revision, () => {
          throw new Error('Existing review must be reused');
        })
      )
    ).toEqual(first);
    expect(() =>
      run(() => evaluation.requestOntologyRatification(revision, requester), { task: 'sibling' })
    ).toThrow('[ONTOLOGY_DRAFT]');
  });

  it.each(['owner', 'ingested'] as const)(
    'publishes only after authenticated approval and current %s evidence',
    async (sourceKind) => {
      const { loadApprovalRequest, decideApprovalRequest, computeApprovalPresentedDigest } =
        await import('../governance/approval-store.js');
      const { loadMemoryPromotionCandidate } = await import('./memory-promotion-queue.js');
      const { writeMemberProfile } = await import('../organization/member-registry.js');
      const requester = { requestedBy: 'agent:fixture' };
      const { appendAssetRecord, assetProvenanceRef, deriveAssetId } =
        await import('../information-assets/ingest-asset-ledger.js');
      const text = '# Verified source\n\nExact published bytes.\n';
      const cardDigest = createHash('sha256').update(text).digest('hex');
      const sourcePath = 'knowledge/confidential/' + tenant + '/reports/ontology.md';
      const filePath = path.join(root, sourcePath);
      const ingestAsset = {
        asset_id: deriveAssetId('fixture', 'ratification'),
        source_system: 'fixture',
        source_id: 'ratification',
        content_sha256: cardDigest,
        card_sha256: cardDigest,
        retrieved_at: '2026-10-20T00:00:00.000Z',
        ingested_at: '2026-10-20T00:00:00.000Z',
        ingested_by: 'ecosystem_architect',
        visible_to: [tenant],
        transform_chain: ['normalize_card'],
        target_path: sourcePath,
        version: 1,
        status: 'active' as const,
      };
      const ingested = sourceKind === 'ingested';
      const evidenceSource = ingested ? assetProvenanceRef(ingestAsset) : 'owner:proof';
      const evidenceId = ingested ? evidenceSource : 'source-proof';
      const evidenceVersion = ingested ? cardDigest : 'v1';
      const writeCard = (body: string) =>
        authority.withExecutionContext('ecosystem_architect', () => {
          io.safeMkdir(path.dirname(filePath), { recursive: true });
          io.safeWriteFile(filePath, body);
        });
      const terms = ['ratification', 'cites', 'evidence'].map((term) => ({
        id: tenant + ':' + sourceKind + '-' + term,
        label: term,
      }));
      const provenance = [
        {
          asset_ref: evidenceSource,
          evidence_id: evidenceId,
          source_revision: evidenceVersion,
          excerpt_ref: { offset: 0, length: 8 },
          extracted_by: 'fixture',
          recorded_at: '2026-10-20T00:00:00.000Z',
        },
      ];
      const draft = {
        ...candidate,
        concepts: [
          { ...terms[0], provenance, related: [{ kind: 'tenant', id: terms[2].id }] },
          terms[1],
          { ...terms[2], status: 'deprecated' },
        ],
        assertions: [
          {
            id: 'citation',
            subject: { kind: 'concept', concept: { kind: 'tenant', id: terms[0].id } },
            predicate: { kind: 'tenant', id: terms[1].id },
            object: { kind: 'concept', concept: { kind: 'tenant', id: terms[2].id } },
            provenance,
            evidenceId,
            evidenceRevision: evidenceVersion,
            evidenceSourceRef: evidenceSource,
          },
        ],
      };
      const evidence = {
        fragment_id: evidenceId,
        source_ref: evidenceSource,
        tenant_slug: tenant,
        source_tier: 'confidential' as const,
        content: { kind: 'evidence' as const, revision: evidenceVersion },
      };
      await run(async () => {
        if (ingested) {
          authority.withExecutionContext('sovereign_concierge', () => {
            const profile = path.join(root, 'knowledge/personal/tenants', tenant + '.json');
            io.safeMkdir(path.dirname(profile), { recursive: true });
            io.safeWriteFile(
              profile,
              JSON.stringify({
                tenant_slug: tenant,
                display_name: 'Ontology fixture',
                status: 'active',
                assigned_role: 'owner',
              })
            );
          });
          writeCard(text);
          await appendAssetRecord(tenant, ingestAsset);
          const extract = () =>
            evaluation.extractIngestedOntologyDraft(
              { assetId: ingestAsset.asset_id, version: ingestAsset.version },
              async () => ({
                concepts: [{ ...terms[0], quote: 'Exact published bytes.' }],
                assertions: [],
              })
            );
          const first = await extract();
          expect(await extract()).toEqual(first);
          expect(
            loadMemoryPromotionCandidate('ontology-' + first.revision, {
              tier: 'confidential',
              tenant_slug: tenant,
              mission_id: mission,
            })
          ).toMatchObject({
            status: 'queued',
            origin: { record_kind: 'ontology_revision', record_id: first.revision },
          });
          expect(
            evaluation.loadOntologyDraft(first.revision)?.concepts[0].provenance?.[0]
          ).toMatchObject({ recorded_at: ingestAsset.ingested_at });
        }
        const { revision } = evaluation.saveOntologyDraft(draft);
        const { ref } = evaluation.requestOntologyRatification(revision, requester);
        await expect(evaluation.ratifyOntologyDraft(revision, ref, [])).rejects.toThrow(
          /not approved/u
        );
        const [channel, requestId] = ref.split(':');
        const request = loadApprovalRequest(channel, requestId)!;
        const member = 'ontology-reviewer';
        authority.withExecutionContext('sovereign_concierge', () =>
          writeMemberProfile({
            member_id: member,
            display_name: 'Ontology fixture reviewer',
            status: 'active',
            memberships: [{ tenant_slug: tenant, role: 'approver' }],
            access_registrations: [],
            created_at: '2026-10-20T00:00:00.000Z',
            updated_at: '2026-10-20T00:00:00.000Z',
          })
        );
        decideApprovalRequest('infrastructure_sentinel', {
          channel,
          requestId,
          decision: 'approved',
          decidedBy: 'user:' + member,
          decidedByType: 'human',
          authenticated: true,
          authMethod: 'surface_session',
          deciderIdentitySource: 'server_resolved',
          presentedDigest: computeApprovalPresentedDigest(request),
        });
        if (ingested) writeCard(text + 'Changed');
        const stale = ingested
          ? [evidence]
          : [{ ...evidence, content: { kind: 'evidence' as const, revision: 'v2' } }];
        await expect(evaluation.ratifyOntologyDraft(revision, ref, stale)).rejects.toThrow(
          '[ONTOLOGY_EVIDENCE]'
        );
        if (ingested) writeCard(text);
        expect(loadApprovalRequest(channel, requestId)?.consumption).toBeUndefined();
        const published = await evaluation.ratifyOntologyDraft(
          revision,
          ref,
          ingested ? [] : [evidence]
        );
        expect(published.status).toBe('ratified');
        evaluation.reconcileOntologyPromotionQueue(revision);
        expect(
          loadMemoryPromotionCandidate('ontology-' + revision, {
            tier: 'confidential',
            tenant_slug: tenant,
            mission_id: mission,
          })
        ).toMatchObject({
          status: 'promoted',
          promoted_ref: published.destination,
          decided_by: { kind: 'human', id: 'user:' + member },
          origin: { attributes: { approval_ref: ref } },
        });

        const graph = await evaluation.openRatifiedDomainOntology(
          revision,
          ingested ? [] : [evidence]
        );
        const query = {
          subject: {
            kind: 'concept' as const,
            concept: { kind: 'tenant' as const, id: terms[0].id },
          },
          predicate: { kind: 'tenant' as const, id: terms[1].id },
        };
        expect(graph.answer(query)).toEqual([
          {
            object: { kind: 'concept', concept: { kind: 'tenant', id: terms[2].id } },
            sourceRef: evidenceSource,
            revision: evidenceVersion,
            provenance,
          },
        ]);
        expect(graph.resolveConcept(query.subject.concept)).toMatchObject({
          status: 'ratified',
          provenance,
          related: [{ kind: 'tenant', id: terms[2].id }],
        });
        const deprecated = { kind: 'tenant' as const, id: terms[2].id };
        expect(graph.resolveConcept(deprecated)).toMatchObject({ status: 'deprecated' });
        expect(graph.canLinkTenantConcept(deprecated)).toBe(false);
        expect(graph.neighborhood(query.subject)).toHaveLength(1);
        if (ingested) writeCard(text + 'Changed again');
        await expect(
          evaluation.openRatifiedDomainOntology(revision, [...(ingested ? [evidence] : [])])
        ).rejects.toThrow('[ONTOLOGY_EVIDENCE]');
        if (ingested) writeCard(text);
        authority.withExecutionContext('ecosystem_architect', () => {
          const file = path.join(root, published.destination);
          const receipt = io.loadJson<Record<string, unknown>>(file);
          io.safeWriteFile(file, JSON.stringify({ ...receipt, draft: candidate }));
        });
        await expect(evaluation.openRatifiedDomainOntology(revision, [evidence])).rejects.toThrow(
          '[ONTOLOGY_PUBLICATION]'
        );

        expect(loadApprovalRequest(channel, requestId)?.consumption?.effectRef).toBe(
          'ontology-ratification:' + revision + ':' + published.destination
        );
        await expect(evaluation.ratifyOntologyDraft(revision, ref, [])).rejects.toThrow(
          /already used/u
        );
      });
    }
  );

  it('ratifies under a tenant charter naming learning_promotion and re-verifies the ledger proof', async () => {
    const { writeMemberProfile } = await import('../organization/member-registry.js');
    const { acceptCharterFromForm, parseCharterForm, renderAcceptanceStatement, statementDigest } =
      await import('../governance/charter-service.js');
    const { retireCharter } = await import('../governance/accountability-charter-registry.js');
    const { humanActor } = await import('../contracts/actor.js');
    const { loadMemoryPromotionCandidate } = await import('./memory-promotion-queue.js');
    const charteredTenant = 'ontology-chartered';
    const charteredMission = 'MSN-ONTOLOGY-CHARTERED';
    const dir = path.join(root, 'active/missions/confidential', charteredTenant, charteredMission);
    io.safeMkdir(dir, { recursive: true });
    io.safeWriteFile(
      path.join(dir, 'mission-state.json'),
      JSON.stringify({
        mission_id: charteredMission,
        tenant_slug: charteredTenant,
        tier: 'confidential',
        status: 'active',
        execution_mode: 'local',
        priority: 1,
        org_role: 'worker',
        confidence_score: 1,
        git: { branch: 'fixture', start_commit: 'a', latest_commit: 'a', checkpoints: [] },
        history: [],
      })
    );
    const scope = { tenant: charteredTenant, mission: charteredMission };
    const member = 'ontology-steward';
    const profile = (role: 'owner' | 'viewer') =>
      authority.withExecutionContext('sovereign_concierge', () =>
        writeMemberProfile({
          member_id: member,
          display_name: 'Ontology steward',
          status: 'active',
          memberships: [{ tenant_slug: charteredTenant, role }],
          access_registrations: [],
          created_at: '2026-10-20T00:00:00.000Z',
          updated_at: '2026-10-20T00:00:00.000Z',
        })
      );
    profile('owner');
    const now = new Date();
    const parsed = parseCharterForm({
      scope_kind: 'organization',
      tenant_slug: charteredTenant,
      per_action: 0,
      per_day: 0,
      per_month: 0,
      max_loss_per_incident: 0,
      expires_in_days: 30,
      delegated_decisions: ['learning_promotion'],
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const statement = renderAcceptanceStatement({
      form: parsed.form,
      accountableId: 'user:' + member,
      displayName: 'Ontology steward',
      now,
    });
    const charter = authority.withExecutionContext(
      'mission_controller',
      () =>
        acceptCharterFromForm({
          form: parsed.form,
          acceptedBy: humanActor(member),
          displayName: 'Ontology steward',
          holderRole: 'owner',
          statementSha256: statementDigest(statement),
          now,
        }),
      'sovereign',
      charteredTenant
    );
    const charterId = charter.charter_id;
    const draft = {
      ...candidate,
      tenant: charteredTenant,
      concepts: [{ ...candidate.concepts[0], id: charteredTenant + ':change' }],
    };
    const revision = run(() => evaluation.saveOntologyDraft(draft), scope).revision;
    const review = run(
      () => evaluation.requestOntologyRatification(revision, { requestedBy: 'agent:fixture' }),
      scope
    );
    expect(review).toEqual({ ref: 'charter:' + charterId, status: 'approved' });
    await expect(
      run(() => evaluation.ratifyOntologyDraft(revision, 'charter:CHR-FORGED-0000', []), scope)
    ).rejects.toThrow('[ONTOLOGY_APPROVAL]');
    const published = await run(
      () => evaluation.ratifyOntologyDraft(revision, review.ref, []),
      scope
    );
    expect(published.status).toBe('ratified');
    run(() => evaluation.reconcileOntologyPromotionQueue(revision), scope);
    expect(
      run(
        () =>
          loadMemoryPromotionCandidate('ontology-' + revision, {
            tier: 'confidential',
            tenant_slug: charteredTenant,
            mission_id: charteredMission,
          }),
        scope
      )
    ).toMatchObject({ status: 'promoted', promoted_ref: published.destination });
    await expect(
      run(() => evaluation.openRatifiedDomainOntology(revision, []), scope)
    ).resolves.toBeDefined();
    // The signer's authority is checked again on every read.
    profile('viewer');
    await expect(
      run(() => evaluation.openRatifiedDomainOntology(revision, []), scope)
    ).rejects.toThrow('[ONTOLOGY_APPROVAL]');
    profile('owner');
    authority.withExecutionContext(
      'mission_controller',
      () => retireCharter(charter, humanActor(member), 'fixture done'),
      'sovereign',
      charteredTenant
    );
  });

  it('opens independently scoped reviews for the same metadata-only alignment', async () => {
    const { loadApprovalRequest } = await import('../governance/approval-store-reader.js');
    const input = {
      left: { tenant, concept: tenant + ':receipt' },
      right: { tenant: otherTenant, concept: otherTenant + ':receipt' },
      relation: 'closeMatch',
    };
    expect(() =>
      evaluation.describeOntologyAlignment({
        ...input,
        left: { ...input.left, description: 'Do not transmit content' },
      })
    ).toThrow();
    expect(() =>
      evaluation.describeOntologyAlignment({
        ...input,
        right: { ...input.right, concept: tenant + ':receipt' },
      })
    ).toThrow('[ONTOLOGY_ALIGNMENT]');
    expect(() =>
      evaluation.requestOntologyAlignment(input, { requestedBy: 'agent:fixture' })
    ).toThrow('[ONTOLOGY_SCOPE]');

    const requester = { requestedBy: 'agent:fixture' };
    const left = run(() => evaluation.requestOntologyAlignment(input, requester));
    const rightScope = { tenant: otherTenant, mission: 'MSN-ONTOLOGY-NEIGHBOR' };
    const right = run(
      () =>
        evaluation.requestOntologyAlignment(
          {
            left: input.right,
            right: input.left,
            relation: input.relation,
          },
          requester
        ),
      rightScope
    );
    expect(left.digest).toBe(right.digest);
    expect(left.ref).not.toBe(right.ref);
    for (const [receipt, scope] of [
      [left, { tenant }],
      [right, rightScope],
    ] as const) {
      const [channel, id] = receipt.ref.split(':');
      const record = run(() => loadApprovalRequest(channel, id), scope);
      expect(record).toMatchObject({
        status: 'pending',
        scope: { tenant_slug: scope.tenant },
        accountability: { payloadHash: receipt.digest, finalDecision: 'human_only' },
      });
    }
    expect(run(() => evaluation.requestOntologyAlignment(input, requester))).toEqual(left);
  });

  it('brokers only the exact metadata approved by both tenants and records a durable audit', async () => {
    const { loadApprovalRequest, decideApprovalRequest, computeApprovalPresentedDigest } =
      await import('../governance/approval-store.js');
    const { writeMemberProfile } = await import('../organization/member-registry.js');
    const brokerMission = 'MSN-ONTOLOGY-BROKER-FIXTURE';
    const brokerDir = path.join(root, 'active/missions/public', brokerMission);
    io.safeMkdir(brokerDir, { recursive: true });
    io.safeWriteFile(
      path.join(brokerDir, 'mission-state.json'),
      JSON.stringify({
        mission_id: brokerMission,
        tier: 'public',
        status: 'active',
        execution_mode: 'local',
        priority: 1,
        org_role: 'worker',
        confidence_score: 1,
        git: { branch: 'fixture', start_commit: 'a', latest_commit: 'a', checkpoints: [] },
        history: [],
        cross_tenant_brokerage: {
          source_tenants: [tenant, otherTenant],
          purpose: 'ontology-alignment',
          approved_by: 'user:broker-fixture',
          approved_at: new Date(Date.now() - 60_000).toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      })
    );
    const input = {
      left: { tenant, concept: tenant + ':invoice' },
      right: { tenant: otherTenant, concept: otherTenant + ':invoice' },
      relation: 'exactMatch',
    };
    const requester = { requestedBy: 'agent:fixture' };
    const tenantScopes = [{ tenant }, { tenant: otherTenant, mission: 'MSN-ONTOLOGY-NEIGHBOR' }];
    const reviews = tenantScopes.map((scope) =>
      run(() => evaluation.requestOntologyAlignment(input, requester), scope)
    );
    const approve = (index: number) =>
      run(() => {
        const scope = tenantScopes[index];
        const member = 'mapping-reviewer-' + index;
        authority.withExecutionContext('sovereign_concierge', () =>
          writeMemberProfile({
            member_id: member,
            display_name: member,
            status: 'active',
            memberships: [{ tenant_slug: scope.tenant, role: 'approver' }],
            access_registrations: [],
            created_at: '2026-10-20T00:00:00.000Z',
            updated_at: '2026-10-20T00:00:00.000Z',
          })
        );
        const [channel, requestId] = reviews[index].ref.split(':');
        const record = loadApprovalRequest(channel, requestId)!;
        decideApprovalRequest('infrastructure_sentinel', {
          channel,
          requestId,
          decision: 'approved',
          decidedBy: 'user:' + member,
          decidedByType: 'human',
          authenticated: true,
          authMethod: 'surface_session',
          deciderIdentitySource: 'server_resolved',
          presentedDigest: computeApprovalPresentedDigest(record),
        });
      }, tenantScopes[index]);
    const broker = (proposal: unknown = input) => {
      vi.stubEnv('MISSION_ID', brokerMission);
      vi.stubEnv('KYBERION_TIER', 'public');
      const envelope = scopes.mintScopeEnvelope({
        env: { ...process.env, KYBERION_TENANT: undefined },
        policy: { purpose: 'ontology-alignment' },
      });
      try {
        return scopes.withScopeEnvelope(envelope, () =>
          evaluation.brokerOntologyAlignment(
            proposal,
            reviews.map(({ ref }) => ref)
          )
        );
      } finally {
        vi.stubEnv('MISSION_ID', undefined);
        vi.stubEnv('KYBERION_TIER', 'confidential');
      }
    };
    expect(() =>
      run(() =>
        evaluation.brokerOntologyAlignment(
          input,
          reviews.map(({ ref }) => ref)
        )
      )
    ).toThrow('[ONTOLOGY_BROKER]');
    approve(0);
    expect(() => broker()).toThrow('[ONTOLOGY_ALIGNMENT]');
    approve(1);
    expect(() => broker({ ...input, relation: 'closeMatch' })).toThrow('[ONTOLOGY_ALIGNMENT]');
    const mapping = broker();
    expect(mapping).toEqual({
      status: 'ratified',
      ...evaluation.describeOntologyAlignment(input),
      auditId: expect.any(String),
    });
    const { auditChain } = await import('../governance/audit-chain.js');
    const audit = authority.withExecutionContext('infrastructure_sentinel', () =>
      auditChain.loadAll().find(({ id }) => id === mapping.auditId)
    );
    expect(audit).toMatchObject({
      action: 'ontology.alignment.broker',
      correlationId: mapping.digest,
    });
    expect(JSON.stringify(audit)).not.toContain(input.left.concept);
    const statePath = path.join(brokerDir, 'mission-state.json');
    io.safeWriteFile(
      statePath,
      JSON.stringify({ ...io.loadJson<object>(statePath), status: 'paused' })
    );
    expect(() => broker()).toThrow('[ONTOLOGY_BROKER]');
  });
});
