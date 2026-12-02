/**
 * Which approvals keep being asked for although a charter could cover them
 * (harness accountability kernel: "requests outside the charter accumulate →
 * propose the narrowest widening"). Pure projection over approval records: it
 * grants nothing and proposes nothing by itself — the human still signs.
 */
import type { Charter } from './accountability-charter.js';
import type { ApprovalRequestRecord } from './approval-store.js';
import { isApprovalRequestExpired } from './approval-store-reader.js';
import {
  externalOperationGrantMatches,
  parseExternalOperationGrant,
  type ExternalOperationGrant,
} from './external-operation-target.js';

export const DELEGATION_DEMAND_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Asked at least this often inside the window to count as repeated. */
export const DELEGATION_DEMAND_MIN_REQUESTS = 3;

export interface ApprovalDelegationDemand {
  grant: ExternalOperationGrant;
  requests: number;
  /** Newest still-pending request, usable with `approvals --delegate <id>`. */
  pending_request_id: string | null;
}

type DemandRecord = Pick<
  ApprovalRequestRecord,
  'id' | 'status' | 'requestedAt' | 'scope' | 'delegation_target' | 'expiresAt' | 'revocation'
>;

/**
 * The delegation commands amend a live personal charter. They refuse a class A
 * charter, and without public read the amended grant would never be used.
 */
export function charterAcceptsDelegation(charter: Charter): boolean {
  return (
    charter.scope.kind === 'person' &&
    charter.appetite.reputational_class_max !== 'A' &&
    charter.envelope.data_tier.read.includes('public')
  );
}

// Same rule as `assertPrintableCommandValue`: control characters break or forge
// the printed line, and a backslash means different things in different shells.
// eslint-disable-next-line no-control-regex
const UNPRINTABLE_IN_COMMAND = /[\u0000-\u001f\u007f-\u009f\\]/u;

/**
 * Personal-scope targets asked for repeatedly and not covered by `covered`.
 * A target the human rejected or revoked inside the window is not suggested:
 * a refusal is an answer, not demand.
 */
export function summarizeApprovalDelegationDemand(
  records: readonly DemandRecord[],
  covered: readonly ExternalOperationGrant[],
  now: Date
): ApprovalDelegationDemand[] {
  const since = now.getTime() - DELEGATION_DEMAND_WINDOW_MS;
  const groups = new Map<
    string,
    { demand: ApprovalDelegationDemand; pendingAt: number; rejected: boolean }
  >();
  for (const record of records) {
    if (record.scope?.tenant_slug) continue;
    const at = Date.parse(record.requestedAt);
    if (!Number.isFinite(at) || at < since || at > now.getTime()) continue;
    const grant = parseExternalOperationGrant(record.delegation_target);
    if (!grant || record.status === 'cancelled') continue;
    // Values reach a printed command; one that cannot be shown safely is skipped.
    if (Object.values(grant).some((value) => UNPRINTABLE_IN_COMMAND.test(String(value)))) continue;
    const key = JSON.stringify(Object.entries(grant).sort(([a], [b]) => a.localeCompare(b)));
    const group = groups.get(key) ?? {
      demand: { grant, requests: 0, pending_request_id: null },
      pendingAt: -Infinity,
      rejected: false,
    };
    group.demand.requests += 1;
    if (record.status === 'rejected' || record.revocation) group.rejected = true;
    if (
      record.status === 'pending' &&
      !isApprovalRequestExpired(record, now.getTime()) &&
      at > group.pendingAt
    ) {
      group.demand.pending_request_id = record.id;
      group.pendingAt = at;
    }
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter(
      ({ demand, rejected }) =>
        !rejected &&
        demand.requests >= DELEGATION_DEMAND_MIN_REQUESTS &&
        !covered.some((grant) => externalOperationGrantMatches(grant, demand.grant))
    )
    .map(({ demand }) => demand)
    .sort((a, b) => b.requests - a.requests);
}

const DELEGATION_PREVIEW_DAYS = 30;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The existing governed command that drafts this delegation. Both keep what
 * the active charter already grants; a human approves and applies the result.
 * `profileDir` is the active profile (a stance has its own): `--out` must be in it.
 */
export function approvalDelegationCommand(
  demand: ApprovalDelegationDemand,
  now: Date,
  profileDir = 'knowledge/personal'
): string {
  if (demand.pending_request_id)
    return `pnpm kyberion approvals --delegate ${shellQuote(demand.pending_request_id)}`;
  const { operation_id, ...fields } = demand.grant as unknown as Record<string, string>;
  const expires = new Date(now.getTime() + DELEGATION_PREVIEW_DAYS * 86_400_000).toISOString();
  const reviewed = shellQuote(`${profileDir}/delegation-preview-${now.getTime()}.json`);
  const preview = [
    'pnpm onboarding authority preview',
    `--grant ${shellQuote(operation_id)}`,
    ...Object.entries(fields).map(
      ([key, value]) => `--grant-field ${shellQuote(`${key}=${value}`)}`
    ),
    `--expires-at ${expires}`,
    `--out ${reviewed}`,
  ].join(' ');
  // `request` takes only a reviewed preview file, so the draft needs both steps.
  return `${preview} && pnpm onboarding authority request --file ${reviewed}`;
}
