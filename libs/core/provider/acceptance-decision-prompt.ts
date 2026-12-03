/**
 * `kyberion done|goal … --decided-by user:<id>` from inside an agent session
 * goes through the host's own permission dialog (acceptance-host-prompt.ts).
 *
 * The PreToolUse hook finds the statement in the shell command, records a
 * ticket for its digest, and answers `ask` with a card naming the mission,
 * the verdict or condition, the note and the person, so the command runs only
 * when that person taps Allow. The card is built from the command's own words;
 * the CLI recomputes the digest from its argv, so a card that differs from
 * what runs never names a human.
 */
import {
  ACCEPTANCE_VERDICT_WORDS,
  acceptanceStatementFromArgv,
  recordAcceptanceHostPrompt,
  type AcceptanceCommand,
  type AcceptanceHostPromptTicket,
  type AcceptanceStatement,
} from '../governance/acceptance-host-prompt.js';
import { simpleCommands } from '../shell/shell-command-normalize.js';
import { t } from '../localization/t.js';
import type { SupportedLocale } from '../localization/locale.js';
import type { VocabularyKey } from '../knowledge/vocabulary-keys.generated.js';
import { approvalCardComment, type ApprovalHostPrompt } from './approval-decision-prompt.js';

const CLI_ENTRY_WORD = /^kyberion(?:_cli_entry)?(?:\.(?:ts|js|mjs|cjs))?$/u;
const COMMANDS = new Set<AcceptanceCommand>(['done', 'goal']);

/** The acceptance statement a shell command would record as a person's, or null. */
export function acceptanceStatementInCommand(command: string): AcceptanceStatement | null {
  for (const cmd of simpleCommands(command)) {
    const words = [cmd.executable, ...cmd.args];
    for (let i = 0; i < words.length - 1; i += 1) {
      const entry = words[i]!.split('/').pop() ?? '';
      const sub = words[i + 1] as AcceptanceCommand;
      if (!CLI_ENTRY_WORD.test(entry) || !COMMANDS.has(sub)) continue;
      const statement = acceptanceStatementFromArgv(sub, words.slice(i + 2));
      if ('--decided-by' in statement.values) return statement;
    }
  }
  return null;
}

function oneLine(text: string | undefined, max: number): string {
  const value = (text ?? '').replace(/\s+/gu, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

const VERDICT_LABEL_KEYS: Record<string, VocabularyKey> = {
  accepted: 'cli:verdict_accepted',
  accepted_with_edits: 'cli:verdict_accepted_with_edits',
  reworked: 'cli:verdict_reworked',
  rejected: 'cli:verdict_rejected',
};

function cardParams(
  statement: AcceptanceStatement,
  ticket: AcceptanceHostPromptTicket | undefined,
  locale: SupportedLocale
) {
  const word = statement.positional[0] ?? '';
  const verdict = ACCEPTANCE_VERDICT_WORDS[word as keyof typeof ACCEPTANCE_VERDICT_WORDS];
  const content =
    statement.command === 'done'
      ? verdict
        ? t(VERDICT_LABEL_KEYS[verdict]!, undefined, locale)
        : word || '-'
      : statement.positional.join(' ');
  return {
    kind: t(
      `decision:acceptance_host_prompt_kind_${statement.command}` as VocabularyKey,
      undefined,
      locale
    ),
    mission:
      oneLine(statement.values['--mission'], 80) ||
      t('decision:acceptance_host_prompt_only_active', undefined, locale),
    content: oneLine(content, 400) || '-',
    summary: oneLine(statement.values['--summary'], 400) || '-',
    note: oneLine(statement.values['--note'], 400) || '-',
    decided_by: oneLine(statement.values['--decided-by'], 80) || '-',
    digest: ticket ? ticket.statementDigest.slice(0, 16) : '-',
  };
}

/** Record the dialog and return what the person reads in it. */
export function prepareAcceptanceHostPrompt(
  statement: AcceptanceStatement,
  host: { session: string; name: string }
): ApprovalHostPrompt {
  let ticket: AcceptanceHostPromptTicket | undefined;
  try {
    if (host.session)
      ticket = recordAcceptanceHostPrompt({
        statement,
        hostSession: host.session,
        host: host.name,
      });
  } catch {
    // Without a ticket the CLI refuses to name a human; the dialog still shows.
  }
  const ja = t('decision:acceptance_host_prompt', cardParams(statement, ticket, 'ja'), 'ja');
  const en = t('decision:acceptance_host_prompt', cardParams(statement, ticket, 'en'), 'en');
  return {
    reason: [ja, en].join('\n\n'),
    title: oneLine(
      t('decision:acceptance_host_prompt_title', cardParams(statement, ticket, 'ja'), 'ja'),
      120
    ),
    comment: approvalCardComment(ja),
  };
}
