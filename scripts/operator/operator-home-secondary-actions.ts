import { verifiedPersonalFeedbackScope } from '../lib/personal-feedback-scope.js';
import {
  ingestAudioIntoDealRequirements,
  readDealRequirementsCapture,
} from '@agent/core/customer-conversation-modes';
import { listCustomerChannelBindings } from '@agent/core/customer-channel-binding';
import { listDeals, type QuoteLineRequest } from '@agent/core/deal-store';
import {
  draftContractForDeal,
  generateQuoteForDeal,
  handoffWonDealToSdlc,
  recordContractReview,
} from '@agent/core/deal-documents';
import {
  submitExecutionFeedback,
  listExecutionFeedbackCandidates,
  inspectExecutionFeedbackLearning,
  queueExecutionFeedbackLearning,
  migrateLegacyExecutionFeedbackCandidates,
} from '@agent/core/execution-feedback';
import { currentScope } from '@agent/core/scope-context';
import type { MemoryScopeEnvelope } from '@agent/core/knowledge/memory-scope';
import type { VocabularyKey } from '@agent/core/t';
import { withExecutionContext } from '@agent/core/authority';
import { ScriptExitError } from '../lib/harness.js';
import {
  getChannelAdapter,
  listOperatorNotificationChannels,
} from '@agent/core/surface/channel-adapter-registry';
import {
  loadNotificationPreferences,
  saveNotificationPreferences,
  type NotificationChannelTarget,
} from '@agent/core/surface/operator-notifications';

/**
 * Governed role for the operator's deal-document writes. They land under
 * knowledge/confidential/{tenant}/deals/ (and, for the handoff, the mission's intent and
 * requirements drafts); security-policy.json grants customer/ writes to
 * mission_controller, the same role the deal-documents module tests use.
 */
const DEAL_DOCUMENT_WRITE_ROLE = 'mission_controller';

export type HomeUi = (key: VocabularyKey, params?: Record<string, string | number>) => string;
export type HomePrint = (value: unknown) => void;

/** Set the operator's notification route using the existing channel registry. */
export function handleNotifySubcommand(
  ui: HomeUi,
  setValue: string,
  print: HomePrint = () => undefined
): void {
  const [surface, ...rest] = setValue.split(':');
  // Local channels can declare a default target, so `--set inbox` needs none.
  const allowed = listOperatorNotificationChannels();
  const target =
    rest.join(':') ||
    (allowed.includes(surface)
      ? (getChannelAdapter(surface).operator_notification?.default_target ?? '')
      : '');
  if (!allowed.includes(surface) || !target) {
    print(ui('recorder:recorder_notify_usage', { channels: allowed.join('|') }));
    throw new ScriptExitError(1, '', true);
  }
  const prefs = loadNotificationPreferences();
  prefs.default_channel = { surface, target } as NotificationChannelTarget;
  // This personal preference has the same governed writer as Concierge routes.
  const filePath = withExecutionContext('sovereign_concierge', () =>
    saveNotificationPreferences(prefs)
  );
  print(ui('recorder:recorder_notify_saved', { surface, target, path: filePath }));
}

export function handleFeedbackSubcommand(
  ui: HomeUi,
  argv: {
    intentId?: string;
    scenarioId?: string;
    outcome?: string;
    comment?: string;
    correction?: string;
    procedureId?: string;
    correlationId?: string;
    scope?: MemoryScopeEnvelope;
    json?: boolean;
  },
  print: HomePrint = () => undefined
): void {
  const intentId = String(argv.intentId || '').trim();
  const outcome = String(argv.outcome || '').trim() as
    'satisfied' | 'partially_satisfied' | 'dissatisfied';
  if (!intentId || !['satisfied', 'partially_satisfied', 'dissatisfied'].includes(outcome)) {
    print(ui('recorder:recorder_feedback_usage'));
    throw new ScriptExitError(1, '', true);
  }
  const { feedback, receipt, improvement, review_argv } = submitExecutionFeedback(
    {
      scenario_id: argv.scenarioId || `use-case-${intentId}`,
      intent_id: intentId,
      outcome,
      comment: argv.comment,
      correction: argv.correction,
      correlation_id: argv.correlationId,
      source: 'operator',
      surface: 'cli',
      scope: argv.scope || selectedFeedbackScope(),
    },
    { procedureId: argv.procedureId || intentId }
  );
  const payload = {
    feedback,
    feedback_receipt: receipt,
    review_argv,
    summary: improvement.summary,
    candidate: improvement.candidate,
  };
  if (argv.json) {
    print(JSON.stringify(payload, null, 2));
    return;
  }
  print(
    ui('recorder:recorder_feedback_recorded', {
      id: feedback.feedback_id,
      outcome: feedback.outcome,
    })
  );
  if (improvement.candidate) {
    print(ui('recorder:recorder_feedback_candidate', { id: improvement.candidate.candidate_id }));
    print(ui('recorder:recorder_feedback_review', { id: improvement.candidate.candidate_id }));
  } else {
    print(ui('recorder:recorder_no_improvement'));
    if (improvement.not_captured) print(improvement.not_captured);
  }
}

function selectedFeedbackScope(): MemoryScopeEnvelope | undefined {
  const scope = currentScope();
  // Legacy standalone feedback remains unscoped. Current canonical tenant
  // context is classification, never a grant to bypass secure-io.
  return scope.tier !== 'public' || Object.keys(scope).some((key) => key !== 'tier')
    ? scope
    : undefined;
}

export type ImprovementsArgs = Parameters<typeof handleImprovements>[1];

/** `pnpm kyberion improvements` flags from the parsed CLI argv. */
export function improvementsArgsFromArgv(argv: Record<string, unknown>): ImprovementsArgs {
  const text = (key: string) => (argv[key] ? String(argv[key]) : undefined);
  return {
    review: text('review'),
    legacy: Boolean(argv.legacy),
    personal: Boolean(argv.personal),
    queue: text('queue'),
    migrate: Boolean(argv.migrate),
    write: Boolean(argv.write),
    approve: text('approve'),
    deny: text('deny'),
    note: text('note'),
    json: Boolean(argv.json),
  };
}

export function handleImprovements(
  ui: HomeUi,
  argv: {
    approve?: string;
    deny?: string;
    review?: string;
    queue?: string;
    note?: string;
    json?: boolean;
    scope?: MemoryScopeEnvelope;
    legacy?: boolean;
    personal?: boolean;
    /** D8 (one release): import pending legacy proposals onto the memory queue. */
    migrate?: boolean;
    write?: boolean;
  },
  print: HomePrint = () => undefined
): void {
  if ([argv.approve, argv.deny, argv.review, argv.queue, argv.migrate].filter(Boolean).length > 1) {
    throw new ScriptExitError(1, 'Choose one improvements action.');
  }
  if (argv.write && !argv.migrate)
    throw new ScriptExitError(1, '--write is only supported with --migrate.');
  const personalScope = argv.personal ? verifiedPersonalFeedbackScope() : undefined;
  if (argv.personal && (!personalScope || argv.legacy || argv.scope || argv.migrate))
    throw new ScriptExitError(
      1,
      'Personal improvements require your verified local operator identity and a personal-only selection.'
    );
  if (argv.migrate) {
    const migrationScope = argv.scope || selectedFeedbackScope();
    const report = migrateLegacyExecutionFeedbackCandidates({
      apply: Boolean(argv.write),
      ...(migrationScope ? { scopes: [migrationScope] } : {}),
    });
    print(JSON.stringify(report, null, 2));
    return;
  }
  if (argv.approve || argv.deny) {
    print(ui('recorder:recorder_improvement_decision_route'));
    throw new ScriptExitError(1, '', true);
  }
  if (argv.legacy && (!argv.review || argv.queue || argv.scope))
    throw new ScriptExitError(
      1,
      '--legacy is only supported for explicit read-only --review without a scope override.'
    );
  const scope = argv.legacy ? undefined : personalScope || argv.scope || selectedFeedbackScope();
  const id = argv.review || argv.queue;
  if (id) {
    const review = argv.queue
      ? queueExecutionFeedbackLearning(id, scope)
      : inspectExecutionFeedbackLearning(id, scope);
    if (argv.json) print(JSON.stringify(review, null, 2));
    else {
      print(
        ui('recorder:recorder_learning_state', {
          id,
          scope: review.scope_disposition,
          queue: review.queue.status,
          human: review.human_review.status,
          promotion: review.promotion.status,
          retrieval: review.retrieval.status,
        })
      );
      if (review.queue.candidate_id) print('memory-review ' + review.queue.candidate_id);
      if (review.promotion.reference) print(review.promotion.reference);
      if (review.blockers.length) print(review.blockers.join(', '));
      print(
        ui(
          review.scope_disposition === 'legacy_unscoped'
            ? 'recorder:recorder_learning_legacy'
            : review.blockers.length
              ? 'recorder:recorder_learning_blocked'
              : 'recorder:recorder_learning_next'
        )
      );
    }
    return;
  }
  const candidates = listExecutionFeedbackCandidates(scope);
  if (argv.json) {
    print(
      JSON.stringify(
        candidates.map((candidate) => ({
          ...candidate,
          learning: inspectExecutionFeedbackLearning(candidate.candidate_id, scope),
        })),
        null,
        2
      )
    );
    return;
  }
  if (candidates.length === 0) {
    print(ui('recorder:recorder_no_candidates'));
    return;
  }
  print(ui('recorder:recorder_improvement_header', { count: candidates.length }));
  for (const candidate of candidates) {
    print('  [' + candidate.candidate_id + '] ' + candidate.status + ' ' + candidate.title);
    print('      ' + candidate.summary);
  }
  print(ui('recorder:recorder_improvement_approve'));
}

// Customer-path operator view: which deals are live, at what stage, and what
// the requirements hearing has captured so far (E2E-06 follow-up).
/**
 * The tenant that owns a deal id: `--tenant` when given, else the single
 * channel-bound tenant whose deals contain it. Unknown or ambiguous ids exit 1
 * before anything is written.
 */
function resolveDealOwnerTenant(
  ui: HomeUi,
  dealId: string,
  tenant: string | undefined,
  print: HomePrint
): string {
  const tenants = tenant
    ? [tenant]
    : Array.from(new Set(listCustomerChannelBindings().map((binding) => binding.tenantSlug)));
  const owners = tenants.filter((slug) => listDeals(slug).some((deal) => deal.deal_id === dealId));
  if (owners.length === 0) {
    print(ui('recorder:recorder_deal_not_found', { id: dealId }));
    throw new ScriptExitError(1, '', true);
  }
  if (owners.length > 1) {
    print(
      ui('recorder:recorder_deal_tenant_ambiguous', { id: dealId, tenants: owners.join(', ') })
    );
    throw new ScriptExitError(1, '', true);
  }
  return owners[0];
}

export async function handleDealsIngestAudio(
  ui: HomeUi,
  argv: {
    ingestAudio?: string;
    audio?: string;
    tenant?: string;
  },
  print: HomePrint = () => undefined
): Promise<void> {
  const dealId = argv.ingestAudio || '';
  const tenantSlug = resolveDealOwnerTenant(ui, dealId, argv.tenant, print);
  const deal = listDeals(tenantSlug).find((entry) => entry.deal_id === dealId)!;
  const match = { tenantSlug, deal };
  if (!argv.audio) {
    print(ui('recorder:recorder_deal_audio_usage'));
    throw new ScriptExitError(1, '', true);
  }
  const audioPath = argv.audio;
  const result = await withExecutionContext(
    DEAL_DOCUMENT_WRITE_ROLE,
    () =>
      ingestAudioIntoDealRequirements({
        tenantSlug: match.tenantSlug,
        dealId: match.deal.deal_id,
        audioPath,
        projectName: match.deal.summary?.slice(0, 80),
      }),
    undefined,
    match.tenantSlug
  );
  if (!result) {
    print(ui('recorder:recorder_deal_audio_failed'));
    throw new ScriptExitError(1, '', true);
  }
  print(ui('recorder:recorder_deal_audio_updated', { count: result.capture.turns_captured }));
  if (result.transcript_path)
    print(ui('recorder:recorder_deal_transcript', { path: result.transcript_path }));
  print(ui('recorder:recorder_deal_requirements_next', { id: match.deal.deal_id }));
}

export function handleDealsSubcommand(
  ui: HomeUi,
  argv: { requirements?: string; json?: boolean },
  print: HomePrint = () => undefined
): void {
  const bindings = listCustomerChannelBindings();
  const tenants = Array.from(new Set(bindings.map((binding) => binding.tenantSlug)));
  const deals = tenants.flatMap((tenantSlug) =>
    listDeals(tenantSlug).map((deal) => ({ tenantSlug, deal }))
  );

  if (argv.requirements) {
    const match = deals.find((entry) => entry.deal.deal_id === argv.requirements);
    if (!match) {
      print(ui('recorder:recorder_deal_not_found', { id: argv.requirements }));
      throw new ScriptExitError(1, '', true);
    }
    const capture = readDealRequirementsCapture(match.tenantSlug, match.deal.deal_id);
    if (!capture) {
      print(
        ui('recorder:recorder_deal_requirements_none', {
          id: match.deal.deal_id,
          stage: match.deal.stage,
        })
      );
      return;
    }
    if (argv.json) {
      print(JSON.stringify(capture, null, 2));
      return;
    }
    const req = capture.requirements;
    print(
      ui('recorder:recorder_deal_requirements_header', {
        id: match.deal.deal_id,
        turns: capture.turns_captured,
        updated: capture.updated_at,
      })
    );
    for (const fr of req.functional_requirements || []) {
      print(`  [${fr.priority}] ${fr.id}: ${fr.description}`);
    }
    for (const nfr of req.non_functional_requirements || []) {
      print(`  [nfr:${nfr.category}] ${nfr.description}`);
    }
    const open = (req.open_questions || []).filter((q) => (q.status || 'open') === 'open');
    if (open.length > 0) {
      print(ui('recorder:recorder_deal_open_questions'));
      for (const q of open) print(`    - ${q.blocking ? '[blocking] ' : ''}${q.question}`);
    }
    return;
  }

  if (argv.json) {
    print(JSON.stringify(deals, null, 2));
    return;
  }
  if (deals.length === 0) {
    print(ui('recorder:recorder_deal_empty'));
    return;
  }
  print(ui('recorder:recorder_deal_header', { count: deals.length }));
  for (const { tenantSlug, deal } of deals) {
    print(
      `  [${deal.deal_id}] ${tenantSlug} / ${deal.stage.padEnd(10)} ${deal.summary.slice(0, 60)}`
    );
  }
  print('');
  print(ui('recorder:recorder_deal_requirements_command'));
}

export interface DealDocumentArgs {
  quote?: string;
  lines?: string;
  draftContract?: string;
  reviewContract?: string;
  contractVersion?: number;
  verdict?: string;
  reviewer?: string;
  note?: string;
  handoff?: string;
  missionId?: string;
  /** Tenant owning the deal; required when the deal id exists in several tenants. */
  tenant?: string;
  json?: boolean;
}

/** yargs options for the deal-document actions of `pnpm kyberion deals`. */
export const DEAL_DOCUMENT_OPTIONS = {
  quote: { type: 'string', description: 'deals: price-book quote for a deal id' },
  lines: { type: 'string', description: 'deals: JSON array of quote line requests' },
  'draft-contract': { type: 'string', description: 'deals: draft the contract for a deal id' },
  'review-contract': { type: 'string', description: 'deals: record a contract review verdict' },
  'contract-version': { type: 'number', description: 'deals: contract version reviewed' },
  verdict: { type: 'string', choices: ['approve', 'reject'] },
  handoff: { type: 'string', description: 'deals: hand a won deal to --mission-id' },
  tenant: {
    type: 'string',
    description: 'deals: tenant owning the deal (required when the id is ambiguous)',
  },
} as const;

/** Map the operator-home yargs result onto the deal-document arguments. */
export function dealDocumentArgsFromArgv(argv: Record<string, unknown>): DealDocumentArgs {
  const text = (key: string) => (argv[key] ? String(argv[key]) : undefined);
  return {
    quote: text('quote'),
    lines: text('lines'),
    draftContract: text('draft-contract'),
    reviewContract: text('review-contract'),
    contractVersion:
      typeof argv['contract-version'] === 'number' ? Number(argv['contract-version']) : undefined,
    verdict: text('verdict'),
    reviewer: text('reviewer'),
    note: text('note'),
    handoff: text('handoff'),
    missionId: text('mission-id'),
    tenant: text('tenant'),
    json: Boolean(argv.json),
  };
}

/** True when argv asks for one of the E2E-06 deal-document actions. */
export function isDealDocumentAction(argv: DealDocumentArgs): boolean {
  return Boolean(argv.quote || argv.draftContract || argv.reviewContract || argv.handoff);
}

function parseQuoteLines(raw: string | undefined): QuoteLineRequest[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const lines = parsed.filter(
      (entry): entry is QuoteLineRequest =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { task_kind?: unknown }).task_kind === 'string'
    );
    return lines.length === parsed.length ? lines : null;
  } catch {
    return null;
  }
}

/**
 * E2E-06 Tasks 5/6 from the operator console: quote, contract draft, contract
 * review record and the won → SDLC handoff (libs/core/organization/deal-documents.ts).
 * Sending a document to the customer is not offered here — it needs the
 * customer channel binding and stays on the approval-gated
 * sendDealDocumentToCustomer path of the conversation runtime.
 */
export function handleDealDocumentAction(
  ui: HomeUi,
  argv: DealDocumentArgs,
  print: HomePrint = () => undefined
): boolean {
  if (!isDealDocumentAction(argv)) return false;
  const dealId = String(argv.quote || argv.draftContract || argv.reviewContract || argv.handoff);
  const tenantSlug = resolveDealOwnerTenant(ui, dealId, argv.tenant, print);
  const governed = <T>(write: () => T): T =>
    withExecutionContext(DEAL_DOCUMENT_WRITE_ROLE, write, undefined, tenantSlug);
  const emit = (value: Record<string, unknown>, line: string) =>
    print(argv.json ? JSON.stringify(value, null, 2) : line);

  if (argv.quote) {
    const requests = parseQuoteLines(argv.lines);
    if (!requests) {
      print(ui('recorder:recorder_deal_quote_usage'));
      throw new ScriptExitError(1, '', true);
    }
    const result = governed(() => generateQuoteForDeal({ tenantSlug, dealId, requests }));
    if (!result.ok) {
      emit(
        { ok: false, unquotable: result.unquotable ?? [] },
        ui('recorder:recorder_deal_quote_unquotable', {
          kinds: (result.unquotable ?? []).map((entry) => entry.task_kind).join(', '),
        })
      );
      throw new ScriptExitError(1, '', true);
    }
    emit(
      { ok: true, version: result.version, quote_ref: result.quote_ref, quote: result.quote },
      ui('recorder:recorder_deal_quote_created', {
        id: dealId,
        version: result.version ?? 0,
        path: result.quote_ref ?? '',
      })
    );
    return true;
  }

  if (argv.draftContract) {
    const result = governed(() => draftContractForDeal({ tenantSlug, dealId }));
    emit(
      { version: result.version, contract_ref: result.contract_ref },
      ui('recorder:recorder_deal_contract_created', {
        id: dealId,
        version: result.version,
        path: result.contract_ref,
      })
    );
    return true;
  }

  if (argv.reviewContract) {
    const version = Number(argv.contractVersion);
    const verdict = String(argv.verdict || '');
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      (verdict !== 'approve' && verdict !== 'reject') ||
      !argv.reviewer
    ) {
      print(ui('recorder:recorder_deal_review_usage'));
      throw new ScriptExitError(1, '', true);
    }
    const recordPath = governed(() =>
      recordContractReview({
        tenantSlug,
        dealId,
        version,
        verdict,
        reviewer: String(argv.reviewer),
        ...(argv.note ? { notes: String(argv.note) } : {}),
      })
    );
    emit(
      { record_path: recordPath, verdict, version },
      ui('recorder:recorder_deal_review_recorded', { id: dealId, version, verdict })
    );
    return true;
  }

  if (!argv.missionId) {
    print(ui('recorder:recorder_deal_handoff_usage'));
    throw new ScriptExitError(1, '', true);
  }
  const result = governed(() =>
    handoffWonDealToSdlc({ tenantSlug, dealId, missionId: String(argv.missionId) })
  );
  emit(
    {
      handoff_path: result.handoff_path,
      sdlc_pipeline: result.sdlc_pipeline,
      ...(result.requirements_draft_version
        ? { requirements_draft_version: result.requirements_draft_version }
        : {}),
    },
    ui('recorder:recorder_deal_handoff_done', {
      id: dealId,
      mission: String(argv.missionId),
      pipeline: result.sdlc_pipeline,
    })
  );
  return true;
}
