import { createLogger } from '@agent/core/logger';
import { measureDecisionKnowledge } from './decisions.js';
import { measureProcurementPilot } from './procurement.js';

const report = measureProcurementPilot();
createLogger('domain-ontology-eval').info(
  JSON.stringify({ procurement: report, decisions: measureDecisionKnowledge() }, null, 2)
);
if (
  !report.results.some((result) => result.lexicalSource) ||
  report.results.some((result) => !result.ontologyExact || !result.scopeInvariant)
) {
  process.exitCode = 1;
}
