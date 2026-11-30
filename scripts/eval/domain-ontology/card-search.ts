import { deepStrictEqual } from 'node:assert';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { withExecutionContextAsync } from '@agent/core/authority';
import {
  buildScopedIndex,
  KnowledgeHintIndex,
  queryKnowledge,
  queryKnowledgeByConcept,
  writeLinkedCardFrontmatter,
} from '@agent/core/knowledge';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';

const questions = [
  {
    phrase: 'PO approval workflow',
    id: 'approval-request',
    file: 'purchasing-rules',
    title: 'Spending authorization manual',
  },
  {
    phrase: 'decision version evidence',
    id: 'decision-record',
    file: 'choice-register',
    title: 'Policy amendments register',
  },
  {
    phrase: 'execution span inspection',
    id: 'execution-trace',
    file: 'telemetry-guide',
    title: 'Service observability handbook',
  },
  {
    phrase: 'project handover deliverable',
    id: 'deliverable',
    file: 'delivery-rules',
    title: 'Acceptance checklist',
  },
];

export async function measureKnowledgeCardSearch() {
  const dir = pathResolver.sharedTmp('ontology-card-search-' + randomUUID());
  const tenant = 'ontology-search-fixture';
  const scopeContext = { tier: 'public' } as const;
  const knowledge = path.join(dir, 'knowledge');
  const writeCard = (directory: string, file: string, title: string, id?: string) => {
    const full = path.join(knowledge, directory);
    safeMkdir(full, { recursive: true });
    const frontmatter = writeLinkedCardFrontmatter({
      title,
      tags: ['fixture'],
      importance: 5,
      last_updated: '2026-12-01',
      kind: 'governance',
      authority: 'policy',
      scope: 'global',
      ...(id ? { about: [{ kind: 'product', id }] } : {}),
    });
    const additionalBody =
      file === 'lexical-decoy' ? '\n' + 'Additional background. '.repeat(160) : '';
    safeWriteFile(
      path.join(full, file + '.md'),
      frontmatter + '\n\n' + title + ' reference.\n' + additionalBody
    );
  };
  try {
    for (const item of questions) {
      writeCard('public/governance', item.file, item.title, item.id);
    }
    writeCard('public/governance', 'lexical-decoy', 'PO approval workflow', undefined);
    const options = { maxResults: 3, scopeContext };
    return await withExecutionContextAsync(
      'knowledge_steward',
      async () => {
        const before = await buildScopedIndex(
          { tiers: ['public'], domains: ['governance'] },
          knowledge,
          { hydrateEmbeddings: false }
        );
        const directIndex = await buildScopedIndex(
          { tiers: ['public'], domains: ['governance'] },
          knowledge,
          { linkedCardsOnly: true }
        );
        deepStrictEqual(directIndex.hints.length, questions.length);
        if (!before.hints.some((hint) => hint.chunkIndex !== undefined))
          throw new Error('Expected the lexical index to contain body chunks');
        writeCard(
          'confidential/' + tenant + '/governance',
          'hidden-approval',
          'PO approval workflow',
          'approval-request'
        );
        const after = await buildScopedIndex(
          {
            tiers: ['public', 'confidential'],
            domains: ['governance'],
            scopeContext: { tier: 'confidential', tenant_slug: tenant },
          },
          knowledge,
          { linkedCardsOnly: true }
        );
        if (!after.hints.some(({ source }) => source.includes('hidden-approval.md')))
          throw new Error('The hidden card was not indexed in the fixture');
        const results = questions.map(({ phrase, id, file }) => {
          const expected = 'public/governance/' + file + '.md';
          const subject = { kind: 'product' as const, id };
          const lexical = queryKnowledge(before, phrase, options).map(({ source }) => source);
          const linked = queryKnowledgeByConcept(before, subject, options).map(
            ({ source }) => source
          );
          deepStrictEqual(
            queryKnowledgeByConcept(directIndex, subject, options).map(({ source }) => source),
            linked
          );
          const guarded = queryKnowledgeByConcept(after, subject, options).map(
            ({ source }) => source
          );
          deepStrictEqual(guarded, linked);
          if (!linked.includes(expected)) throw new Error('Concept lookup missed ' + id);
          return { phrase, id, expected, lexical, linked };
        });
        const concept = { kind: 'product' as const, id: 'approval-request' };
        const projectB = {
          tier: 'confidential' as const,
          tenant_slug: tenant,
          organization_id: 'org-fixture',
          project_id: 'project-b',
        };
        writeCard(
          'confidential/' + tenant + '/organizations/org-fixture/projects/project-b/governance',
          'sibling',
          'Sibling approval',
          concept.id
        );
        const projectIndex = await buildScopedIndex(
          { tiers: ['confidential'], domains: ['governance'], scopeContext: projectB },
          knowledge,
          { linkedCardsOnly: true }
        );
        if (
          !queryKnowledgeByConcept(projectIndex, concept, { scopeContext: projectB }).some(
            ({ source }) => source.endsWith('/sibling.md')
          )
        )
          throw new Error('Expected sibling control result');
        deepStrictEqual(
          queryKnowledgeByConcept(projectIndex, concept, {
            scopeContext: { ...projectB, project_id: 'project-a' },
          }),
          []
        );

        const projectA = { ...projectB, project_id: 'project-a' };
        const indexA = await buildScopedIndex(
          { tiers: ['confidential'], domains: ['governance'], scopeContext: projectA },
          knowledge,
          { linkedCardsOnly: true }
        );
        const projectABefore = queryKnowledgeByConcept(indexA, concept, { scopeContext: projectA });
        indexA.hints.push(
          ...projectIndex.hints.filter(({ source }) => source.endsWith('/sibling.md'))
        );
        deepStrictEqual(
          queryKnowledgeByConcept(indexA, concept, { scopeContext: projectA }),
          projectABefore
        );

        projectB.project_id = 'project-a';
        deepStrictEqual(
          queryKnowledgeByConcept(projectIndex, concept, { scopeContext: projectB }),
          []
        );
        const rebound = new KnowledgeHintIndex(projectIndex.hints, {
          tiers: ['confidential'],
          scopeContext: projectB,
        });
        deepStrictEqual(queryKnowledgeByConcept(rebound, concept, { scopeContext: projectB }), []);

        writeCard('public/governance', questions[0].file, questions[0].title);
        deepStrictEqual(queryKnowledgeByConcept(before, concept, options), []);
        safeRmSync(path.join(knowledge, 'public/governance', questions[1].file + '.md'), {
          force: true,
        });
        deepStrictEqual(
          queryKnowledgeByConcept(before, { kind: 'product', id: questions[1].id }, options),
          []
        );
        return {
          examples: results.length,
          lexicalIndexHints: before.hints.length,
          directIndexHints: directIndex.hints.length,
          lexicalTop3: results.filter(({ lexical, expected }) => lexical.includes(expected)).length,
          conceptTop3: results.filter(({ linked, expected }) => linked.includes(expected)).length,
          unchangedWithHiddenCard: results.length,
          results,
        };
      },
      'ecosystem_architect',
      tenant
    );
  } finally {
    safeRmSync(dir, { recursive: true, force: true });
  }
}

/** Compare the two existing retrieval paths on public product cards shipped with Kyberion. */
export async function measurePublicProductCardSearch() {
  const cases = [
    {
      phrase: '社内で使われている未登録の外部サービスを洗い出すには',
      id: 'asset',
      expected: 'public/procedures/system/external-asset-inventory.md',
    },
    {
      phrase: '設計と試験の実施結果を検収用にまとめるには',
      id: 'evidence',
      expected: 'public/procedures/service/deliver-design-spec-and-test-pack.md',
    },
    {
      phrase: '端末を切り替えても同じ画面の状態を引き継ぐには',
      id: 'surface',
      expected: 'public/procedures/system/cross-device-handoff-operations.md',
    },
  ];
  return withExecutionContextAsync('knowledge_steward', async () => {
    const scope = { tiers: ['public' as const] };
    const options = { maxResults: 3, scopeContext: { tier: 'public' as const } };
    const lexical = await buildScopedIndex(scope, undefined, { hydrateEmbeddings: false });
    const linked = await buildScopedIndex(scope, undefined, { linkedCardsOnly: true });
    const rank = (sources: string[], expected: string) => {
      const index = sources.indexOf(expected);
      return index < 0 ? null : index + 1;
    };
    const results = cases.map(({ phrase, id, expected }) => ({
      phrase,
      id,
      expected,
      lexicalRank: rank(
        queryKnowledge(lexical, phrase, options).map(({ source }) => source),
        expected
      ),
      conceptRank: rank(
        queryKnowledgeByConcept(linked, { kind: 'product', id }, options).map(
          ({ source }) => source
        ),
        expected
      ),
    }));
    return {
      corpus: 'repository-public-knowledge' as const,
      cases: results.length,
      lexicalTop3: results.filter(({ lexicalRank }) => lexicalRank !== null).length,
      conceptTop3: results.filter(({ conceptRank }) => conceptRank !== null).length,
      results,
    };
  });
}
