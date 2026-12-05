/**
 * UserPromptSubmit side of conversational acceptance capture (harness
 * accountability kernel D3): when the person's prompt states an acceptance
 * condition or a verdict, keep it as an unconfirmed candidate in the audit
 * chain (acceptance-candidate-store.ts). `kyberion now` then asks one
 * confirmation question; nothing becomes official without it.
 *
 * A verdict is captured only when its target is waiting for one (the one
 * delivered mission checked by `human_acceptance` with no verdict yet, or a
 * session condition with no verdict after it) and no candidate of this
 * session for that target is still waiting for confirmation — so the
 * person's "OK" to a confirmation question never turns into a verdict.
 *
 * Never fails the prompt: every error is swallowed and logged at debug.
 * Never stores the prompt: only the detected candidate text, capped, and no
 * text at all when the work is not public (a tenant is bound, the process
 * tier is not public, or an in-progress mission is not public or unreadable).
 */
import * as path from 'node:path';
import { logger } from '../core.js';
import { withExecutionContext } from '../authority.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { currentExecutionScope } from '../foundation/execution-scope.js';
import { isBoundTenantInvalid, resolveProjectScope } from '../foundation/project-scope-env.js';
import { pathResolver } from '../path-resolver.js';
import { listMissionsInSearchDirs, loadState } from '../mission/mission-state.js';
import { loadMissionManagementConfig } from '../mission/mission-management-config.js';
import { missionDirectoryTier } from '../governance/work-lane.js';
import { auditChain } from '../governance/audit-chain.js';
import { deriveVerdictState } from '../governance/operator-now.js';
import {
  SESSION_ACCEPTANCE_CONDITION_ACTION,
  SESSION_ACCEPTANCE_VERDICT_ACTION,
} from '../mission/mission-acceptance.js';
import {
  detectAcceptanceCandidate,
  projectAcceptanceCandidates,
  type AcceptanceCandidatePolicy,
  type AcceptanceCandidateTarget,
} from '../governance/acceptance-candidate.js';
import {
  loadAcceptanceCandidatePolicy,
  recordAcceptanceCandidate,
} from '../governance/acceptance-candidate-store.js';

export interface AcceptanceCandidateContext {
  /** Where a condition goes: the only active mission, else the session. */
  target: AcceptanceCandidateTarget;
  /** True only when every tier signal is public. */
  storeText: boolean;
  /** Where a verdict goes, or null when nothing waits for one (no verdict is captured). */
  verdictTarget: AcceptanceCandidateTarget | null;
  /** A candidate for the verdict target still waits for confirmation in this session. */
  candidatePending: boolean;
}

const DAY_MS = 24 * 60 * 60_000;
/** Statuses after which a mission no longer counts for tier: it is over. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'archived']);

/** This host session has a session condition with no session verdict after it. */
function sessionAwaitsVerdict(
  entries: ReadonlyArray<{
    action: string;
    tenantSlug?: string;
    metadata?: Record<string, unknown>;
  }>,
  hostSession: string
): boolean {
  let waiting = false;
  for (const entry of entries) {
    if (entry.tenantSlug || entry.metadata?.host_session !== hostSession) continue;
    if (entry.action === SESSION_ACCEPTANCE_CONDITION_ACTION) waiting = true;
    else if (entry.action === SESSION_ACCEPTANCE_VERDICT_ACTION) waiting = false;
  }
  return waiting;
}

function sameTarget(a: AcceptanceCandidateTarget, b: AcceptanceCandidateTarget): boolean {
  return a.scope === 'mission'
    ? b.scope === 'mission' && a.mission_id === b.mission_id
    : b.scope === 'session';
}

interface MissionFacts {
  missionId: string;
  status: string | null;
  isPublic: boolean;
  awaitingVerdict: boolean;
}

/** Every mission under the configured roots (archive skipped), read fail-closed. */
function readMissionFacts(now: Date): MissionFacts[] {
  const config = loadMissionManagementConfig();
  const root = pathResolver.rootDir();
  const out: MissionFacts[] = [];
  for (const { missionId, missionPath } of listMissionsInSearchDirs()) {
    const rel = path.relative(root, path.resolve(missionPath)).split(path.sep).join('/');
    const rootTier = config ? missionDirectoryTier(rel, config.directories) : 'unknown';
    if (rootTier === 'archive') continue;
    let state: ReturnType<typeof loadState>;
    try {
      state = loadState(missionId);
    } catch {
      // A state we may not read is never assumed public.
      out.push({ missionId, status: null, isPublic: false, awaitingVerdict: false });
      continue;
    }
    if (!state) {
      // Like the lane: a stateless directory under the public root is no
      // mission; unreadable elsewhere is not public, status unknown.
      if (rootTier !== 'public')
        out.push({ missionId, status: null, isPublic: false, awaitingVerdict: false });
      continue;
    }
    const latest = state.acceptance_verdicts?.[state.acceptance_verdicts.length - 1];
    const verdictState = deriveVerdictState(
      {
        verdict: latest ?? null,
        status: state.status,
        verification_method: state.outcome_contract?.verification_method,
        last_event_at: state.history?.[state.history.length - 1]?.ts,
      },
      now
    );
    out.push({
      missionId,
      status: state.status,
      isPublic: rootTier === 'public' && state.tier === 'public' && !state.tenant_slug,
      awaitingVerdict: verdictState === 'awaiting' || verdictState === 'silent',
    });
  }
  return out;
}

/**
 * Where a captured condition or verdict would go, and whether its text may be
 * stored. Fails closed: anything unreadable means the session target, no
 * text and no verdict.
 *
 * - A condition goes to the only active mission, else the session.
 * - A verdict goes to the one delivered mission waiting for a verdict
 *   (`human_acceptance`, no verdict yet) — ahead of the session, so it is never
 *   misfiled to a session condition. With several, no verdict is captured.
 *   With none and no active mission, it goes to the session when this host
 *   session has a condition with no verdict after it.
 * - Text is stored only when no tenant is bound, the process tier is public,
 *   and every in-progress (non-terminal) or verdict-awaiting mission is public.
 */
export function readAcceptanceCandidateContext(
  hostSession: string,
  now: Date = new Date()
): AcceptanceCandidateContext {
  try {
    const scope = currentExecutionScope();
    const tenantBound =
      Boolean(scope?.tenantBound || scope?.tenantSlug) ||
      Boolean(resolveProjectScope().tenantSlug) ||
      isBoundTenantInvalid();
    const processTier = getRegisteredEnvText('KYBERION_TIER')?.trim();
    const nonPublicTier = Boolean(processTier) && processTier !== 'public';
    return withExecutionContext('mission_controller', () => {
      const missions = readMissionFacts(now);
      const active = missions.filter((m) => m.status === 'active');
      const awaiting = missions.filter((m) => m.awaitingVerdict);
      const relevant = missions.filter(
        (m) => m.status === null || !TERMINAL_STATUSES.has(m.status) || m.awaitingVerdict
      );
      const entries = auditChain.loadSince(
        new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10)
      );
      const target: AcceptanceCandidateTarget =
        active.length === 1
          ? { scope: 'mission', mission_id: active[0]!.missionId }
          : { scope: 'session' };
      const verdictTarget: AcceptanceCandidateTarget | null =
        awaiting.length === 1
          ? { scope: 'mission', mission_id: awaiting[0]!.missionId }
          : awaiting.length === 0 &&
              active.length === 0 &&
              sessionAwaitsVerdict(entries, hostSession)
            ? { scope: 'session' }
            : null;
      const candidatePending =
        verdictTarget !== null &&
        projectAcceptanceCandidates(entries, now).some(
          (c) =>
            c.status === 'pending' &&
            c.host_session === hostSession &&
            sameTarget(c.target, verdictTarget)
        );
      return {
        target,
        storeText: !tenantBound && !nonPublicTier && relevant.every((m) => m.isPublic),
        verdictTarget,
        candidatePending,
      };
    });
  } catch (error) {
    logger.debug(
      `[acceptance-candidate] context unreadable — capturing kind only | ${error instanceof Error ? error.message : String(error)}`
    );
    // Unknown state: keep conditions (kind only) but never guess a verdict.
    return {
      target: { scope: 'session' },
      storeText: false,
      verdictTarget: null,
      candidatePending: true,
    };
  }
}

/**
 * Detect and record a candidate for this prompt. Returns the recorded audit
 * id, or null when nothing was detected or anything failed. Never throws.
 */
export function captureAcceptanceCandidate(
  input: { prompt: unknown; hostSession: string; host: string; agentId: string },
  deps: {
    policy?: () => AcceptanceCandidatePolicy;
    context?: (hostSession: string) => AcceptanceCandidateContext;
    record?: typeof recordAcceptanceCandidate;
    metadata?: Record<string, unknown>;
    now?: Date;
  } = {}
): string | null {
  try {
    // Without a host session the confirmation could never be matched to it.
    if (!input.hostSession) return null;
    const policy = (deps.policy ?? loadAcceptanceCandidatePolicy)();
    const detected = detectAcceptanceCandidate(input.prompt, policy);
    if (!detected) return null;
    const context = (deps.context ?? readAcceptanceCandidateContext)(input.hostSession);
    const target = detected.kind === 'verdict' ? context.verdictTarget : context.target;
    // A verdict needs a target waiting for one, and never answers a pending question.
    if (!target || (detected.kind === 'verdict' && context.candidatePending)) return null;
    const entry = (deps.record ?? recordAcceptanceCandidate)({
      detected,
      hostSession: input.hostSession,
      host: input.host,
      target,
      storeText: context.storeText,
      policy,
      agentId: input.agentId,
      ...(deps.metadata ? { metadata: deps.metadata } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    return entry.id;
  } catch (error) {
    logger.debug(
      `[acceptance-candidate] capture skipped — the prompt is unaffected | ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}
