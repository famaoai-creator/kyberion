import { measureKnowledgeCardSearch } from './card-search.js';
import { evaluateProcurementCandidate } from './candidate.js';
import { ontologyCandidateJsonSchema } from '@agent/core/knowledge';
import { createStandardYargs } from '@agent/core/cli-utils';
import { createLogger } from '@agent/core/logger';
import { defineScript, isDirectScript, stripSharedScriptFlags } from '../../lib/harness.js';
import { measureDecisionKnowledge } from './decisions.js';
import { measureProcurementPilot } from './procurement.js';

const logger = createLogger('domain-ontology-eval');

async function run(): Promise<void> {
  const report = measureProcurementPilot();
  const candidate = evaluateProcurementCandidate();
  const cardSearch = await measureKnowledgeCardSearch();
  logger.info(
    JSON.stringify(
      { procurement: report, decisions: measureDecisionKnowledge(), candidate, cardSearch },
      null,
      2
    )
  );
  if (
    candidate.questions.some(({ passed }) => !passed) ||
    candidate.diagnostics.length > 0 ||
    candidate.unresolvedAssertions.length > 0 ||
    !report.results.some((result) => result.lexicalSource) ||
    report.results.some((result) => !result.ontologyExact || !result.scopeInvariant) ||
    cardSearch.conceptTop3 !== cardSearch.examples ||
    cardSearch.unchangedWithHiddenCard !== cardSearch.examples
  ) {
    process.exitCode = 1;
  }
}

export const runDomainOntologyEval = defineScript({
  name: 'eval:domain-ontology',
  flags: [],
  async run({ argv }) {
    const options = await createStandardYargs([
      'node',
      'domain-ontology-eval',
      ...stripSharedScriptFlags(argv),
    ])
      .option('candidate-schema', {
        type: 'boolean',
        default: false,
        describe: 'Print the ontology candidate JSON Schema and exit',
      })
      .parseSync();
    if (options['candidate-schema']) {
      process.stdout.write(JSON.stringify(ontologyCandidateJsonSchema(), null, 2) + '\n');
      return;
    }
    await run();
  },
});

if (isDirectScript(import.meta.url, 'run.ts') || isDirectScript(import.meta.url, 'run.js'))
  void runDomainOntologyEval();
