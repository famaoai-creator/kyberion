import { createHash } from 'node:crypto';
import {
  enqueueSurfaceOutboxMessage,
  readScheduledOutboxDeliveryState,
} from './surface-coordination-store.js';
import { CHANNEL_IDENTITY_ISSUERS } from './channel-speaker-principal.js';
import { resolveMemberByPrincipal } from '../organization/member-registry.js';
import { resolveChannelModePolicy } from './channel-mode-policy.js';
import type { SurfaceAsyncChannel } from './channel-surface-types.js';
import type { ScheduledPipeline } from '../pipeline/pipeline-scheduler.js';
import type { EventScopeInput } from '../event/event-scope.js';
import { getRegisteredEnvText } from '../foundation/env.js';

const ALLOWED_DELIVERY_SURFACES = new Set<SurfaceAsyncChannel>([
  'slack',
  'telegram',
  'discord',
  'imessage',
  // Local control tower: lands in the chronos outbox that Chronos lists, with
  // no external egress — the default for operators without a chat bridge.
  'chronos',
]);
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu;
const ENV_CHANNEL_PREFIX = 'env:';
/**
 * Registered env vars a schedule may name as `channel: "env:NAME"`, so a
 * personal destination (e.g. the operator's Slack DM id) never lands in a
 * checked-in pipeline file. Allowlisted so a schedule cannot route to an
 * arbitrary environment value.
 */
const DELIVERY_CHANNEL_ENV_VARS = new Set(['KYBERION_OPERATOR_SLACK_DM']);

export interface ChronosDeliveryTarget {
  surface: SurfaceAsyncChannel;
  channel: string;
  thread_ts?: string;
  template?: string;
}

export interface ChronosDeliveryInput {
  scheduleId: string;
  pipelineName: string;
  runId: string;
  status: 'succeeded' | 'failed';
  context?: Record<string, unknown>;
  target: ChronosDeliveryTarget;
  scope?: EventScopeInput;
}

function text(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function resolvePath(root: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((current, segment) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    return Object.hasOwn(current, segment)
      ? (current as Record<string, unknown>)[segment]
      : undefined;
  }, root);
}

export function validateChronosDeliveryTarget(
  target: ChronosDeliveryTarget
): ChronosDeliveryTarget {
  const surfaceValue = String(target.surface || '')
    .trim()
    .toLowerCase();
  if (!ALLOWED_DELIVERY_SURFACES.has(surfaceValue as SurfaceAsyncChannel)) {
    throw new Error(`[POLICY_VIOLATION] Unsupported Chronos delivery surface: ${surfaceValue}`);
  }
  const surface = surfaceValue as SurfaceAsyncChannel;
  const channel = String(target.channel || '').trim();
  const threadTs = String(target.thread_ts || '').trim();
  const template = target.template === undefined ? undefined : String(target.template);
  if (!channel || channel.length > 500 || channel.includes('\u0000')) {
    throw new Error('[POLICY_VIOLATION] Chronos delivery channel must be bounded and non-empty.');
  }
  if (channel.startsWith(ENV_CHANNEL_PREFIX)) {
    const envName = channel.slice(ENV_CHANNEL_PREFIX.length);
    if (!DELIVERY_CHANNEL_ENV_VARS.has(envName)) {
      throw new Error(
        `[POLICY_VIOLATION] Chronos delivery channel env reference is not allowlisted: ${envName}`
      );
    }
  }
  if (threadTs.length > 500 || threadTs.includes('\u0000')) {
    throw new Error('[POLICY_VIOLATION] Chronos delivery thread_ts is invalid.');
  }
  if (template !== undefined && (template.length === 0 || template.length > 8_000)) {
    throw new Error('[POLICY_VIOLATION] Chronos delivery template must be 1-8000 characters.');
  }
  return {
    surface,
    channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(template === undefined ? {} : { template }),
  };
}

/**
 * Resolve a validated delivery channel: literal channels pass through, and
 * `env:NAME` reads the allowlisted registered env var — failing closed when it
 * is unset so a scheduled message is never posted to a guessed destination.
 */
export function resolveChronosDeliveryChannel(
  channel: string,
  env?: Record<string, string | undefined>
): string {
  if (!channel.startsWith(ENV_CHANNEL_PREFIX)) return channel;
  const envName = channel.slice(ENV_CHANNEL_PREFIX.length);
  if (!DELIVERY_CHANNEL_ENV_VARS.has(envName)) {
    throw new Error(
      `[POLICY_VIOLATION] Chronos delivery channel env reference is not allowlisted: ${envName}`
    );
  }
  const resolved = (getRegisteredEnvText(envName, { env }) || '').trim();
  if (!resolved || resolved.length > 500 || resolved.includes('\u0000')) {
    throw new Error(
      `[CONFIG_MISSING] Chronos delivery channel ${channel} is unset; set ${envName} to the destination channel or member id.`
    );
  }
  return resolved;
}

export function renderChronosDeliveryMessage(input: {
  scheduleId: string;
  pipelineName: string;
  status: 'succeeded' | 'failed';
  context?: Record<string, unknown>;
  template?: string;
}): string {
  const values: Record<string, unknown> = {
    schedule_id: input.scheduleId,
    pipeline_name: input.pipelineName,
    status: input.status,
    context: input.context || {},
  };
  const template =
    input.template || 'Scheduled pipeline "{{pipeline_name}}" completed with status {{status}}.';
  const rendered = template.replace(PLACEHOLDER_PATTERN, (_match, key: string) =>
    text(resolvePath(values, key), `{{${key}}}`)
  );
  return rendered.trim();
}

export function assertChronosScopedDestination(
  target: Pick<ChronosDeliveryTarget, 'surface' | 'channel' | 'thread_ts'>,
  scope?: EventScopeInput
): void {
  if (!scope || (scope.tier === 'public' && !scope.tenant_slug) || target.surface === 'chronos')
    return;
  if (
    scope.tier === 'personal' &&
    !scope.tenant_slug &&
    !scope.organization_id &&
    !scope.project_id &&
    !scope.mission_id &&
    !scope.task_id &&
    !scope.session_id &&
    scope.nhi_id === 'user:owner' &&
    target.surface === 'slack' &&
    !target.thread_ts
  ) {
    const approved = getRegisteredEnvText('KYBERION_OPERATOR_SLACK_DM')?.trim();
    const channel = resolveChronosDeliveryChannel(target.channel);
    const issuer = CHANNEL_IDENTITY_ISSUERS[target.surface];
    if (approved === channel && /^[UW][A-Z0-9]+$/u.test(channel) && issuer) {
      const member = resolveMemberByPrincipal({ source: 'loopback' });
      const policy = resolveChannelModePolicy(target.surface, channel);
      if (
        member?.external_identities?.some(
          (identity) => identity.issuer === issuer && identity.subject === channel
        ) &&
        policy.mode === 'owner_direct' &&
        policy.source !== 'invalid'
      )
        return;
    }
  }
  if (
    scope.tier === 'confidential' &&
    scope.tenant_slug &&
    !scope.organization_id &&
    !scope.project_id &&
    !scope.mission_id &&
    !scope.task_id &&
    !scope.session_id &&
    !target.channel.startsWith(ENV_CHANNEL_PREFIX)
  ) {
    const policy = resolveChannelModePolicy(target.surface, target.channel);
    if (
      policy.source === 'configured' &&
      policy.mode === 'team' &&
      policy.scheduledDelivery &&
      policy.maxTier === 'confidential' &&
      policy.tenantSlug === scope.tenant_slug
    )
      return;
  }
  throw new Error(
    '[POLICY_VIOLATION] Scoped schedule delivery requires the local Chronos inbox, an enabled same-tenant team destination, or a verified owner DM'
  );
}

/** Bind the original delivery target and enumerate the context it needs. */
export function resumableChronosDelivery(
  name: string,
  target: ChronosDeliveryTarget,
  scope?: EventScopeInput
) {
  const validated = validateChronosDeliveryTarget(target);
  assertChronosScopedDestination(validated, scope);
  const stableKeys = new Set(['schedule_id', 'pipeline_name', 'status']);
  const keys = [...(validated.template ?? '').matchAll(PLACEHOLDER_PATTERN)].map(
    (match) => match[1]
  );
  const contextKeys = keys.filter((key) => !stableKeys.has(key));
  if (
    contextKeys.some(
      (key) =>
        !/^context\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u.test(key) ||
        key.split('.').some((part) => ['__proto__', 'prototype', 'constructor'].includes(part))
    )
  )
    return undefined;
  const resolved = { ...validated, channel: resolveChronosDeliveryChannel(validated.channel) };
  if (resolved.channel.startsWith(ENV_CHANNEL_PREFIX)) return undefined;
  return {
    target: resolved,
    binding: createHash('sha256')
      .update(
        JSON.stringify([
          name,
          resolved,
          ...(scope?.tenant_slug && resolved.surface !== 'chronos' ? [scope.tenant_slug] : []),
        ])
      )
      .digest('hex'),
    contextKeys,
  };
}

/** Recover only declared, non-redacted output channels read from a completed journal. */
export function scopeChronosDeliveryContext(
  contextKeys: readonly string[],
  nodes: Iterable<{
    output_channels_snapshot: Record<string, unknown>;
    redacted_channels?: string[];
  }>
): Record<string, unknown> | undefined {
  const roots = new Set(contextKeys.map((key) => key.split('.')[1]));
  const context: Record<string, unknown> = Object.create(null);
  for (const node of nodes) {
    for (const key of roots) {
      if (node.redacted_channels?.includes(key)) delete context[key];
      else if (Object.hasOwn(node.output_channels_snapshot, key))
        context[key] = node.output_channels_snapshot[key];
    }
  }
  let size = 0;
  for (const key of contextKeys) {
    const value = resolvePath(context, key.slice('context.'.length));
    if (value == null || !['string', 'number', 'boolean'].includes(typeof value)) return undefined;
    size += String(value).length;
    if (size > 8_000) return undefined;
  }
  return context;
}

export function readChronosScheduledDeliveryState(input: {
  scheduleId: string;
  runId: string;
  pipelineName: string;
  target: ChronosDeliveryTarget;
  binding: string;
  scope?: EventScopeInput;
}) {
  const delivery = resumableChronosDelivery(input.pipelineName, input.target, input.scope);
  if (!delivery || delivery.binding !== input.binding) return 'unverified';
  return readScheduledOutboxDeliveryState(
    delivery.target.surface,
    input.scope,
    `chronos:${input.scheduleId}:${input.runId}`
  );
}

export function readChronosScheduleEntryDeliveryState(
  schedule: ScheduledPipeline,
  scope?: EventScopeInput
) {
  if (!schedule.lastRunId || (!schedule.deliver_to && !schedule.lastRunRequiresDelivery))
    return undefined;
  if (!schedule.deliver_to || !schedule.lastRunDeliveryHash) return 'unverified';
  try {
    return readChronosScheduledDeliveryState({
      scheduleId: schedule.id,
      runId: schedule.lastRunId,
      pipelineName: schedule.name,
      binding: schedule.lastRunDeliveryHash,
      target: schedule.deliver_to as ChronosDeliveryTarget,
      scope,
    });
  } catch {
    return 'unverified';
  }
}

/** Enqueue one validated schedule result directly into the selected surface outbox. */
export function enqueueChronosDelivery(input: ChronosDeliveryInput): string {
  const scheduleId = String(input.scheduleId || '').trim();
  const pipelineName = String(input.pipelineName || '').trim();
  const runId = String(input.runId || '').trim();
  if (!scheduleId || !pipelineName || !runId) {
    throw new Error('scheduleId, pipelineName, and runId are required for Chronos delivery.');
  }
  const target = validateChronosDeliveryTarget(input.target);
  assertChronosScopedDestination(target, input.scope);
  const channel = resolveChronosDeliveryChannel(target.channel);
  const rendered = renderChronosDeliveryMessage({
    scheduleId,
    pipelineName,
    status: input.status,
    context: input.context,
    template: target.template,
  });
  if (!rendered) throw new Error('[POLICY_VIOLATION] Chronos delivery rendered an empty message.');
  return enqueueSurfaceOutboxMessage({
    surface: target.surface,
    correlationId: `chronos:${scheduleId}:${runId}`,
    channel,
    // An empty thread_ts means “post to the channel”. Using the channel id as
    // a thread timestamp makes Slack attempt to reply to a nonexistent thread.
    threadTs: target.thread_ts || '',
    text: rendered,
    source: 'system',
    ...(input.scope ? { scope: input.scope } : {}),
    // A daemon retry for the same claimed run must reuse the existing outbox
    // record instead of creating a second provider delivery.
    deduplicationKey: `chronos:${scheduleId}:${runId}`,
  });
}
