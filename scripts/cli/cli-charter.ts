/**
 * `pnpm kyberion charter propose [options] [--why "<reason>"] [--json]`
 * `pnpm kyberion charter show [--tenant <slug>] [--json]`
 *
 * Harness accountability kernel P4: the agent drafts the charter it needs and
 * the accountable human signs it once. A draft carries no authority — it is a
 * validated `CharterForm` stored as the scope's pending proposal, with the
 * exact statement the human will be shown. Acceptance stays with the
 * authenticated human on a signed-in surface (Concierge › Settings ›
 * accountability charter); nothing here accepts, widens or grants anything.
 *
 * Defaults are the narrowest charter: personal scope, no money, no external
 * effects, 30 days. Every widening is an explicit option the human will read.
 */
import { withExecutionContext } from '@agent/core/authority';
import type { SupportedLocale } from '@agent/core/locale';
import { t } from '@agent/core/t';
import { resolveOperatorDisplayName } from '@agent/core/surface/operator-identity';
import {
  readPendingProposal,
  submitCharterProposal,
  type CharterProposal,
} from '@agent/core/governance/charter-proposal';
import {
  renderAcceptanceStatement,
  requiredReputationalClass,
} from '@agent/core/governance/charter-service';
import { ScriptExitError } from '../lib/harness.js';

export const CHARTER_USAGE = `Usage:
  pnpm kyberion charter propose [--tenant <slug>] [--per-action N] [--per-day N] [--per-month N]
                                [--max-loss N] [--allow-spend] [--allow-outbound] [--decision <type>]...
                                [--operation '<grant json>']... [--days N] [--why "<reason>"] [--actor <id>] [--json]
  pnpm kyberion charter show [--tenant <slug>] [--json]

propose  Draft the charter you need for the accountable human to sign once. Without options it
         is the narrowest charter (personal scope, no money, no external effects, 30 days); each
         option widens it and appears in the statement the human signs. A draft grants nothing.
         The draft carries no public read, so --operation grants are still denied at use.
show     The pending draft and the exact statement to sign.`;

const VALUE_FLAGS = new Set([
  '--tenant',
  '--per-action',
  '--per-day',
  '--per-month',
  '--max-loss',
  '--decision',
  '--operation',
  '--days',
  '--why',
  '--actor',
]);
const REPEATABLE = new Set(['--decision', '--operation']);
const BOOLEAN_FLAGS = new Set(['--allow-spend', '--allow-outbound', '--json']);

interface Parsed {
  sub: string | undefined;
  values: Map<string, string>;
  lists: Map<string, string[]>;
  flags: Set<string>;
}

function parse(argv: string[]): Parsed {
  const parsed: Parsed = { sub: undefined, values: new Map(), lists: new Map(), flags: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === undefined || value === '--verbose') continue;
    if (value === '--help' || value === '-h') parsed.flags.add('--help');
    else if (BOOLEAN_FLAGS.has(value)) parsed.flags.add(value);
    else if (VALUE_FLAGS.has(value)) {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('--') && value !== '--operation'))
        throw new ScriptExitError(1, `${value} needs a value.\n\n${CHARTER_USAGE}`);
      if (REPEATABLE.has(value))
        parsed.lists.set(value, [...(parsed.lists.get(value) ?? []), next]);
      else parsed.values.set(value, next);
      i += 1;
    } else if (value.startsWith('--')) {
      throw new ScriptExitError(1, `Unknown option: ${value}\n\n${CHARTER_USAGE}`);
    } else if (parsed.sub === undefined) parsed.sub = value;
    else throw new ScriptExitError(1, `Unexpected argument: ${value}\n\n${CHARTER_USAGE}`);
  }
  return parsed;
}

function wholeNumber(parsed: Parsed, flag: string, fallback: number): number {
  const raw = parsed.values.get(flag);
  if (raw === undefined) return fallback;
  if (!/^\d+$/u.test(raw)) throw new ScriptExitError(1, `${flag} must be a whole number`);
  return Number(raw);
}

function operationId(grant: unknown): string {
  const id = grant && typeof grant === 'object' ? Reflect.get(grant, 'operation_id') : undefined;
  return typeof id === 'string' ? id : '';
}

/** The raw form a proposal is built from; `parseCharterForm` validates it. */
export function buildProposedCharterForm(parsed: Parsed): Record<string, unknown> {
  const perDay = wholeNumber(parsed, '--per-day', 0);
  const operations = (parsed.lists.get('--operation') ?? []).map((json) => {
    try {
      return JSON.parse(json) as unknown;
    } catch {
      throw new ScriptExitError(1, `--operation must be a JSON grant, got: ${json}`);
    }
  });
  return {
    scope_kind: parsed.values.has('--tenant') ? 'organization' : 'person',
    tenant_slug: parsed.values.get('--tenant') ?? '',
    per_action: wholeNumber(parsed, '--per-action', 0),
    per_day: perDay,
    per_month: wholeNumber(parsed, '--per-month', perDay),
    max_loss_per_incident: wholeNumber(parsed, '--max-loss', 0),
    allow_named_spend: parsed.flags.has('--allow-spend'),
    allow_customer_outbound: parsed.flags.has('--allow-outbound'),
    delegated_decisions: parsed.lists.get('--decision') ?? [],
    external_operations: operations,
    expires_in_days: wholeNumber(parsed, '--days', 30),
    reputational_class_max: requiredReputationalClass({
      operation_ids: operations.map((grant) => operationId(grant)),
      delegated_decisions: parsed.lists.get('--decision') ?? [],
      allow_customer_outbound: parsed.flags.has('--allow-outbound'),
    }),
    deputies: [],
  };
}

function statementFor(proposal: CharterProposal, now: Date): string {
  return renderAcceptanceStatement({
    form: proposal.form,
    // The real accountable id is bound at acceptance, where the statement is
    // recomputed and its digest checked; this is the text the human will read.
    accountableId: 'user:<you>',
    displayName: resolveOperatorDisplayName('<you>'),
    now,
  });
}

function render(proposal: CharterProposal, now: Date, locale: SupportedLocale, json: boolean) {
  if (json) return JSON.stringify({ proposal, statement: statementFor(proposal, now) }, null, 2);
  return [
    t(
      'cli:charter_proposal_title',
      {
        scope:
          proposal.form.scope_kind === 'person'
            ? t('cli:now_scope_person', undefined, locale)
            : t('cli:now_scope_organization', { tenant: proposal.tenant_slug }, locale),
        by: proposal.proposed_by,
      },
      locale
    ),
    ...(proposal.note ? [t('cli:charter_proposal_why', { why: proposal.note }, locale)] : []),
    '',
    statementFor(proposal, now),
    '',
    t('cli:charter_proposal_sign', undefined, locale),
  ].join('\n');
}

export async function runCharterCommand(
  argv: string[],
  print: (text: string) => void,
  deps: { locale?: SupportedLocale; now?: Date; rootDir?: string } = {}
) {
  const parsed = parse(argv);
  const locale = deps.locale ?? 'en';
  const now = deps.now ?? new Date();
  const options = deps.rootDir ? { rootDir: deps.rootDir } : {};
  if (parsed.flags.has('--help') || parsed.sub === undefined) {
    print(CHARTER_USAGE);
    return undefined;
  }
  if (parsed.sub === 'propose') {
    const form = buildProposedCharterForm(parsed);
    const result = withExecutionContext('mission_controller', () =>
      submitCharterProposal(
        {
          form,
          proposedBy: parsed.values.get('--actor') ?? 'agent',
          proposedByName: parsed.values.get('--actor') ?? 'agent',
          proposedByKind: 'agent',
          note: parsed.values.get('--why'),
          now,
        },
        options
      )
    );
    if (result.ok === false) throw new ScriptExitError(1, `[charter] ${result.error}`);
    print(render(result.proposal, now, locale, parsed.flags.has('--json')));
    return result.proposal;
  }
  if (parsed.sub === 'show') {
    const proposal = withExecutionContext('mission_controller', () =>
      readPendingProposal(parsed.values.get('--tenant') ?? '', options)
    );
    if (!proposal) {
      print(
        parsed.flags.has('--json')
          ? JSON.stringify({ proposal: null }, null, 2)
          : t('cli:charter_proposal_none', undefined, locale)
      );
      return null;
    }
    print(render(proposal, now, locale, parsed.flags.has('--json')));
    return proposal;
  }
  throw new ScriptExitError(1, `Unknown charter command: ${parsed.sub}\n\n${CHARTER_USAGE}`);
}
