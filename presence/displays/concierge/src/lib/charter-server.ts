/**
 * Server-side logic behind the charter pane (settings › organization and
 * members). The route files stay thin; everything that decides "who may do
 * what" lives here so it is one reviewable place:
 *
 *  - the tenant list is the viewer's own scope (a client `tenant` may only narrow);
 *  - the acting human is the authn-resolved member — a client never names who
 *    is accountable;
 *  - creating a charter needs an OWNER membership on that tenant; stopping or
 *    retiring needs the accountable human or a named deputy;
 *  - the statement the human saw is bound by digest at acceptance.
 */

import { humanActor } from '@agent/core/actor';
import {
  clearTripwire,
  findActiveCharter,
  findLatestCharterForRenewal,
  recordTripwire,
  retireCharter,
  type CharterPathOptions,
} from '@agent/core/governance/accountability-charter-registry';
import {
  clearCharterProposal,
  readPendingProposalForAcceptance,
  submitCharterProposal,
  type CharterProposal,
} from '@agent/core/governance/charter-proposal';
import {
  MANUAL_STOP_TRIPWIRE,
  acceptCharterFromForm,
  activatePersonalAgentAfterCharter,
  pendingPersonalActivation,
  personalActivationClause,
  parseCharterForm,
  renderAcceptanceStatement,
  statementDigest,
  viewCharter,
  type CharterView,
} from '@agent/core/governance/charter-service';
import { delegableCharterDecisions } from '@agent/core/governance/charter-decision-vocabulary';
import { ensureOwnerMember } from '@agent/core/organization/member-registry';
import { listTenantProfileSlugs } from '@agent/core/organization/tenant-registry';
import { resolveConciergeDecidedBy } from './front-desk-member';
import type { ConciergeViewerContext } from './viewer-context';

type Viewer = Pick<
  ConciergeViewerContext,
  'principalId' | 'source' | 'registrationLabel' | 'tenantSlugs' | 'memberId' | 'role'
>;

export type CharterFailure = { ok: false; status: 400 | 403 | 404 | 409; error: string };
export type CharterResult<T> = ({ ok: true } & T) | CharterFailure;

const fail = (status: CharterFailure['status'], error: string): CharterFailure => ({
  ok: false,
  status,
  error,
});

/** The viewer's tenants; a requested tenant can only narrow. */
export function charterTenants(viewer: Viewer, requested?: string | null): string[] {
  const all = listTenantProfileSlugs();
  const scoped =
    viewer.tenantSlugs === 'all' ? all : all.filter((t) => viewer.tenantSlugs.includes(t));
  return requested ? scoped.filter((t) => t === requested) : scoped;
}

function actingMember(viewer: Viewer, tenant: string) {
  if (viewer.source === 'loopback') {
    try {
      ensureOwnerMember();
    } catch {
      // Provisioning is best-effort here (same as /api/me); resolution below still fails closed.
    }
  }
  return resolveConciergeDecidedBy(viewer, tenant);
}

export interface CharterTenantEntry {
  tenant_slug: string;
  /** The viewer's membership role on this tenant, when it is decision-capable. */
  role: 'owner' | 'approver' | 'viewer' | null;
  can_create: boolean;
  /** An approver may draft limits for the owner to decide; it carries no authority. */
  can_propose: boolean;
  /** May sign the pending draft exactly as proposed (owner; installation owner for personal). */
  can_sign_draft: boolean;
  /** The draft waiting for the owner (visible to owner and approvers). */
  draft: CharterProposal | null;
  /**
   * Why a pending draft is not offered (`[CHARTER_PROPOSAL_TAMPERED]` /
   * `[CHARTER_PROPOSAL_UNVERIFIABLE]` diagnostic): the store check refused it,
   * so it can only be dismissed and re-drafted. Null when nothing was refused.
   */
  draft_issue: string | null;
  /** The viewer is the accountable human or a deputy of the active charter. */
  can_stop: boolean;
  charter: CharterView | null;
}

/** The pending draft, or why the store check refused it. */
function draftState(
  key: string,
  options: CharterPathOptions
): { draft: CharterProposal | null; draft_issue: string | null } {
  const pending = readPendingProposalForAcceptance(key, options);
  return pending.ok === false
    ? { draft: null, draft_issue: pending.error }
    : { draft: pending.proposal, draft_issue: null };
}

export function readCharterOverview(
  viewer: Viewer,
  requested: string | null,
  options: CharterPathOptions = {},
  now: Date = new Date(),
  locale: 'ja' | 'en' = 'ja'
): {
  tenants: CharterTenantEntry[];
  member: { id: string; display_name: string } | null;
  decision_options: { decision_type: string; label: string }[];
} {
  const tenants = charterTenants(viewer, requested);
  let member: { id: string; display_name: string } | null = null;
  const entries = tenants.map((tenant): CharterTenantEntry => {
    const who = actingMember(viewer, tenant);
    if (who) member = { id: who.id, display_name: who.display_name };
    const charter = findActiveCharter({ kind: 'organization', tenant_slug: tenant }, now, options);
    const holders = charter ? [charter.accountable.actor, ...charter.accountable.deputies] : [];
    const decider = who?.role === 'owner' || who?.role === 'approver';
    return {
      tenant_slug: tenant,
      role: who?.role ?? null,
      can_create: who?.role === 'owner',
      can_propose: who?.role === 'approver',
      can_sign_draft: who?.role === 'owner',
      ...(decider ? draftState(tenant, options) : { draft: null, draft_issue: null }),
      can_stop: Boolean(who && holders.includes(who.id)),
      charter: charter ? viewCharter(charter, now, options, locale) : null,
    };
  });
  const decision_options = delegableCharterDecisions().map((entry) => ({
    decision_type: entry.decision_type,
    label: entry.label[locale],
  }));
  return { tenants: entries, member, decision_options };
}

function requireTenant(viewer: Viewer, tenant: unknown): CharterFailure | string {
  if (typeof tenant !== 'string' || !tenant) return fail(400, 'tenant_required');
  if (!charterTenants(viewer).includes(tenant)) return fail(403, 'tenant_out_of_scope');
  return tenant;
}

export function previewCharter(
  viewer: Viewer,
  rawForm: unknown,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ statement: string; statement_sha256: string; replaces: string | null }> {
  const parsed = parseCharterForm(rawForm);
  if (!parsed.ok) return fail(400, `invalid_form: ${parsed.error}`);
  const tenant = requireTenant(viewer, parsed.form.tenant_slug);
  if (typeof tenant !== 'string') return tenant;
  const who = actingMember(viewer, tenant);
  if (!who) return fail(403, 'member_required');
  if (who.role !== 'owner') return fail(403, 'owner_required');
  const statement = renderAcceptanceStatement({
    form: parsed.form,
    accountableId: who.id,
    displayName: who.display_name,
    now,
  });
  const active = findActiveCharter({ kind: 'organization', tenant_slug: tenant }, now, options);
  return {
    ok: true,
    statement,
    statement_sha256: statementDigest(statement),
    replaces: active?.charter_id ?? null,
  };
}

export function acceptCharterForViewer(
  viewer: Viewer,
  rawForm: unknown,
  statementSha256: unknown,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ charter_id: string }> {
  const parsed = parseCharterForm(rawForm);
  if (!parsed.ok) return fail(400, `invalid_form: ${parsed.error}`);
  if (typeof statementSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(statementSha256)) {
    return fail(400, 'statement_digest_required');
  }
  const tenant = requireTenant(viewer, parsed.form.tenant_slug);
  if (typeof tenant !== 'string') return tenant;
  const who = actingMember(viewer, tenant);
  if (!who) return fail(403, 'member_required');
  if (who.role !== 'owner') return fail(403, 'owner_required');
  const active = findActiveCharter({ kind: 'organization', tenant_slug: tenant }, now, options);
  try {
    const charter = acceptCharterFromForm(
      {
        form: parsed.form,
        acceptedBy: humanActor(who.id.replace(/^user:/, '')),
        displayName: who.display_name,
        holderRole: who.role,
        statementSha256,
        ...(active ? { replaces: active.charter_id } : {}),
        now,
      },
      options
    );
    clearCharterProposal(tenant, 'accepted', who.id, options, now);
    return { ok: true, charter_id: charter.charter_id };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('statement changed')) return fail(409, 'statement_changed');
    return fail(400, `rejected: ${message.replace(/^\[charter\]\s*/, '').slice(0, 300)}`);
  }
}

export type TripwireAction = 'stop' | 'clear' | 'retire';

/** Stop / resume / retire: the accountable human or a named deputy only. */
export function actOnCharter(
  viewer: Viewer,
  tenantRaw: unknown,
  action: TripwireAction,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ action: TripwireAction }> {
  const tenant = requireTenant(viewer, tenantRaw);
  if (typeof tenant !== 'string') return tenant;
  const who = actingMember(viewer, tenant);
  if (!who) return fail(403, 'member_required');
  const charter = findActiveCharter({ kind: 'organization', tenant_slug: tenant }, now, options);
  if (!charter) return fail(404, 'no_active_charter');
  if (![charter.accountable.actor, ...charter.accountable.deputies].includes(who.id)) {
    return fail(403, 'not_responsible');
  }
  const human = humanActor(who.id.replace(/^user:/, ''));
  try {
    if (action === 'stop') {
      recordTripwire(
        charter,
        MANUAL_STOP_TRIPWIRE,
        `raised from the concierge by ${who.id}`,
        options,
        now
      );
    } else if (action === 'clear') {
      clearTripwire(charter, MANUAL_STOP_TRIPWIRE, human, options, now);
    } else {
      retireCharter(charter, human, `retired from the concierge by ${who.id}`, options, now);
    }
  } catch (error) {
    return fail(
      400,
      `rejected: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`
    );
  }
  return { ok: true, action };
}

/** An approver drafts limits; only an owner can turn a draft into a charter. */
export function proposeCharter(
  viewer: Viewer,
  rawForm: unknown,
  note: unknown,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ proposal: CharterProposal }> {
  const parsed = parseCharterForm(rawForm);
  if (!parsed.ok) return fail(400, `invalid_form: ${parsed.error}`);
  const tenant = requireTenant(viewer, parsed.form.tenant_slug);
  if (typeof tenant !== 'string') return tenant;
  const who = actingMember(viewer, tenant);
  if (!who) return fail(403, 'member_required');
  if (who.role !== 'approver') return fail(403, 'approver_required');
  const submitted = submitCharterProposal(
    {
      form: parsed.form,
      proposedBy: who.id,
      proposedByName: who.display_name,
      note,
      now,
    },
    options
  );
  if (!submitted.ok) return fail(400, `invalid_form: ${submitted.error}`);
  return { ok: true, proposal: submitted.proposal };
}

/** The owner sets a pending draft aside (accepting a charter clears it too). */
export function dismissCharterProposal(
  viewer: Viewer,
  tenantRaw: unknown,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ dismissed: boolean }> {
  const tenant = requireTenant(viewer, tenantRaw);
  if (typeof tenant !== 'string') return tenant;
  const who = actingMember(viewer, tenant);
  if (!who) return fail(403, 'member_required');
  if (who.role !== 'owner') return fail(403, 'owner_required');
  return { ok: true, dismissed: clearCharterProposal(tenant, 'dismissed', who.id, options, now) };
}

/**
 * Harness accountability kernel P4 — sign a pending draft exactly as proposed.
 *
 * An agent's draft (`kyberion charter propose`) can carry fields the form
 * cannot edit (external operation grants), so loading it into the form would
 * silently drop them. These two calls render the statement from the stored
 * draft itself and accept that same draft, bound by the statement digest.
 *
 * Scope key: a tenant slug, or `personal` (a reserved scope name, never a
 * tenant) for the personal scope. The personal scope is installation
 * authority: the route admits it only through the installation-owner gate and
 * passes the owner here; a tenant scope needs an owner membership as before.
 */
export const PERSONAL_CHARTER_KEY = 'personal';

export interface PersonalCharterOwner {
  /** `user:<member_id>` of the installation owner (from the owner gate). */
  id: string;
  display_name: string;
}

interface CharterTarget {
  scope: { kind: 'person' } | { kind: 'organization'; tenant_slug: string };
  proposalKey: string;
  who: { id: string; display_name: string };
}

function resolveSigningTarget(
  viewer: Viewer,
  key: unknown,
  personalOwner: PersonalCharterOwner | null | undefined
): CharterFailure | CharterTarget {
  if (key === PERSONAL_CHARTER_KEY) {
    if (!personalOwner || !personalOwner.id.startsWith('user:'))
      return fail(403, 'installation_owner_required');
    return { scope: { kind: 'person' }, proposalKey: '', who: personalOwner };
  }
  const tenant = requireTenant(viewer, key);
  if (typeof tenant !== 'string') return tenant;
  const who = actingMember(viewer, tenant);
  if (!who) return fail(403, 'member_required');
  if (who.role !== 'owner') return fail(403, 'owner_required');
  return { scope: { kind: 'organization', tenant_slug: tenant }, proposalKey: tenant, who };
}

/** The personal entry of the overview, for the installation owner in the personal view. */
export function readPersonalCharterEntry(
  owner: PersonalCharterOwner,
  options: CharterPathOptions = {},
  now: Date = new Date(),
  locale: 'ja' | 'en' = 'ja'
): CharterTenantEntry {
  const charter = findActiveCharter({ kind: 'person' }, now, options);
  const holders = charter ? [charter.accountable.actor, ...charter.accountable.deputies] : [];
  return {
    tenant_slug: PERSONAL_CHARTER_KEY,
    role: 'owner',
    // The form edits organization charters only; a personal charter is signed
    // from a pending draft as proposed (previewPendingProposal / acceptPendingProposal).
    can_create: false,
    can_propose: false,
    can_sign_draft: true,
    ...draftState('', options),
    can_stop: holders.includes(owner.id),
    charter: charter ? viewCharter(charter, now, options, locale) : null,
  };
}

/** The exact statement the pending draft would bind, rendered from the stored draft. */
export function previewPendingProposal(
  viewer: Viewer,
  key: unknown,
  personalOwner?: PersonalCharterOwner | null,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ statement: string; statement_sha256: string; replaces: string | null }> {
  const target = resolveSigningTarget(viewer, key, personalOwner);
  if ('ok' in target) return target;
  const pending = readPendingProposalForAcceptance(target.proposalKey, options);
  // A draft whose store fails its integrity check is never rendered or signed.
  if (pending.ok === false) return fail(409, pending.error);
  const proposal = pending.proposal;
  if (!proposal) return fail(404, 'no_pending_draft');
  const statement = renderAcceptanceStatement({
    form: proposal.form,
    accountableId: target.who.id,
    displayName: target.who.display_name,
    now,
    extraClauses: activationClauses(target),
  });
  const head = chainHead(target.scope, now, options);
  return {
    ok: true,
    statement,
    statement_sha256: statementDigest(statement),
    replaces: head?.charter_id ?? null,
  };
}

/**
 * The charter a new one must name in `replaces`: the active one, or — after a
 * retire or expiry — the latest head, so the accounting chain stays continuous
 * (the registry's renewal rule).
 */
function chainHead(
  scope: CharterTarget['scope'],
  now: Date,
  options: CharterPathOptions
): { charter_id: string } | null {
  return findActiveCharter(scope, now, options) ?? findLatestCharterForRenewal(scope, options);
}

/** Accept the pending draft as proposed; refuses if it changed since it was shown. */
export function acceptPendingProposal(
  viewer: Viewer,
  key: unknown,
  statementSha256: unknown,
  personalOwner?: PersonalCharterOwner | null,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ charter_id: string; activated_agent?: string }> {
  if (typeof statementSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(statementSha256)) {
    return fail(400, 'statement_digest_required');
  }
  const target = resolveSigningTarget(viewer, key, personalOwner);
  if ('ok' in target) return target;
  const pending = readPendingProposalForAcceptance(target.proposalKey, options);
  // A draft whose store fails its integrity check is never rendered or signed.
  if (pending.ok === false) return fail(409, pending.error);
  const proposal = pending.proposal;
  if (!proposal) return fail(404, 'no_pending_draft');
  const head = chainHead(target.scope, now, options);
  const activation =
    target.scope.kind === 'person' ? pendingPersonalActivation(target.who.id) : null;
  try {
    const charter = acceptCharterFromForm(
      {
        form: proposal.form,
        extraClauses: activationClauses(target),
        acceptedBy: humanActor(target.who.id.replace(/^user:/, '')),
        displayName: target.who.display_name,
        holderRole: 'owner',
        statementSha256,
        ...(head ? { replaces: head.charter_id } : {}),
        now,
      },
      options
    );
    clearCharterProposal(target.proposalKey, 'accepted', target.who.id, options, now);
    // The signed statement named this identity; activate it only now that the
    // charter it answers to is in force.
    if (activation) activatePersonalAgentAfterCharter(activation.agentId);
    return {
      ok: true,
      charter_id: charter.charter_id,
      ...(activation ? { activated_agent: activation.agentId } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('statement changed')) return fail(409, 'statement_changed');
    return fail(400, `rejected: ${message.replace(/^\[charter\]\s*/, '').slice(0, 300)}`);
  }
}

/** The signed clause that also activates the owner's provisioned personal identity, if any. */
function activationClauses(target: CharterTarget): string[] {
  if (target.scope.kind !== 'person') return [];
  const activation = pendingPersonalActivation(target.who.id);
  return activation ? [personalActivationClause(activation.agentId)] : [];
}

/** Set the personal draft aside (installation owner only). */
export function dismissPersonalProposal(
  personalOwner: PersonalCharterOwner | null | undefined,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ dismissed: boolean }> {
  if (!personalOwner) return fail(403, 'installation_owner_required');
  return {
    ok: true,
    dismissed: clearCharterProposal('', 'dismissed', personalOwner.id, options, now),
  };
}

/** Stop / resume / retire the personal charter: its accountable human or a deputy. */
export function actOnPersonalCharter(
  personalOwner: PersonalCharterOwner | null | undefined,
  action: TripwireAction,
  options: CharterPathOptions = {},
  now: Date = new Date()
): CharterResult<{ action: TripwireAction }> {
  if (!personalOwner) return fail(403, 'installation_owner_required');
  const charter = findActiveCharter({ kind: 'person' }, now, options);
  if (!charter) return fail(404, 'no_active_charter');
  if (![charter.accountable.actor, ...charter.accountable.deputies].includes(personalOwner.id)) {
    return fail(403, 'not_responsible');
  }
  const human = humanActor(personalOwner.id.replace(/^user:/, ''));
  try {
    if (action === 'stop') {
      recordTripwire(
        charter,
        MANUAL_STOP_TRIPWIRE,
        `raised from the concierge by ${personalOwner.id}`,
        options,
        now
      );
    } else if (action === 'clear') {
      clearTripwire(charter, MANUAL_STOP_TRIPWIRE, human, options, now);
    } else {
      retireCharter(
        charter,
        human,
        `retired from the concierge by ${personalOwner.id}`,
        options,
        now
      );
    }
  } catch (error) {
    return fail(
      400,
      `rejected: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`
    );
  }
  return { ok: true, action };
}
