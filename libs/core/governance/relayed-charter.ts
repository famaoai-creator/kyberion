/**
 * Relayed personal charter — a charter the accountable human agreed to in a
 * chat that the agent relays (owner decision 2026-12-03).
 *
 * In a cloud session there is no channel the agent cannot forge: the agent
 * controls every file and every display, so a "yes" in chat is not proof of a
 * person. Concierge with a passkey stays the only full-strength signature.
 * This path exists so a cloud session is not stuck in safe mode, and it is
 * honest about what it is:
 *
 * - recorded as `agent-relayed:<session>` evidence, never as a signed charter;
 * - personal scope only, and only the narrowest envelope: no money, no spend,
 *   no customer outbound, no external operations, no external recipients or
 *   processors, no decision-rights matrix override, no deputies;
 * - delegated decisions only when the vocabulary marks them internal,
 *   reversible and reputational class A;
 * - one day at most;
 * - it never replaces a charter the human signed on a surface.
 *
 * The caller (an adapter) decides that it runs in a remote, ephemeral session
 * and passes its id; this module cannot verify that and does not pretend to.
 */
import type { CharterPathOptions } from './accountability-charter-registry.js';
import {
  findActiveCharter,
  findLatestCharterForRenewal,
} from './accountability-charter-registry.js';
import type { Charter } from './accountability-charter.js';
import {
  acceptCharterFromForm,
  activatePersonalAgentAfterCharter,
  pendingPersonalActivation,
  personalActivationClause,
  renderAcceptanceStatement,
  statementDigest,
  type CharterForm,
} from './charter-service.js';
import {
  loadCharterDecisionVocabulary,
  type CharterDecisionVocabulary,
} from './charter-decision-vocabulary.js';
import { humanActor } from '../contracts/actor.js';
import { inspectInstalledPersonalRuntime } from '../organization/personal-runtime-identity.js';
import { t } from '../localization/t.js';
import {
  AGENT_RELAYED_EVIDENCE_PREFIX,
  isAgentRelayedCharter,
} from './relayed-charter-evidence.js';
export { AGENT_RELAYED_EVIDENCE_PREFIX, isAgentRelayedCharter };

export const RELAYED_CHARTER_MAX_DAYS = 1;
const SESSION_REF = /^[A-Za-z0-9_.:-]{1,128}$/u;

/** Decision types a relayed charter may name: internal, reversible, class A. */
export function relayedCharterDecisionTypes(
  vocabulary: CharterDecisionVocabulary = loadCharterDecisionVocabulary()
): string[] {
  return vocabulary.decisions
    .filter(
      (entry) =>
        entry.action_class === 'internal_decision' &&
        entry.reversible === true &&
        (entry.reputational_class ?? 'A') === 'A' &&
        (entry.systems ?? 0) <= 1
    )
    .map((entry) => entry.decision_type)
    .sort();
}

/** Every way `form` is wider than a relayed charter may be (empty = within limits). */
export function relayedCharterFormViolations(
  form: CharterForm,
  vocabulary: CharterDecisionVocabulary = loadCharterDecisionVocabulary()
): string[] {
  const out: string[] = [];
  if (form.scope_kind !== 'person') out.push('personal scope only');
  if (form.per_action || form.per_day || form.per_month || form.max_loss_per_incident)
    out.push('no money (all limits must be 0)');
  if (form.allow_named_spend) out.push('no unattended spend');
  if (form.allow_customer_outbound) out.push('no customer outbound');
  if ((form.external_operations ?? []).length > 0) out.push('no external operations');
  if (
    form.approved_processors.length ||
    form.processing_purposes.length ||
    form.processing_categories.length
  )
    out.push('no inference processors');
  if (
    form.recipient_purposes.length ||
    form.recipient_classes.length ||
    form.recipient_categories.length ||
    form.max_attachments
  )
    out.push('no external recipients');
  if (form.supersedes_decision_rights) out.push('no decision-rights override');
  if (form.deputies.length > 0) out.push('no deputies');
  if (form.expires_in_days > RELAYED_CHARTER_MAX_DAYS)
    out.push(`at most ${RELAYED_CHARTER_MAX_DAYS} day`);
  if (form.reputational_class_max !== 'A') out.push('reputational class A only');
  const allowed = new Set(relayedCharterDecisionTypes(vocabulary));
  const wider = form.delegated_decisions.filter((type) => !allowed.has(type));
  if (wider.length > 0)
    out.push(`decisions must be internal, reversible and class A (not: ${wider.join(', ')})`);
  return out;
}

/** The installation owner a relayed personal charter is accountable to. */
export function relayedCharterOwnerId(): string {
  const installed = inspectInstalledPersonalRuntime();
  if (installed.ready === false)
    throw new Error(`[RELAYED_CHARTER] no installed personal owner (${installed.reason})`);
  return installed.ownerId;
}

function assertSessionRef(sessionRef: string): void {
  if (!SESSION_REF.test(sessionRef))
    throw new Error('[RELAYED_CHARTER] a remote session id is required');
}

/** Clauses appended to the statement; both languages are signed. */
export function relayedCharterClauses(sessionRef: string): string[] {
  assertSessionRef(sessionRef);
  return [
    t('decision:charter_statement_relayed', { session: sessionRef }, 'ja'),
    t('decision:charter_statement_relayed', { session: sessionRef }, 'en'),
  ];
}

export interface RelayedCharterInput {
  form: CharterForm;
  /** `user:<member_id>` of the installation owner. */
  ownerId: string;
  displayName: string;
  /** The remote session the agreement was relayed from. */
  sessionRef: string;
  now?: Date;
}

function clausesFor(input: RelayedCharterInput): string[] {
  const activation = pendingPersonalActivation(input.ownerId);
  return [
    ...relayedCharterClauses(input.sessionRef),
    ...(activation ? [personalActivationClause(activation.agentId)] : []),
  ];
}

/** The exact text the human reads in chat, and its digest. */
export function renderRelayedCharterStatement(input: RelayedCharterInput): {
  statement: string;
  statement_sha256: string;
} {
  const violations = relayedCharterFormViolations(input.form);
  if (violations.length > 0)
    throw new Error(`[RELAYED_CHARTER] too wide for a relayed charter: ${violations.join('; ')}`);
  const statement = renderAcceptanceStatement({
    form: input.form,
    accountableId: input.ownerId,
    displayName: input.displayName,
    now: input.now ?? new Date(),
    extraClauses: clausesFor(input),
  });
  return { statement, statement_sha256: statementDigest(statement) };
}

/**
 * Accept the form the human agreed to in chat. Refuses a wider form, a changed
 * statement, and replacing a charter the human signed on a surface.
 */
export function acceptRelayedCharter(
  input: RelayedCharterInput & { statementSha256: string },
  options: CharterPathOptions = {}
): Charter {
  const now = input.now ?? new Date();
  const violations = relayedCharterFormViolations(input.form);
  if (violations.length > 0)
    throw new Error(`[RELAYED_CHARTER] too wide for a relayed charter: ${violations.join('; ')}`);
  const scope = { kind: 'person' as const };
  const active = findActiveCharter(scope, now, options);
  if (active && !isAgentRelayedCharter(active))
    throw new Error(
      `[RELAYED_CHARTER] '${active.charter_id}' was signed by the human; a relayed agreement never replaces it`
    );
  const head = active ?? findLatestCharterForRenewal(scope, options);
  const activation = pendingPersonalActivation(input.ownerId);
  const charter = acceptCharterFromForm(
    {
      form: input.form,
      acceptedBy: humanActor(input.ownerId.replace(/^user:/, '')),
      displayName: input.displayName,
      holderRole: 'owner',
      statementSha256: input.statementSha256,
      extraClauses: clausesFor({ ...input, now }),
      authorityEvidenceRef: `${AGENT_RELAYED_EVIDENCE_PREFIX}${input.sessionRef}`,
      ...(head ? { replaces: head.charter_id } : {}),
      now,
    },
    options
  );
  if (activation) activatePersonalAgentAfterCharter(activation.agentId);
  return charter;
}
