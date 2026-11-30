import { evaluateProcurementCandidate } from './candidate.js';
import { ontologyCandidateJsonSchema } from '@agent/core/knowledge';
import { createLogger } from '@agent/core/logger';
import { measureDecisionKnowledge } from './decisions.js';
import { measureProcurementPilot } from './procurement.js';

const logger = createLogger('domain-ontology-eval');
if (process.argv.includes('--candidate-schema')) {
  process.stdout.write(JSON.stringify(ontologyCandidateJsonSchema(), null, 2) + '\n');
} else {
  run();
}

function run() {
  const report = measureProcurementPilot();
  const candidate = evaluateProcurementCandidate();
  logger.info(
    JSON.stringify(
      { procurement: report, decisions: measureDecisionKnowledge(), candidate },
      null,
      2
    )
  );
  if (
    candidate.questions.some(({ passed }) => !passed) ||
    candidate.diagnostics.length > 0 ||
    candidate.unresolvedAssertions.length > 0 ||
    !report.results.some((result) => result.lexicalSource) ||
    report.results.some((result) => !result.ontologyExact || !result.scopeInvariant)
  ) {
    process.exitCode = 1;
  }
}
