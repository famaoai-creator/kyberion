/**
 * What happens to the lessons prompt-time recall showed a direct host session
 * (MSN-MEMORY-REACH B2), on top of the session ledger of host-session-recall.ts.
 *
 *  - opened: the session read a delivered record — Claude Code's Read tool
 *    (PostToolUse hook) or, in Codex, a shell read (`cat`, `sed`, `head`,
 *    `tail`, `less`, `nl`, `kyberion read`) parsed with the shell normalizer.
 *    Recorded once per session and record through `recordKnowledgeOpened`.
 *    Opening is never using. Hook path: every failure is debug-logged and
 *    swallowed.
 *  - confirmed used: a person says which lessons helped inside `kyberion done
 *    --lessons-used <n>[,<n>…]|none`. The statement goes through the host's own
 *    permission dialog (acceptance-host-prompt.ts, whose digest covers the
 *    flag) or is typed by the person in their own terminal. An agent's word
 *    never counts: `--decided-by relayed` is refused for lessons, and deny or
 *    silence records nothing. The dialog's ticket carries the digest of the
 *    exact lesson set the card showed ({@link lessonsSetDigest}); the CLI
 *    records lessons only against that digest. Lessons are resolved once per
 *    session.
 *
 * Path matching: the read path is resolved against the hook's cwd, realpath'd
 * (fail open: the unresolved path only when realpath fails), cut at a `knowledge/` segment (so another worktree of the same
 * repository matches) and compared case-folded per platform-facts with the
 * session ledger, under the scope the ledger was frozen with. A tenant
 * session's rows land in its own partition only.
 */
import * as path from 'node:path';
import { createLogger } from '../logger.js';
import { pathResolver } from '../path-resolver.js';
import { safeRealpath } from '../secure-io.js';
import {
  normalizePathForPlatformCompare,
  platformFacts,
  type PlatformFacts,
} from '../platform-facts.js';
import {
  DEVIN_HOST_SESSION_PREFIX,
  hostSessionFromEnv,
} from '../governance/approval-host-prompt.js';
import { detectCliAgentPrincipal } from '../governance/cli-operator-principal.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import { sha256Hex } from '../foundation/hash.js';
import { scannableUnits, simpleCommands } from '../shell/shell-command-normalize.js';
import {
  findDeliveredKnowledgeRefs,
  recordExplicitKnowledgeNotUsed,
  recordExplicitKnowledgeUse,
  recordKnowledgeOpened,
  type ExplicitKnowledgeUseResult,
  type KnowledgeUseConfirmation,
} from './knowledge-feedback-loop.js';
import {
  HOST_SESSION_RECALL_SCOPE,
  HOST_SESSION_RECIPIENT_KIND,
  hostMemorySessionKey,
  hostSessionLedgerFile,
  readHostSessionLedger,
  resolveHostSessionRecallBinding,
  sanitizeRecallText,
  withHostSessionLedgerLock,
  writeHostSessionLedger,
  type HostSessionLedger,
  type HostSessionLedgerItem,
  type HostSessionRecallHost,
} from './host-session-recall.js';
import type { MemoryScopeEnvelope } from './memory-scope.js';

const logger = createLogger('host-session-lessons');

/** The hook path never waits long on a lock: a missed `opened` costs only a count. */
const HOOK_LOCK_TIMEOUT_MS = 500;
const CARD_TITLE_MAX_CHARS = 80;
const MAX_ORDINAL_DIGITS = /^[1-9][0-9]{0,3}$/;

/** A direct host session whose ledger recall keeps. */
export interface HostLessonSession {
  host: HostSessionRecallHost;
  /** `<host>-<id>` (host-session-recall.ts `hostMemorySessionKey`). */
  sessionKey: string;
}

/**
 * The session as a hook names it: the raw id for Claude Code and Codex, the
 * namespaced `devin:<id>` (or the raw id) for Devin.
 */
export function hostLessonSession(
  host: HostSessionRecallHost,
  hostSession: unknown
): HostLessonSession | null {
  let raw = typeof hostSession === 'string' ? hostSession.trim() : '';
  if (host === 'devin' && raw.startsWith(DEVIN_HOST_SESSION_PREFIX))
    raw = raw.slice(DEVIN_HOST_SESSION_PREFIX.length);
  const sessionKey = hostMemorySessionKey(host, raw);
  return sessionKey ? { host, sessionKey } : null;
}

/** Hosts a person may name explicitly in `KYBERION_HOST_SESSION` from their own terminal. */
const TERMINAL_NAMED_HOSTS = ['claude', 'codex', 'devin'] as const;

/**
 * The session a command runs in, from its environment
 * (`hostSessionFromEnv`): Claude Code or Devin. In a person's own terminal
 * (no agent detected) `KYBERION_HOST_SESSION=<host>:<id>` may also name a
 * Claude Code, Codex or Devin session explicitly — the only way to confirm a
 * Codex session's lessons, since Codex has no permission dialog. Inside an
 * agent session only the host's own session counts. Null for hosts recall
 * does not serve here (Cursor) and wherever no host session is known.
 */
export function hostLessonSessionFromEnv(
  env: Record<string, string | undefined> = process.env
): HostLessonSession | null {
  const raw = hostSessionFromEnv(env);
  if (!raw) return null;
  if (raw.startsWith(DEVIN_HOST_SESSION_PREFIX)) return hostLessonSession('devin', raw);
  if (!raw.includes(':')) return hostLessonSession('claude', raw);
  if (detectCliAgentPrincipal(env)) return null;
  for (const host of TERMINAL_NAMED_HOSTS)
    if (raw.startsWith(`${host}:`)) return hostLessonSession(host, raw.slice(host.length + 1));
  return null;
}

/** The session's ledger under the scope it was frozen with, and where it lives. */
export interface FrozenSessionLedger {
  session: HostLessonSession;
  scope: MemoryScopeEnvelope;
  ledger: HostSessionLedger;
  file: string;
}

/**
 * Opens the session's ledger without changing it: the public pin, or — for a
 * session pinned to the tenant lane — the ledger in the partition of the
 * tenant the session is bound to now (server-side binding). Null when there
 * is none, or the binding no longer names a tenant holding this session's
 * ledger (never another tenant's partition).
 */
export function openFrozenSessionLedger(session: HostLessonSession): FrozenSessionLedger | null {
  const publicScope: MemoryScopeEnvelope = { ...HOST_SESSION_RECALL_SCOPE };
  const pin = readHostSessionLedger(session.sessionKey, publicScope);
  if (!pin) return null;
  if ((pin.lane ?? 'public') === 'public')
    return {
      session,
      scope: publicScope,
      ledger: pin,
      file: hostSessionLedgerFile(session.sessionKey, publicScope),
    };
  const binding = resolveHostSessionRecallBinding();
  if (binding.kind !== 'bound') return null;
  const scope: MemoryScopeEnvelope = { tier: 'confidential', tenant_slug: binding.tenantSlug };
  const ledger = readHostSessionLedger(session.sessionKey, scope);
  return ledger
    ? { session, scope, ledger, file: hostSessionLedgerFile(session.sessionKey, scope) }
    : null;
}

/** Re-reads the ledger under its lock, applies `change`, and saves when it returns true. */
function updateLedger(
  frozen: FrozenSessionLedger,
  change: (ledger: HostSessionLedger) => boolean,
  timeoutMs?: number
): boolean {
  return withHostSessionLedgerLock(
    frozen.file,
    () => {
      const ledger = readHostSessionLedger(frozen.session.sessionKey, frozen.scope);
      if (!ledger || !change(ledger)) return false;
      writeHostSessionLedger(ledger, frozen.scope);
      return true;
    },
    timeoutMs
  );
}

// ─── Opened ──────────────────────────────────────────────────────────────────

/**
 * Repository-relative tails of a read path, one per `knowledge/` segment
 * (`knowledge/…`), after resolving it against `cwd` and through realpath.
 * Only the realpath is cut, so a symlink named `knowledge/…` pointing
 * elsewhere never matches; the unresolved path is used only when realpath
 * fails (fail open: another worktree still matches by its tail).
 */
export function knowledgePathTails(
  filePath: string,
  cwd?: string,
  facts: PlatformFacts = platformFacts
): string[] {
  const given = filePath.trim();
  if (!given) return [];
  const base = cwd && path.isAbsolute(cwd) ? cwd : pathResolver.rootDir();
  const absolute = path.resolve(base, given);
  let real = absolute;
  try {
    real = safeRealpath(absolute);
  } catch {
    // Fail open: outside this checkout (another worktree) or unresolvable.
  }
  const tails: string[] = [];
  const segments = real.replaceAll('\\', '/').split('/');
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    if (normalizePathForPlatformCompare(segments[i]!, facts) !== 'knowledge') continue;
    tails.push(['knowledge', ...segments.slice(i + 1)].join('/'));
  }
  return tails;
}

/** Ledger items whose path equals one of the tails, case-folded per platform. */
export function matchDeliveredItems(
  ledger: Pick<HostSessionLedger, 'items'>,
  tails: readonly string[],
  facts: PlatformFacts = platformFacts
): HostSessionLedgerItem[] {
  const wanted = new Set(tails.map((tail) => normalizePathForPlatformCompare(tail, facts)));
  return ledger.items.filter((item) =>
    wanted.has(normalizePathForPlatformCompare(item.path, facts))
  );
}

export interface HostSessionOpenedInput {
  host: HostSessionRecallHost;
  /** As the hook received it (Devin may be namespaced). */
  hostSession: unknown;
  filePaths: readonly string[];
  /** The hook payload's cwd; relative paths resolve against it. */
  cwd?: unknown;
  /** Test seam. */
  facts?: PlatformFacts;
  /** Test seam: clock in epoch ms. */
  now?: () => number;
}

export interface HostSessionOpenedResult {
  /** Records marked opened by this call. */
  recorded: number;
  skipped?: 'no_session' | 'no_ledger' | 'not_delivered' | 'already_opened' | 'error';
}

/**
 * Marks delivered records the session just read as opened: once per session
 * and record, in the session ledger's frozen scope. Never throws.
 */
export function recordHostSessionOpened(input: HostSessionOpenedInput): HostSessionOpenedResult {
  try {
    const session = hostLessonSession(input.host, input.hostSession);
    if (!session) return { recorded: 0, skipped: 'no_session' };
    const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
    const tails = input.filePaths.flatMap((filePath) =>
      knowledgePathTails(filePath, cwd, input.facts)
    );
    if (tails.length === 0) return { recorded: 0, skipped: 'not_delivered' };
    const frozen = openFrozenSessionLedger(session);
    if (!frozen) return { recorded: 0, skipped: 'no_ledger' };
    if (matchDeliveredItems(frozen.ledger, tails, input.facts).length === 0)
      return { recorded: 0, skipped: 'not_delivered' };
    const at = new Date((input.now ?? Date.now)()).toISOString();
    let recorded = 0;
    let marked = 0;
    updateLedger(
      frozen,
      (ledger) => {
        for (const item of matchDeliveredItems(ledger, tails, input.facts)) {
          if (item.opened_at) continue;
          try {
            const opened = recordKnowledgeOpened({
              missionId: `session:${session.sessionKey}`,
              taskId: session.sessionKey,
              recipientKind: HOST_SESSION_RECIPIENT_KIND,
              documentPath: item.path,
              ...(item.snapshot_sha ? { snapshotSha: item.snapshot_sha } : {}),
              ...(item.delivery_id ? { deliveryId: item.delivery_id } : {}),
              scope: { ...frozen.scope },
              at,
              lockTimeoutMs: HOOK_LOCK_TIMEOUT_MS,
            });
            item.opened_at = at;
            marked += 1;
            if (opened.status === 'recorded') recorded += 1;
          } catch (error) {
            logger.debug(`[host-session-lessons] opened not recorded — ${String(error)}`);
          }
        }
        return marked > 0;
      },
      HOOK_LOCK_TIMEOUT_MS
    );
    return recorded > 0 ? { recorded } : { recorded: 0, skipped: 'already_opened' };
  } catch (error) {
    logger.debug(`[host-session-lessons] opened skipped — ${String(error)}`);
    return { recorded: 0, skipped: 'error' };
  }
}

/** Shell commands that read a file named by their operands. */
const SHELL_READERS: ReadonlySet<string> = new Set(['cat', 'sed', 'head', 'tail', 'less', 'nl']);
const PLAIN_WORD = /^[A-Za-z0-9_./:=@%+,-]+$/;

/** A Codex `tool_input.command`: a string, or an argv array quoted back into one. */
function shellCommandText(command: unknown): string {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.every((word) => typeof word === 'string')) return '';
  return (command as string[])
    .map((word) => (PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`))
    .join(' ');
}

/**
 * Operands of the read commands in a shell command (`cat`, `sed`, `head`,
 * `tail`, `less`, `nl`, `kyberion read`), found through the shell normalizer
 * (wrappers, pipelines and `sh -c` payloads included). Options are dropped;
 * the ledger decides which operands are delivered records.
 */
export function shellReadOperands(command: unknown): string[] {
  const text = shellCommandText(command);
  if (!text.toLowerCase().includes('knowledge')) return [];
  const operands = new Set<string>();
  for (const unit of scannableUnits(text)) {
    for (const cmd of simpleCommands(unit)) {
      let words: string[] = [];
      if (SHELL_READERS.has(cmd.executable)) words = cmd.args;
      else if (cmd.executable === 'kyberion' && cmd.args[0] === 'read') words = cmd.args.slice(1);
      else if (
        (cmd.executable === 'pnpm' || cmd.executable === 'npx') &&
        cmd.args[0] === 'kyberion' &&
        cmd.args[1] === 'read'
      )
        words = cmd.args.slice(2);
      for (const word of words) if (word && !word.startsWith('-')) operands.add(word);
    }
  }
  return [...operands];
}

// ─── Confirmed used ──────────────────────────────────────────────────────────

/** `--lessons-used` value: session-local ordinals from the injected block, or `none`. */
export type LessonsUsedSpec = { kind: 'none' } | { kind: 'ordinals'; ordinals: number[] };

export type LessonsRefusal =
  | 'invalid'
  | 'duplicate_ordinal'
  | 'no_session'
  | 'no_lessons'
  | 'already_resolved'
  | 'unknown_ordinal'
  | 'not_delivered';

export class LessonsRefusedError extends Error {
  constructor(
    readonly refusal: LessonsRefusal,
    readonly detail: string
  ) {
    super(`[LESSONS_USED_REFUSED] ${refusal}: ${detail}`);
    this.name = 'LessonsRefusedError';
  }
}

/** Parses `none` or `1,3`; throws {@link LessonsRefusedError} on anything else or a duplicate. */
export function parseLessonsUsed(value: string): LessonsUsedSpec {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === 'none') return { kind: 'none' };
  const ordinals: number[] = [];
  for (const part of trimmed.split(',')) {
    const word = part.trim();
    if (!MAX_ORDINAL_DIGITS.test(word))
      throw new LessonsRefusedError(
        'invalid',
        `"${value}" — use the lesson numbers shown in this session (e.g. 1,3) or none`
      );
    const ordinal = Number(word);
    if (ordinals.includes(ordinal))
      throw new LessonsRefusedError('duplicate_ordinal', `lesson ${ordinal} is listed twice`);
    ordinals.push(ordinal);
  }
  return { kind: 'ordinals', ordinals };
}

/** What a person is asked to confirm, checked against the session ledger. */
export interface HostSessionLessonsPlan {
  frozen: FrozenSessionLedger;
  spec: LessonsUsedSpec;
  /** Items to record as used (ordinals), or every delivered item as not used (`none`). */
  items: HostSessionLedgerItem[];
  /** {@link lessonsSetDigest} of this exact set: the dialog ticket must carry the same. */
  digest: string;
}

/**
 * Digest of the exact lesson set a statement resolves to — session, the
 * ledger's frozen scope, used or none, and each record's path and snapshot. The dialog card is built from
 * the same plan and its ticket stores this digest, so a person's Allow
 * confirms only the set they were shown.
 */
export function lessonsSetDigest(
  session: HostLessonSession,
  /** The frozen scope key of the ledger the set was read from. */
  scopeKey: string,
  spec: LessonsUsedSpec,
  items: readonly HostSessionLedgerItem[]
): string {
  return sha256Hex(
    canonicalJson({
      session: session.sessionKey,
      scope_key: scopeKey,
      kind: spec.kind,
      lessons: items.map((item) => ({ path: item.path, snapshot_sha: item.snapshot_sha })),
    })
  );
}

function reference(item: HostSessionLedgerItem): string {
  return item.snapshot_sha ? `${item.path}@${item.snapshot_sha}` : item.path;
}

/**
 * Checks every precondition of the writers before anything is spent (the
 * host dialog ticket included): the session has a ledger with lessons, they
 * were not resolved yet, each ordinal names a lesson delivered in this
 * session, and each lesson's delivery receipt exists under the frozen scope.
 * Throws {@link LessonsRefusedError}.
 */
export function planHostSessionLessons(
  session: HostLessonSession | null,
  value: string
): HostSessionLessonsPlan {
  const spec = parseLessonsUsed(value);
  if (!session)
    throw new LessonsRefusedError(
      'no_session',
      'no Claude Code or Devin session is known to this command, so its lessons cannot be found'
    );
  const frozen = openFrozenSessionLedger(session);
  if (!frozen || frozen.ledger.items.length === 0)
    throw new LessonsRefusedError('no_lessons', 'no past lessons were shown in this session');
  if (frozen.ledger.lessons_resolved_at)
    throw new LessonsRefusedError(
      'already_resolved',
      `this session's lessons were already confirmed at ${frozen.ledger.lessons_resolved_at}`
    );
  const items =
    spec.kind === 'none'
      ? [...frozen.ledger.items]
      : spec.ordinals.map((ordinal) => {
          const item = frozen.ledger.items.find((candidate) => candidate.ordinal === ordinal);
          if (!item)
            throw new LessonsRefusedError(
              'unknown_ordinal',
              `lesson ${ordinal} was not shown in this session`
            );
          return item;
        });
  const delivered = new Set(
    findDeliveredKnowledgeRefs({
      missionId: `session:${session.sessionKey}`,
      taskId: session.sessionKey,
      scope: frozen.scope,
      recipientKind: HOST_SESSION_RECIPIENT_KIND,
    }).map((ref) => `${ref.path}@${ref.snapshot?.sha256 ?? ''}`)
  );
  for (const item of items)
    if (!delivered.has(`${item.path}@${item.snapshot_sha}`))
      throw new LessonsRefusedError(
        'not_delivered',
        `lesson ${item.ordinal} has no delivery receipt for this session`
      );
  return {
    frozen,
    spec,
    items,
    digest: lessonsSetDigest(session, frozen.ledger.scope_key, spec, items),
  };
}

export interface HostSessionLessonsOutcome {
  /** Lessons a person's confirmation now stands on (`ordinals`: used, `none`: not used). */
  recorded: number;
  status: 'used' | 'not_used';
  /** References a writer did not accept (left unresolved for a retry). */
  failed: string[];
  /**
   * References already recorded as used without a person's confirmation (an
   * earlier agent report): left as they are, neither marked confirmed nor
   * counted.
   */
  unconfirmed: string[];
}

/**
 * Records a planned resolution a person confirmed: explicit use (or non-use
 * for `none`) bound to the session's deliveries and the person, then marks
 * the session's lessons resolved. Idempotent per session, record and version.
 */
export function applyHostSessionLessons(
  plan: HostSessionLessonsPlan,
  confirmedBy: KnowledgeUseConfirmation,
  now: () => number = Date.now
): HostSessionLessonsOutcome {
  const { session, scope } = plan.frozen;
  const write = {
    missionId: `session:${session.sessionKey}`,
    reportTaskId: session.sessionKey,
    scope: { ...scope },
    delivery: { recipientKind: HOST_SESSION_RECIPIENT_KIND, taskId: session.sessionKey },
    references: plan.items.map(reference),
    confirmedBy,
  };
  const status = plan.spec.kind === 'none' ? 'not_used' : 'used';
  const results: ExplicitKnowledgeUseResult[] =
    status === 'used' ? recordExplicitKnowledgeUse(write) : recordExplicitKnowledgeNotUsed(write);
  // Confirmed only when the receipt itself carries the person's confirmation —
  // the same condition that moves `confirmed_used_count`, so the ledger and
  // the aggregate never disagree.
  const stands = (result: ExplicitKnowledgeUseResult) =>
    result.status === 'recorded' || result.status === 'already_recorded';
  const accepted = new Set(
    results.filter((result) => stands(result) && result.confirmed).map((r) => r.reference)
  );
  const unconfirmed = results
    .filter((result) => stands(result) && !result.confirmed)
    .map((result) => result.reference);
  const failed = results.filter((result) => !stands(result)).map((result) => result.reference);
  const at = new Date(now()).toISOString();
  updateLedger(plan.frozen, (ledger) => {
    for (const item of ledger.items) {
      if (!accepted.has(reference(item))) continue;
      item.confirmed = status;
      item.confirmed_at = at;
    }
    if (failed.length === 0) ledger.lessons_resolved_at = at;
    return true;
  });
  return { recorded: accepted.size, status, failed, unconfirmed };
}

/**
 * What the host dialog card says about `--lessons-used` (titles only, no
 * paths or ids) and the digest of that exact set for the dialog's ticket.
 */
export type LessonsCardSummary = (
  { kind: 'used'; titles: string[] } | { kind: 'none'; count: number }
) & { digest: string };

/**
 * The card's lesson facts for `--lessons-used <value>` in this host session,
 * built from the same plan the CLI checks ({@link planHostSessionLessons}), or
 * null when the CLI would refuse it — then the card says the lessons cannot
 * be confirmed there and the ticket carries no lesson set.
 */
export function lessonsCardSummary(
  session: HostLessonSession | null,
  value: string
): LessonsCardSummary | null {
  try {
    const plan = planHostSessionLessons(session, value);
    if (plan.spec.kind === 'none')
      return { kind: 'none', count: plan.items.length, digest: plan.digest };
    const titles = plan.items.map((item) => {
      const title = sanitizeRecallText(item.title);
      return title.length > CARD_TITLE_MAX_CHARS
        ? `${title.slice(0, CARD_TITLE_MAX_CHARS - 1).trimEnd()}…`
        : title || `#${item.ordinal}`;
    });
    return { kind: 'used', titles, digest: plan.digest };
  } catch {
    return null;
  }
}

// ─── `kyberion now` hint ─────────────────────────────────────────────────────

/**
 * Lessons shown in this session that a person has not resolved yet, or null.
 * Read-only: `kyberion now` shows the hint whenever it applies.
 */
export function pendingLessonsHint(
  env: Record<string, string | undefined> = process.env
): { count: number } | null {
  try {
    const session = hostLessonSessionFromEnv(env);
    if (!session) return null;
    const frozen = openFrozenSessionLedger(session);
    if (!frozen) return null;
    const { ledger } = frozen;
    if (ledger.items.length === 0 || ledger.lessons_resolved_at) return null;
    return { count: ledger.items.length };
  } catch {
    return null;
  }
}
