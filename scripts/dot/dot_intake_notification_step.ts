import { createHash } from 'node:crypto';
import { withExecutionContext } from '@agent/core/authority';
import { dotAdmissionScopeHash } from '@agent/core/dot/dot-admission-identity';
import { observeDotActions } from '@agent/core/dot/dot-action-ledger';
import {
  DOT_ASK_EVENT_TYPE,
  dotAskRequesterBinding,
  dotEventVisibleToCharter,
  readDotInboundEvents,
} from '@agent/core/dot/dot-event-intake';
import { createLogger } from '@agent/core/logger';
import { isTerminalWorkResult, readDotWorkResults } from '@agent/core/dot/dot-executor';
import { runAsDotCharter } from '@agent/core/dot/dot-key-results';
import { resolveMemberByPrincipal } from '@agent/core/organization/member-registry';
import { addInboxEntry } from '@agent/core/deliverable-inbox';
import type { DotSupervisorStep } from './dot_supervisor_extensions.js';

const logger = createLogger('dot-intake-notification');
const RESULT_REPLAY_MS = 7 * 24 * 60 * 60 * 1000;

export const DOT_INTAKE_NOTIFICATION_STEP: DotSupervisorStep = {
  id: 'dot-intake-notification',
  async run(now, active) {
    if (!active.some(({ charter }) => charter.scope.tier === 'confidential')) return;
    const owner = withExecutionContext(
      'chronos_gateway',
      () => resolveMemberByPrincipal({ source: 'loopback' }),
      undefined,
      ''
    );
    if (!owner) return;
    const principalId = `user:${owner.member_id}`;
    for (const { charter } of active) {
      const tenant = charter.scope.tenant_slug;
      if (
        charter.scope.tier !== 'confidential' ||
        !tenant ||
        !owner.memberships.some((membership) => membership.tenant_slug === tenant)
      )
        continue;
      try {
        const requester = dotAskRequesterBinding(tenant, principalId);
        const notices = await runAsDotCharter(charter, async () => {
          const results = new Map(readDotWorkResults(charter).map((row) => [row.action_ref, row]));
          const routed = readDotInboundEvents(tenant).filter(
            (event) =>
              event.type === DOT_ASK_EVENT_TYPE &&
              event.target_dot_id === charter.dot_id &&
              event.requester_binding === requester &&
              dotEventVisibleToCharter(event, charter)
          );
          if (!routed.length) return [];
          const events = new Map(routed.map((event) => [`event:${event.event_id}`, event]));
          const observation = observeDotActions(charter.dot_id);
          if (observation.integrity === 'integrity_error') return [];
          const scopeHash = dotAdmissionScopeHash(charter);
          return observation.actions.flatMap((action) => {
            const event = events.get(action.admission?.operation_key ?? '');
            const result = results.get(action.action_ref);
            if (
              !event ||
              !result ||
              result.work_item_id !== action.work_item_id ||
              action.admission?.scope_hash !== scopeHash ||
              result.awaiting_approval ||
              !isTerminalWorkResult(result)
            )
              return [];
            const completed = Date.parse(result.completed_at);
            if (
              !Number.isFinite(completed) ||
              completed > now.getTime() ||
              now.getTime() - completed > RESULT_REPLAY_MS
            )
              return [];
            return [{ eventId: event.event_id, result }];
          });
        });
        for (const { eventId, result } of notices) {
          const digest = createHash('sha256')
            .update(
              JSON.stringify([tenant, principalId, eventId, result.action_ref, result.completed_at])
            )
            .digest('hex');
          // Publish only a status and the command the requester already received.
          // Result summaries and artifacts remain in the tenant data plane.
          const summary = `Work status: ${result.status}. Open in the selected tenant: pnpm kyberion dot intake ${charter.dot_id} ${eventId}`;
          withExecutionContext(
            'surface_runtime',
            () =>
              addInboxEntry({
                entryId: `INBOX-DOT-INTAKE-${digest}`,
                ifAbsent: true,
                kind: 'operator_notification',
                title: 'Intake work result available',
                summary,
                scope: { tier: 'personal', owner_nhi: principalId },
              }),
            undefined,
            ''
          );
        }
      } catch {
        logger.warn(
          `Intake notification deferred for ${charter.dot_id} — scoped evidence or inbox unavailable | next: retry on the next supervisor pass | evidence: dot intake ${charter.dot_id}`
        );
      }
    }
  },
};
