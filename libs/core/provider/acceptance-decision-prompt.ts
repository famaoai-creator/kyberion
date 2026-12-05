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
 *
 * `done ok|tweak … --lessons-used <n>[,<n>…]|none` adds one line naming the
 * past lessons (titles from the session ledger only; no paths or ids) the
 * agent reports as helpful: Allow confirms them too, Deny records nothing
 * (host-session-lessons.ts). The card is built from the same plan the CLI
 * checks, and the ticket stores that plan's digest, so Allow confirms only
 * the set shown; when no set applies the card says lessons cannot be
 * confirmed there and the CLI refuses the command. The titles stay in the
 * dialog's reason: the command comment, which the audit chain records with
 * the command, never carries them.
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
import { findAcceptanceCandidate } from '../governance/acceptance-candidate-store.js';
import type { AcceptanceCandidate } from '../governance/acceptance-candidate.js';
import {
  hostLessonSession,
  lessonsCardSummary,
  type LessonsCardSummary,
} from '../knowledge/host-session-lessons.js';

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
      // `--decided-by relayed` names no human, so there is nothing to confirm.
      const decidedBy = statement.values['--decided-by'];
      if (decidedBy !== undefined && decidedBy !== 'relayed') return statement;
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

/**
 * `--confirm-candidate <id>` / `--reject-candidate <id>` carry their words in
 * the captured candidate, so the card shows the candidate's condition or
 * verdict. Null when there is none (the CLI then refuses anyway).
 */
function namedCandidate(statement: AcceptanceStatement): AcceptanceCandidate | null {
  const id = statement.values['--confirm-candidate'] ?? statement.values['--reject-candidate'];
  if (!id) return null;
  try {
    return findAcceptanceCandidate(id);
  } catch {
    return null;
  }
}

function cardParams(
  statement: AcceptanceStatement,
  ticket: AcceptanceHostPromptTicket | undefined,
  locale: SupportedLocale,
  candidate: AcceptanceCandidate | null = null
) {
  const word = statement.positional[0] ?? candidate?.verdict ?? '';
  const verdict = ACCEPTANCE_VERDICT_WORDS[word as keyof typeof ACCEPTANCE_VERDICT_WORDS];
  const stated =
    statement.command === 'done'
      ? verdict
        ? t(VERDICT_LABEL_KEYS[verdict]!, undefined, locale)
        : word || '-'
      : candidate?.text_withheld && statement.positional.length > 0
        ? t(
            'decision:acceptance_host_prompt_restated',
            { content: statement.positional.join(' ') },
            locale
          )
        : statement.positional.join(' ') || candidate?.text || '';
  // Dismissing records nothing: the card says so instead of reading as a record.
  const content =
    '--reject-candidate' in statement.values
      ? t(
          'decision:acceptance_host_prompt_reject_content',
          {
            content:
              stated ||
              (candidate?.text_withheld
                ? t('cli:explain_candidate_condition_withheld', undefined, locale)
                : '-'),
          },
          locale
        )
      : stated;
  return {
    kind: t(
      `decision:acceptance_host_prompt_kind_${statement.command}` as VocabularyKey,
      undefined,
      locale
    ),
    mission:
      oneLine(statement.values['--mission'], 80) ||
      (candidate?.target.scope === 'mission' ? candidate.target.mission_id : '') ||
      t('decision:acceptance_host_prompt_only_active', undefined, locale),
    content: oneLine(content, 400) || '-',
    summary: oneLine(statement.values['--summary'], 400) || '-',
    note: oneLine(statement.values['--note'], 400) || '-',
    decided_by: oneLine(statement.values['--decided-by'], 80) || '-',
    digest: ticket ? ticket.statementDigest.slice(0, 16) : '-',
  };
}

/** Verdict words lessons may go with (a rework or a rejection confirms none). */
const LESSON_VERDICT_WORDS: ReadonlySet<string> = new Set(['ok', 'tweak']);

/**
 * The lessons the card asks the person to confirm with the verdict:
 * undefined without `--lessons-used`, null when the flag cannot be confirmed
 * in this dialog (the CLI then refuses the command).
 */
function cardLessons(
  statement: AcceptanceStatement,
  host: { session: string; name: string }
): LessonsCardSummary | null | undefined {
  if (statement.command !== 'done') return undefined;
  const value = statement.values['--lessons-used'];
  if (value === undefined) return undefined;
  const word = statement.positional[0];
  if (
    (host.name !== 'claude' && host.name !== 'devin') ||
    (word !== undefined && !LESSON_VERDICT_WORDS.has(word))
  )
    return null;
  return lessonsCardSummary(hostLessonSession(host.name, host.session), value);
}

function lessonsLine(
  lessons: LessonsCardSummary | null | undefined,
  locale: SupportedLocale
): string {
  if (lessons === undefined) return '';
  const line =
    lessons === null
      ? t('decision:acceptance_host_prompt_lessons_unavailable', undefined, locale)
      : lessons.kind === 'none'
        ? t(
            'decision:acceptance_host_prompt_lessons_none',
            { count: String(lessons.count) },
            locale
          )
        : t(
            'decision:acceptance_host_prompt_lessons',
            { titles: lessons.titles.join('; ') },
            locale
          );
  return `\n${line}`;
}

/** Record the dialog and return what the person reads in it. */
export function prepareAcceptanceHostPrompt(
  statement: AcceptanceStatement,
  host: { session: string; name: string }
): ApprovalHostPrompt {
  // Planned before the ticket: the ticket binds the exact set the card shows.
  const lessons = cardLessons(statement, host);
  let ticket: AcceptanceHostPromptTicket | undefined;
  try {
    if (host.session)
      ticket = recordAcceptanceHostPrompt({
        statement,
        hostSession: host.session,
        host: host.name,
        ...(lessons !== undefined
          ? { lessons: { shown: lessons !== null, digest: lessons?.digest ?? null } }
          : {}),
      });
  } catch {
    // Without a ticket the CLI refuses to name a human; the dialog still shows.
  }
  const candidate = namedCandidate(statement);
  const ja = t(
    'decision:acceptance_host_prompt',
    cardParams(statement, ticket, 'ja', candidate),
    'ja'
  );
  const en = t(
    'decision:acceptance_host_prompt',
    cardParams(statement, ticket, 'en', candidate),
    'en'
  );
  return {
    reason: [ja + lessonsLine(lessons, 'ja'), en + lessonsLine(lessons, 'en')].join('\n\n'),
    title: oneLine(
      t(
        'decision:acceptance_host_prompt_title',
        cardParams(statement, ticket, 'ja', candidate),
        'ja'
      ),
      120
    ),
    comment: approvalCardComment(ja),
  };
}
