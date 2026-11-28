import {
  detectCliAgentPrincipal,
  resolveCliOperatorIdentity,
} from '@agent/core/governance/cli-operator-principal';
import { parseExecutionFeedbackText } from '@agent/core/execution-feedback';
import { currentScope } from '@agent/core/scope-context';
import { nowIso } from '@agent/core/foundation';
import type { SupportedLocale } from '@agent/core/locale';
import { t } from '@agent/core/t';
import { normalizeEventScope } from '@agent/core/event-scope';
import {
  dotAskRequesterBinding,
  ingestAskIntake,
  type AskIntakeResult,
} from '@agent/core/dot/dot-event-intake';
import type { runSurfaceMessageConversation } from '@agent/core/surface/surface-runtime-orchestrator';

/** Scope options must never be silently ignored in favor of ambient selection. */
export function assertAskScopeOptionsSupported(args: string[]): void {
  // yargs supplies a public tier even when no option was given. Inspect
  // actual option tokens only, never text inside a quoted feedback payload.
  const scopeOptions = new Set([
    '--tier',
    '--tenant',
    '--tenant-slug',
    '--tenant-id',
    '--organization',
    '--organization-id',
    '--project',
    '--project-id',
    '--mission',
    '--mission-id',
    '--task',
    '--task-id',
    '--session',
    '--session-id',
    '--scope',
    '--scope-context',
  ]);
  const optionEnd = args.indexOf('--');
  const explicitScopeOption = args
    .slice(0, optionEnd < 0 ? args.length : optionEnd)
    .find((arg) =>
      scopeOptions.has(
        arg.split('=', 1)[0].replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
      )
    );
  if (explicitScopeOption) {
    throw new Error(
      '[SURFACE_CLI_SCOPE_FLAGS_UNSUPPORTED] ask uses the selected scope; select it with pnpm scope use before asking instead of passing scope flags.'
    );
  }
}

export function resolveAskRequesterBinding(tenantSlug: string): string | undefined {
  if (detectCliAgentPrincipal()) return undefined;
  const identity = resolveCliOperatorIdentity({ tenantSlug });
  if (!identity.principalId || !identity.tenantRole) return undefined;
  return dotAskRequesterBinding(tenantSlug, identity.principalId);
}

/**
 * Scoped non-feedback ask → one intake event for the selected organization's
 * active dot. Tenant/organization come from the selected scope only. Returns
 * null when no charter accepts it, so the caller keeps refusing the ask.
 */
function ingestScopedAskIntake(text: string): {
  intake: Exclude<AskIntakeResult, { status: 'no_intake' }>;
  requesterVerified: boolean;
} | null {
  const selected = currentScope();
  if (!selected.tenant_slug || !selected.organization_id) return null;
  if (parseExecutionFeedbackText(text)) return null;
  const requesterBinding = resolveAskRequesterBinding(selected.tenant_slug);
  const receipt = ingestAskIntake({
    text,
    scope: normalizeEventScope(selected),
    requesterBinding,
  });
  return receipt.status === 'no_intake'
    ? null
    : { intake: receipt, requesterVerified: Boolean(requesterBinding) };
}

/** The printed receipt for a scoped ask taken as a dot intake event, or null. */
export function scopedAskIntakeReceipt(
  text: string,
  json: boolean,
  locale: SupportedLocale
): string | null {
  const received = ingestScopedAskIntake(text);
  if (!received) return null;
  const { intake, requesterVerified } = received;
  const statusArgv = ['pnpm', 'kyberion', 'dot', 'intake', intake.dot_id, intake.event_id];
  const watchArgv = requesterVerified ? [...statusArgv, '--watch'] : undefined;
  const historyArgv = requesterVerified ? [...statusArgv.slice(0, -1), '--mine'] : undefined;
  if (json) {
    return JSON.stringify(
      {
        dotIntake: {
          ...intake,
          status_argv: statusArgv,
          ...(watchArgv ? { watch_argv: watchArgv, history_argv: historyArgv } : {}),
        },
      },
      null,
      2
    );
  }
  return (
    t(
      intake.status === 'duplicate' ? 'dot_ask:intake_duplicate' : 'dot_ask:intake_accepted',
      { dot_id: intake.dot_id, event_id: intake.event_id },
      locale
    ) +
    `\n${statusArgv.join(' ')}${watchArgv ? `\n${watchArgv.join(' ')}` : ''}${historyArgv ? `\n${historyArgv.join(' ')}` : ''}`
  );
}

/** Bind feedback to the selected scope, never to yargs' default public tier. */
export function buildAskConversationInput(
  text: string,
  locale: SupportedLocale,
  suppliedCorrelationId?: string
): Parameters<typeof runSurfaceMessageConversation>[0] {
  const selected = currentScope();
  const scope =
    selected.tier !== 'public' || Object.keys(selected).some((key) => key !== 'tier')
      ? normalizeEventScope(selected)
      : undefined;
  const executionFeedback = parseExecutionFeedbackText(text) || undefined;
  // Until delegated runtimes preserve this exact scope, selected organization
  // context must never fall through to the legacy unscoped execution path.
  if (scope && !executionFeedback) {
    throw new Error(
      '[SURFACE_CLI_SCOPE_UNSUPPORTED] Scoped ask currently supports execution feedback only; use an explicitly scoped workflow for other work.'
    );
  }
  const correlationId = suppliedCorrelationId?.trim() || `kyberion-ask-${Date.now().toString(36)}`;
  return {
    surface: 'cli',
    text,
    ...(scope ? { scope, missionId: scope.mission_id } : {}),
    ...(executionFeedback ? { executionFeedback } : {}),
    channel: 'kyberion-home',
    threadTs: correlationId,
    correlationId,
    receivedAt: nowIso(),
    locale,
    actorId: 'operator',
    senderAgentId: 'kyberion:home-cli',
    agentId: 'cli-surface-agent',
    delegationSummaryInstruction:
      'Produce a concise terminal-friendly reply in the operator language. No A2A blocks.',
  };
}
