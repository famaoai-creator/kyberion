import type { GovernedArtifactRole } from '../workforce/artifact-store.js';
import {
  AUTONOMY_APPROVAL_CHANNEL,
  neutralizeSurfaceMarkup,
  renderDecisionCardText,
  resolveInterventionLevel,
  resolveInterventionTiming,
  viewDecisionCard,
  type DecisionCardView,
  type InterventionLevel,
  type InterventionTiming,
} from './approval-decision-card.js';
import { recordAutonomousActionNotice } from './approval-digest.js';
import {
  cancelApprovalRequestsBySource,
  createApprovalRequest,
  listApprovalRequests,
  type ApprovalRequestRecord,
  type ApprovalRequestSource,
} from './approval-store.js';
import {
  approvalDeliveryCorrelationId,
  buildVetoWindow,
  markApprovalNotificationDelivered,
} from './approval-veto-window.js';
import { isOperationsHalted } from './operations-halt.js';
import { getAutonomousOpsPolicy, type AutonomousOpsGateResult } from './autonomous-ops-gate.js';
import { buildDecisionCard, type DecisionCardEvidence } from './decision-card.js';
import { normalizeEventScope, type EventScopeInput } from '../event/event-scope.js';
import type { SupportedLocale } from '../foundation/locale-normalize.js';
import {
  loadNotificationPreferences,
  notifyOperatorSync,
  resolveCallerNotificationRoute,
  resolveOperatorNotificationRoute,
  type NotificationChannelTarget,
  type NotificationQuietHours,
} from '../surface/operator-notifications.js';

/**
 * Autonomous-operation P1-6/P1-7: the one call an agent makes when the gate
 * has classified an action. It answers the agent's question — "may I act now,
 * or do I park this and move on?" — and does the operator-facing work (card,
 * veto window, notification, digest notice) so no caller hand-rolls HITL.
 *
 *   none / fyi → proceed now; a notice lands in the digest
 *   veto       → park; proceeds after the veto window unless the operator objects
 *   decide     → park; waits for the operator (the request expires, never hangs)
 *
 * A parked action is not a stopped agent: the caller should pick up other
 * work and resume when the request settles (approval-store events).
 */

export const DEFAULT_DECISION_EXPIRY_MINUTES = 72 * 60;

/**
 * Opt-in for scheduled gate callers (daemon watchdog, auto-checkpoint) that
 * predate this loop: with `KYBERION_AUTONOMY_DECISION_ROUTING=1` a verdict that
 * needs the operator becomes a decision card instead of only a log line.
 */
export function isAutonomyDecisionRoutingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KYBERION_AUTONOMY_DECISION_ROUTING === '1';
}

export interface RouteAutonomousDecisionInput {
  role: GovernedArtifactRole;
  gate: AutonomousOpsGateResult;
  title: string;
  /** One sentence: what the operator is asked to decide. */
  question: string;
  /** What the agent recommends, and why. */
  recommendation: string;
  evidence?: DecisionCardEvidence[];
  /** Caller-specific policy constraints displayed before the common gate reasons. */
  riskReasons?: string[];
  requestedBy: string;
  operationBinding?: { operation_id: string; actor_role: string };
  source?: ApprovalRequestSource;
  /** False when the agent has other work and the answer can wait for the digest. */
  blocking?: boolean;
  expiresInMinutes?: number;
  scope?: EventScopeInput;
  /** Exact payload/effect binding supplied by a governed diagnostic producer. */
  accountability?: { payloadHash: string; effectBinding: string };
  locale?: SupportedLocale;
  now?: number;
  /**
   * Stable key for a recurring caller (a watchdog tick, a scheduled job). While
   * a pending request with the same action and key exists, the decision is
   * parked on that request again instead of opening — and ringing — a new one.
   */
  dedupeKey?: string;
  /** Caller-owned delivery route (a dot charter's deliver_to); defaults to operator preferences. */
  notificationRoute?: NotificationChannelTarget;
  /** Quiet hours applied to `notificationRoute`. */
  quietHours?: NotificationQuietHours;
}

export interface RoutedDecision {
  level: InterventionLevel;
  timing: InterventionTiming;
  /** The agent may perform the action now. */
  proceed: boolean;
  /** The agent should park this action and continue with other work. */
  parked: boolean;
  shadow: boolean;
  requestId?: string;
  card?: DecisionCardView;
  /** The card was handed to a delivery path (not proof of delivery). */
  notified: boolean;
  /** The decision reused an already pending request (`dedupeKey`). */
  reused?: boolean;
}

function activeHoursFromPolicy() {
  try {
    return getAutonomousOpsPolicy().active_hours;
  } catch {
    return undefined;
  }
}

function dedupeCorrelationId(actionId: string, dedupeKey: string): string {
  return `autonomy:${actionId}:dedupe:${dedupeKey}`;
}

function findPendingDedupedRequest(
  actionId: string,
  dedupeKey: string
): ApprovalRequestRecord | undefined {
  const correlationId = dedupeCorrelationId(actionId, dedupeKey);
  return listApprovalRequests({
    storageChannels: [AUTONOMY_APPROVAL_CHANNEL],
    status: 'pending',
  }).find((record) => record.correlationId === correlationId);
}

export function routeAutonomousDecision(input: RouteAutonomousDecisionInput): RoutedDecision {
  const now = input.now ?? Date.now();
  const level = resolveInterventionLevel(input.gate);
  const timing = resolveInterventionTiming(level, { blocking: input.blocking });
  const shadow = input.gate.shadow;

  // P1-9: while the operator has halted operations nothing proceeds on its own,
  // whatever the gate said — the action is parked, without a card or a ping.
  if (isOperationsHalted()) {
    return { level, timing, proceed: false, parked: true, shadow, notified: false };
  }

  if (level === 'none' || level === 'fyi') {
    // Shadow actions never execute, so there is nothing to report as done.
    if (!shadow && input.gate.allowed) {
      // This notice feed is installation-wide. Scoped callers retain their
      // details in their own work/digest records, never in this shared index.
      const privateScope = input.scope && normalizeEventScope(input.scope);
      const privateNotice =
        privateScope && (privateScope.tier !== 'public' || Boolean(privateScope.tenant_slug));
      recordAutonomousActionNotice(input.role, {
        actionId: input.gate.actionId,
        level,
        title: privateNotice ? 'Scoped autonomous action' : input.title,
        ...(!privateNotice ? { summary: input.question } : {}),
        ...(!privateNotice && input.source?.missionId ? { missionId: input.source.missionId } : {}),
      });
    }
    return {
      level,
      timing,
      proceed: input.gate.allowed,
      parked: false,
      shadow,
      notified: false,
    };
  }

  if (input.dedupeKey) {
    const pending = findPendingDedupedRequest(input.gate.actionId, input.dedupeKey);
    if (pending) {
      if (input.accountability) {
        const expected = buildDecisionCard({
          question: input.question,
          recommendation: input.recommendation,
          gate: input.gate,
          evidence: input.evidence,
        });
        if (
          pending.accountability?.payloadHash !== input.accountability.payloadHash ||
          pending.accountability?.effectBinding !== input.accountability.effectBinding ||
          pending.decisionCard?.question !== expected.question ||
          pending.decisionCard?.recommendation !== expected.recommendation ||
          JSON.stringify(pending.decisionCard?.evidence) !== JSON.stringify(expected.evidence) ||
          JSON.stringify(pending.scope) !==
            JSON.stringify(input.scope ? normalizeEventScope(input.scope) : undefined)
        )
          throw new Error(
            'Bound approval presentation changed; resolve the existing initial request before reviewing its replacement'
          );
      }
      return {
        level,
        timing,
        proceed: false,
        parked: true,
        shadow,
        requestId: pending.id,
        card: viewDecisionCard(pending, { now, locale: input.locale }),
        notified: false,
        reused: true,
      };
    }
  }

  const prefs = loadNotificationPreferences();
  const route = input.notificationRoute
    ? resolveCallerNotificationRoute(
        'approval_required',
        input.notificationRoute,
        input.quietHours,
        prefs,
        new Date(now)
      )
    : resolveOperatorNotificationRoute('approval_required', prefs);
  const deliveredVia = route && route !== 'mute' ? route : undefined;
  const activeHours = activeHoursFromPolicy();
  const veto =
    level === 'veto'
      ? buildVetoWindow({
          windowMinutes: input.gate.vetoWindowMinutes ?? 0,
          activeHours,
          shadow,
          now,
        })
      : undefined;
  const expiresAt =
    level === 'decide'
      ? new Date(
          now + (input.expiresInMinutes ?? DEFAULT_DECISION_EXPIRY_MINUTES) * 60_000
        ).toISOString()
      : undefined;

  // Same-identity re-asks supersede this requester's still-pending asks —
  // titles used to claim "supersedes" but nothing cancelled them, so
  // undecided requests stacked unbounded (repo-guardian triage spam).
  if (input.source?.actionId) {
    cancelApprovalRequestsBySource(input.role, {
      source: { agentId: input.source.agentId, actionId: input.source.actionId },
      storageChannels: [AUTONOMY_APPROVAL_CHANNEL],
      cancelledBy: input.requestedBy,
      reason: 'superseded by a newer request of the same action',
    });
  }

  let record: ApprovalRequestRecord = createApprovalRequest(input.role, {
    // The channel is the delivery *surface* ('inbox', 'slack', ...), not the
    // target inside it — an inbox-routed dot request carries `dot:<dot_id>`
    // as its target, which is not a channel.
    channel: deliveredVia?.surface ?? 'operator',
    storageChannel: AUTONOMY_APPROVAL_CHANNEL,
    threadTs: '',
    correlationId: input.dedupeKey
      ? dedupeCorrelationId(input.gate.actionId, input.dedupeKey)
      : `autonomy:${input.gate.actionId}:${now.toString(36)}`,
    requestedBy: input.requestedBy,
    ...(input.operationBinding
      ? {
          requestedByContext: {
            surface: 'system' as const,
            actorId: input.requestedBy,
            actorRole: input.operationBinding.actor_role,
            operationId: input.operationBinding.operation_id,
          },
        }
      : {}),
    draft: {
      title: input.title,
      summary: input.question,
      severity: level === 'decide' ? 'high' : 'medium',
    },
    kind: 'channel-approval',
    ...(expiresAt ? { expiresAt } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    // Veto requests are settled by the policy when silence elapses; a decide
    // request is a human's call and must stay one.
    ...(level === 'decide'
      ? { accountability: { ...input.accountability, finalDecision: 'human_only' as const } }
      : {}),
    decisionCard: buildDecisionCard({
      question: input.question,
      recommendation: input.recommendation,
      gate: input.gate,
      riskReasons: input.riskReasons,
      level,
      evidence: input.evidence,
      shadow,
      actionId: input.gate.actionId,
      ...(input.locale ? { locale: input.locale } : {}),
      ...(expiresAt ? { deadline: expiresAt } : {}),
      ...(activeHours ? { timezone: activeHours.timezone } : {}),
      ...(deliveredVia ? { deliveredVia } : {}),
    }),
    ...(veto ? { veto } : {}),
  });

  let card = viewDecisionCard(record, { now, locale: input.locale });
  let notified = false;
  if (timing === 'immediate') {
    const surface = deliveredVia?.surface;
    const safe = (text: string) => (surface ? neutralizeSurfaceMarkup(text, surface) : text);
    notified = notifyOperatorSync(
      'approval_required',
      {
        title: safe(input.title),
        body: safe(renderDecisionCardText(card, input.locale)),
        correlation_id: approvalDeliveryCorrelationId(record),
      },
      {
        ...(input.notificationRoute
          ? { route: input.notificationRoute, quietHours: input.quietHours }
          : {}),
        ...(input.scope ? { scope: input.scope } : {}),
      }
    );
    // iMessage is sent synchronously, so a handed-off card is a delivered one;
    // outbox surfaces confirm delivery from the bridge (recordApprovalDeliveryReceipt).
    if (notified && veto && deliveredVia?.surface === 'imessage') {
      record =
        markApprovalNotificationDelivered(input.role, {
          storageChannel: record.storageChannel,
          requestId: record.id,
          // Stamp the actual hand-off time, not the routing entry `now` —
          // a stamp before the request's requestedAt is refused.
          deliveredAt: new Date().toISOString(),
        }) ?? record;
      card = viewDecisionCard(record, { now, locale: input.locale });
    }
  }

  return {
    level,
    timing,
    proceed: false,
    parked: true,
    shadow,
    requestId: record.id,
    card,
    notified,
  };
}
