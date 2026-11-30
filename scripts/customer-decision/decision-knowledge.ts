import { agendaContentHash, listAgendas } from '@agent/core/customer-decision';
import { isValidCaseId, readLedger } from '@agent/core/decision-ledger';
import { openDecisionKnowledge, type DecisionKnowledgeFragment } from '@agent/core/knowledge';
import { currentScope } from '@agent/core/scope-context';
import { ScriptExitError } from '../lib/harness.js';
import { asLedgerWriter, requireOpt, tenantOf, usageError } from './common.js';

/** Project a proof-bound decision from the existing case ledger and its owning agenda store. */
export function runDecisionKnowledge(opts: Record<string, string>) {
  const scope = currentScope();
  const tenant = scope.tenant_slug;
  if (scope.tier !== 'confidential' || !tenant || !scope.mission_id)
    throw new ScriptExitError(
      2,
      'Decision evidence requires a confidential mission. Check pnpm scope show.'
    );
  if (opts.dir !== undefined || (opts.tenant && opts.tenant !== tenant))
    throw usageError('Use the tenant from the active scope and omit --dir');
  tenantOf({ tenant });
  const caseId = requireOpt(opts, 'case');
  if (!isValidCaseId(caseId)) throw usageError('--case must be a case id');
  if (opts.decision && (opts.item || opts.key))
    throw usageError('Use --decision for history or --item and --key for the current decision');
  const query = opts.decision
    ? { kind: 'history' as const, caseId, decisionId: opts.decision }
    : {
        kind: 'current' as const,
        caseId,
        item: requireOpt(opts, 'item'),
        key: requireOpt(opts, 'key'),
      };
  const location = { tenantSlug: tenant, caseId };
  const { decisions, agendas } = asLedgerWriter(tenant, () => ({
    decisions: readLedger(location),
    agendas: listAgendas(location),
  }));
  const fragments: DecisionKnowledgeFragment[] = [];
  for (const record of decisions) {
    const sourceRef = 'decision:' + caseId + '/' + record.id;
    fragments.push({
      fragment_id: sourceRef,
      source_ref: sourceRef,
      source_tier: 'confidential',
      tenant_slug: tenant,
      content: { kind: 'decision', record },
    });
  }
  for (const agenda of agendas) {
    if (agenda.tenant_slug !== tenant || agenda.case_id !== caseId) continue;
    const sourceRef = 'agenda:' + agenda.agenda_id;
    fragments.push({
      fragment_id: sourceRef,
      source_ref: sourceRef,
      source_tier: 'confidential',
      tenant_slug: tenant,
      project_id: agenda.project_id,
      content: { kind: 'evidence', version: agendaContentHash(agenda) },
    });
  }
  const graph = openDecisionKnowledge(
    {
      ...scope,
      mission_id: scope.mission_id,
      read_tiers: ['confidential'],
      write_tier: 'confidential',
      purpose: 'decision-history',
    },
    fragments
  );
  const answer = graph.answer(query);
  return answer ? { status: 'found' as const, answer } : { status: 'unavailable' as const };
}
