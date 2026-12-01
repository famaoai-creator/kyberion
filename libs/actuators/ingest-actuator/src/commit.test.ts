// DA-05 acceptance (1): nothing lands in knowledge/confidential/ without the
// ingest ceremony — ingest:commit is the only ingest op that writes there,
// its path guard rejects escapes, and the security-policy grant is scoped to
// the ingest_commit role alone. Acceptance (3): a full
// parse → dedup → normalize → commit re-ingest with changed content becomes
// a SUPERSEDE (same target_path, version 2, supersedes ref, dedup registry
// consistent). Hermetic: tenant profile + ledger + landing root live under a
// fixture rootDir in active/shared/tmp via the path_options seam.
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assetLineage, deriveAssetId, readAssetLedger } from '@agent/core/ingest-asset-ledger';
import { openDomainOntology, readKnowledgeCardConceptLinks } from '@agent/core/knowledge';
import { pathResolver } from '@agent/core/path-resolver';
import {
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import { withStoreGrant } from '@agent/core/authority';
import { validateWritePermission } from '@agent/core/tier-guard';
import { commitIngest, INGEST_COMMIT_ROLE } from './commit.js';
import { dedupContent } from './dedup.js';
import { handleAction } from './index.js';
import { normalizeCard, type CardOverrides, type NormalizeCardResult } from './normalize-card.js';
import { INGEST_ACTUATOR_APPLY_OPS } from './op-catalog.js';
import { parseDocument } from './parse-document.js';

const EMPTY_ENV = {} as NodeJS.ProcessEnv;
const NOW = '2026-07-28T09:00:00.000Z';
const IDENTITY_ENV_KEYS = [
  'KYBERION_BASE_ROLE',
  'MISSION_ROLE',
  'SYSTEM_ROLE',
  'KYBERION_SUDO',
  'KYBERION_SUDO_SCOPE',
  'KYBERION_TENANT',
  'MISSION_ID',
] as const;

let fixtureRoot = '';
let options: { rootDir: string; env: NodeJS.ProcessEnv };
let registryPath = '';
const savedEnv: Record<string, string | undefined> = {};

function normalizedCard(
  markdown: string,
  relativePath = 'reports/q1.md',
  overrides: CardOverrides = {}
): NormalizeCardResult {
  return normalizeCard({
    ir: {
      title: 'Ingest Commit Card',
      text_markdown: markdown,
      meta: {
        source_system: 'confluence',
        source_id: 'PAGE-1',
        source_url: 'https://confluence.example.com/PAGE-1',
        retrieved_at: '2026-07-20T00:00:00.000Z',
        format: 'markdown',
        content_sha256: 'a'.repeat(64),
        char_count: markdown.length,
      },
    },
    target: { tenant_slug: 'acme-corp', relative_path: relativePath },
    card: { kind: 'reference', ...overrides },
    now: NOW,
    path_options: options,
  });
}

beforeAll(() => {
  fixtureRoot = path.join(
    pathResolver.rootDir(),
    'active',
    'shared',
    'tmp',
    `ingest-commit-da05-${randomUUID()}`
  );
  options = { rootDir: fixtureRoot, env: EMPTY_ENV };
  registryPath = path.join(fixtureRoot, 'content-hash-registry.jsonl');
  const tenantDir = path.join(fixtureRoot, 'knowledge', 'personal', 'tenants');
  safeMkdir(tenantDir, { recursive: true });
  for (const slug of ['acme-corp', 'other-co']) {
    safeWriteFile(
      path.join(tenantDir, `${slug}.json`),
      JSON.stringify(
        { tenant_slug: slug, display_name: slug, status: 'active', assigned_role: 'owner' },
        null,
        2
      )
    );
  }
});

afterAll(() => {
  if (fixtureRoot) safeRmSync(fixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  for (const key of IDENTITY_ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
  delete process.env.KYBERION_TENANT;
  delete process.env.KYBERION_SUDO;
});

afterEach(() => {
  for (const key of IDENTITY_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('ingest:commit fail-closed path guard (DA-05 acceptance 1)', () => {
  it('rejects target paths outside the tenant knowledge root', async () => {
    const card = normalizedCard('# Card\n\nBody.');
    for (const escape of [
      'knowledge/confidential/other-co/reports/q1.md', // another tenant
      'knowledge/confidential/acme-corp/../other-co/q1.md', // .. escape
      '/etc/passwd', // absolute
      'knowledge/public/q1.md', // public tier — needs a steward approval (DA-06)
      'active/shared/tmp/q1.md', // outside knowledge/
    ]) {
      await expect(
        commitIngest({
          tenant_slug: 'acme-corp',
          normalized: { ...card, target_path: escape },
          now: NOW,
          path_options: options,
        })
      ).rejects.toThrow(
        /outside the tenant knowledge root|must be repo-relative|must not contain|requires steward_approval_id/
      );
    }
    // Nothing was written by the rejected attempts.
    expect(await readAssetLedger('acme-corp', options)).toHaveLength(0);
  });

  it('refuses an unregistered tenant (resolveTenant fail-closed)', async () => {
    const card = normalizedCard('# Card\n\nBody.');
    await expect(
      commitIngest({
        tenant_slug: 'ghost-co',
        normalized: { ...card, target_path: 'knowledge/confidential/ghost-co/q1.md' },
        now: NOW,
        path_options: options,
      })
    ).rejects.toThrow(/has no profile/);
  });

  it('rejects a tenant landing path that traverses a symlinked directory', async () => {
    const tenantRoot = path.join(fixtureRoot, 'knowledge/confidential/acme-corp');
    const linkedReports = path.join(tenantRoot, 'reports');
    const target = path.join(fixtureRoot, 'external-landing-target');
    safeMkdir(tenantRoot, { recursive: true });
    safeMkdir(target, { recursive: true });
    safeSymlinkSync(target, linkedReports, 'dir');

    try {
      const card = normalizedCard('# Card\n\nBody.');
      await expect(
        commitIngest({
          tenant_slug: 'acme-corp',
          normalized: card,
          now: NOW,
          path_options: options,
        })
      ).rejects.toThrow('[RESOURCE_PATH_SYMLINK]');
    } finally {
      safeRmSync(linkedReports, { force: true });
      safeRmSync(target, { recursive: true, force: true });
    }
  });

  it('refuses anonymous ingests (no ingested_by and no identity context)', async () => {
    for (const key of ['KYBERION_BASE_ROLE', 'MISSION_ROLE'] as const) delete process.env[key];
    const card = normalizedCard('# Card\n\nBody.');
    await expect(
      commitIngest({ tenant_slug: 'acme-corp', normalized: card, now: NOW, path_options: options })
    ).rejects.toThrow(/ingested_by is required/);
  });

  it('commit is the only writer: every other apply op lands files through commitIngest', () => {
    expect([...INGEST_ACTUATOR_APPLY_OPS]).toEqual(['commit', 'meeting_digest']);
    // meeting_digest composes the ceremony — it must never write directly.
    const source = safeReadFile(
      pathResolver.rootResolve('libs/actuators/ingest-actuator/src/meeting-digest.ts'),
      {
        encoding: 'utf8',
      }
    ) as string;
    expect(source).toContain('commitIngest(');
    expect(source).not.toMatch(
      /\bsafe(?:WriteFile|AppendFile|Mkdir|RmSync)\b|withExecutionContext\(/
    );
  });
});

describe('ingest_commit security-policy grant scoping (DA-05 acceptance 1)', () => {
  it('is granted knowledge/confidential/ and the public ingest subtree only, no broader scope', () => {
    const policy = JSON.parse(
      safeReadFile(pathResolver.knowledge('product/governance/security-policy.json'), {
        encoding: 'utf8',
      }) as string
    );
    // DA-06: the public grant is the narrow knowledge/public/ingest/ subtree
    // (steward-approved landings only) — never knowledge/public/ wholesale. The
    // ceremony's I/O runs under the declared tenant-bound store grant, not a role.
    expect(policy.authority_role_permissions.ingest_commit).toBeUndefined();
    const grant = policy.store_grants[INGEST_COMMIT_ROLE];
    expect(grant.allow_write).toEqual([
      'knowledge/confidential/${KYBERION_TENANT}/',
      'knowledge/public/ingest/',
    ]);
  });

  it('knowledge/confidential/ writes are denied without the grant and allowed inside it', () => {
    delete process.env.KYBERION_BASE_ROLE;
    process.env.MISSION_ROLE = 'unit_test_ingest_denied';
    const target = pathResolver.knowledge('confidential/acme-corp/reports/q1.md');
    expect(validateWritePermission(target).allowed).toBe(false);
    const inGrant = <T>(fn: () => T): T =>
      withStoreGrant(INGEST_COMMIT_ROLE, fn, { tenantSlug: 'acme-corp' });
    expect(inGrant(() => validateWritePermission(target)).allowed).toBe(true);
    // The grant does not leak outside knowledge/confidential/.
    const outside = inGrant(() =>
      validateWritePermission(pathResolver.knowledge('product/governance/anything.md'))
    );
    expect(outside.allowed).toBe(false);
    // …and never another tenant's subtree.
    const otherTenant = inGrant(() =>
      validateWritePermission(pathResolver.knowledge('confidential/other-corp/reports/q1.md'))
    );
    expect(otherTenant.allowed).toBe(false);
  });
});

describe('ingest:commit ceremony + supersede E2E (DA-05 acceptance 3)', () => {
  const assetId = deriveAssetId('confluence', 'PAGE-1');

  async function ingestOnce(markdown: string, now: string) {
    const ir = await parseDocument({
      content_text: markdown,
      format: 'markdown',
      source_meta: {
        source_system: 'confluence',
        source_id: 'PAGE-1',
        retrieved_at: now,
      },
    });
    const normalized = normalizeCard({
      ir,
      target: { tenant_slug: 'acme-corp', relative_path: 'reports/q1.md' },
      card: { kind: 'reference' },
      now,
      path_options: options,
    });
    const dedup = dedupContent({
      content_sha256: ir.meta.content_sha256,
      source_system: 'confluence',
      source_id: 'PAGE-1',
      registry_path: registryPath,
      target_path: normalized.target_path,
      now,
    });
    const result = await commitIngest({
      tenant_slug: 'acme-corp',
      normalized,
      dedup_result: dedup,
      source_meta: { ...ir.meta },
      transform_chain: ['parse_document:markdown', 'normalize_card'],
      now,
      path_options: options,
    });
    return { ir, normalized, dedup, result };
  }

  it('fresh ingest lands the card and appends the version-1 ledger record', async () => {
    const { result } = await ingestOnce('# Ingest Commit Card\n\nVersion one body.', NOW);
    expect(result.committed).toBe(true);
    expect(result.asset).toMatchObject({
      asset_id: assetId,
      source_system: 'confluence',
      source_id: 'PAGE-1',
      version: 1,
      status: 'active',
      ingested_by: 'ecosystem_architect',
      visible_to: ['acme-corp'],
      transform_chain: ['parse_document:markdown', 'normalize_card'],
      target_path: 'knowledge/confidential/acme-corp/reports/q1.md',
    });
    expect(result.asset?.supersedes).toBeUndefined();
    expect(result.provenance_ref).toBe(`asset:${assetId}@v1`);
    const landed = path.join(fixtureRoot, 'knowledge/confidential/acme-corp/reports/q1.md');
    expect(safeExistsSync(landed)).toBe(true);
    const landedCard = String(safeReadFile(landed, { encoding: 'utf8' }));
    expect(landedCard).toContain('Version one body.');
    expect(result.asset?.card_sha256).toBe(createHash('sha256').update(landedCard).digest('hex'));
  });

  it('exact re-ingest is a duplicate: no write, no new ledger record', async () => {
    const { result, dedup } = await ingestOnce('# Ingest Commit Card\n\nVersion one body.', NOW);
    expect(dedup.duplicate).toBe(true);
    expect(result).toMatchObject({ committed: false, reason: 'duplicate' });
    expect(await readAssetLedger('acme-corp', options)).toHaveLength(1);
  });

  it('changed content for the same source becomes a SUPERSEDE: same target_path, version 2', async () => {
    const { result, dedup } = await ingestOnce(
      '# Ingest Commit Card\n\nVersion TWO body — source updated.',
      '2026-07-29T09:00:00.000Z'
    );
    // dedup saw the same source with a different hash.
    expect(dedup.duplicate).toBe(false);
    expect(dedup.supersedes_candidate).toBeDefined();
    expect(result.committed).toBe(true);
    expect(result.asset).toMatchObject({
      asset_id: assetId,
      version: 2,
      supersedes: `${assetId}@v1`,
      status: 'active',
      target_path: 'knowledge/confidential/acme-corp/reports/q1.md',
    });
    // The card was OVERWRITTEN at the same path, not landed as a new file.
    const landed = path.join(fixtureRoot, 'knowledge/confidential/acme-corp/reports/q1.md');
    expect(String(safeReadFile(landed, { encoding: 'utf8' }))).toContain('Version TWO body');
    // Lineage resolves: v1 superseded, v2 active.
    const lineage = await assetLineage('acme-corp', assetId, options);
    expect(lineage.map((record) => record.status)).toEqual(['superseded', 'active']);
    // Dedup registry stayed consistent: one line per distinct content hash.
    const registryLines = String(safeReadFile(registryPath, { encoding: 'utf8' }))
      .split('\n')
      .filter(Boolean);
    expect(registryLines).toHaveLength(2);
    const hashes = registryLines.map((line) => JSON.parse(line).content_sha256);
    expect(new Set(hashes).size).toBe(2);
  });

  it('handleAction dispatches commit and staleness_report', async () => {
    const staleCtx = await handleAction({
      action: 'staleness_report',
      params: {
        tenant_slug: 'acme-corp',
        current_sources: [
          { source_system: 'confluence', source_id: 'PAGE-1', content_sha256: 'f'.repeat(64) },
        ],
        path_options: options,
      },
    });
    const report = staleCtx.staleness as {
      assets: unknown[];
      stale: Array<{ asset_id: string; version: number; reason: string }>;
    };
    expect(report.assets).toHaveLength(1);
    expect(report.stale).toHaveLength(1);
    expect(report.stale[0]).toMatchObject({
      asset_id: assetId,
      version: 2,
      reason: 'content_hash_mismatch',
    });

    const card = normalizedCard('# Dispatch\n\nDispatch body.', 'reports/dispatch.md');
    const commitCtx = await handleAction({
      action: 'commit',
      params: {
        tenant_slug: 'acme-corp',
        normalized: card,
        source_meta: {
          source_system: 'confluence',
          source_id: 'PAGE-2',
          content_sha256: 'b'.repeat(64),
        },
        now: NOW,
        path_options: options,
      },
    });
    expect((commitCtx.commit as { committed: boolean }).committed).toBe(true);
  });
  it('round trips typed subjects and source-bound relation candidates through the native commit', async () => {
    const about = [{ kind: 'product', id: 'approval-request' }];
    const relations = [
      {
        subject: { kind: 'record', concept: about[0], recordRef: 'request-42' },
        predicate: { kind: 'product', id: 'evidence' },
        object: { kind: 'concept', concept: { kind: 'product', id: 'decision-record' } },
        source_revision: 'a'.repeat(64),
      },
    ];
    const normalized = normalizedCard('Policy evidence.', 'reports/ontology.md', {
      about,
      relations,
      source_id: 'ONTOLOGY-1',
    });
    expect(normalized.frontmatter).toMatchObject({ kind: 'reference', about, relations });
    const result = await commitIngest({
      tenant_slug: 'acme-corp',
      normalized,
      now: NOW,
      path_options: options,
    });
    expect(result.committed).toBe(true);
    expect(
      readKnowledgeCardConceptLinks(
        String(safeReadFile(path.join(fixtureRoot, normalized.target_path)))
      )
    ).toEqual({ about, relations });
  });

  it('rejects missing references and a metadata/card mismatch before writing', async () => {
    const about = [{ kind: 'product', id: 'approval-request' }];
    const normalize = (id: string) =>
      normalizedCard('Policy evidence.', 'reports/ontology-rejected.md', {
        about: [{ kind: 'product', id }],
      });
    const commit = (normalized: NormalizeCardResult) =>
      commitIngest({
        tenant_slug: 'acme-corp',
        normalized,
        now: NOW,
        path_options: options,
      });
    await expect(commit(normalize('unknown-fixture-concept'))).rejects.toThrow(
      'reference is unavailable'
    );
    const valid = normalize(about[0].id);
    await expect(
      commit({ ...valid, frontmatter: { ...valid.frontmatter, about: [] } })
    ).rejects.toThrow('differs from the content');
    expect(safeExistsSync(path.join(fixtureRoot, valid.target_path))).toBe(false);
  });

  it('refuses PII encoded in a YAML relationship reference', async () => {
    const ref = { kind: 'product', id: 'approval-request' };
    const phone = '090-1234-5678';
    const normalized = normalizedCard('Evidence.', 'reports/ontology-pii.md', {
      relations: [
        {
          subject: { kind: 'record', concept: ref, recordRef: phone },
          predicate: { kind: 'product', id: 'evidence' },
          object: { kind: 'concept', concept: ref },
          source_revision: 'a'.repeat(64),
        },
      ],
    });
    const encoded = [...phone]
      .map((char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
      .join('');
    const card_markdown = normalized.card_markdown.replace(
      /^([ \t]*recordRef:).*$/mu,
      '$1 "' + encoded + '"'
    );
    expect(card_markdown).not.toContain(phone);
    await expect(
      commitIngest({
        tenant_slug: 'acme-corp',
        normalized: { ...normalized, card_markdown },
        now: NOW,
        path_options: options,
      })
    ).rejects.toThrow('metadata contains values that require PII');
  });

  it('requires tenant-wide owner vocabulary for tenant concept links', async () => {
    const ref = { kind: 'tenant', id: 'acme-corp:purchasing' } as const;
    const normalized = normalizedCard('Policy evidence.', 'reports/tenant-ontology.md', {
      about: [ref],
      source_id: 'ONTOLOGY-2',
    });
    const input = { tenant_slug: 'acme-corp', normalized, now: NOW, path_options: options };
    const scope = {
      tenant_slug: 'acme-corp',
      mission_id: 'ontology-fixture',
      purpose: 'ingest-fixture',
      read_tiers: ['public', 'confidential'] as Array<'public' | 'confidential'>,
      write_tier: 'confidential' as const,
    };
    const term = {
      fragment_id: ref.id,
      source_ref: 'vocabulary:purchasing',
      source_tier: 'confidential' as const,
      tenant_slug: scope.tenant_slug,
      content: { kind: 'concept' as const, id: ref.id, label: 'Purchasing' },
    };
    await expect(commitIngest(input)).rejects.toThrow('reference is unavailable');
    await expect(
      commitIngest(input, {
        scope,
        graph: openDomainOntology(scope, [{ ...term, mission_id: scope.mission_id }]),
      })
    ).rejects.toThrow('reference is unavailable');
    const result = await commitIngest(input, { scope, graph: openDomainOntology(scope, [term]) });
    expect(result.committed).toBe(true);
  });
});
