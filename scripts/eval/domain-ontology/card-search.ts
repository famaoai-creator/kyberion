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
    safeWriteFile(path.join(full, file + '.md'), frontmatter + '\n\n' + title + ' reference.\n');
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
          { hydrateEmbeddings: false }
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
          { hydrateEmbeddings: false }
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
          { hydrateEmbeddings: false }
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
