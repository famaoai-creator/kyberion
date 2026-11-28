import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withExecutionContext } from '../authority.js';
import {
  enqueueChronosDelivery,
  renderChronosDeliveryMessage,
  readChronosScheduledDeliveryState,
  resumableChronosDelivery,
  scopeChronosDeliveryContext,
  resolveChronosDeliveryChannel,
  validateChronosDeliveryTarget,
} from './chronos-delivery.js';
import { assertSurfaceOutboxDeliveryAuthorized } from './surface-delivery.js';
import { validatePipelineAdf } from '../pipeline/pipeline-contract.js';
import { pathResolver } from '../path-resolver.js';
import { safeReadFile, safeRmSync } from '../secure-io.js';
import {
  clearSurfaceOutboxMessage,
  deadLetterSurfaceOutboxMessage,
  replaySurfaceDeadLetter,
  listSurfaceOutboxMessages,
  transitionScheduledOutboxAttempt,
} from './surface-coordination-store.js';

const ownerLookup = vi.hoisted(() => vi.fn());
vi.mock('../organization/member-registry.js', async (original) => ({
  ...(await original<object>()),
  resolveMemberByPrincipal: ownerLookup,
}));

it('binds the approved Slack direct target to the active personal owner', () => {
  const target = { surface: 'slack' as const, channel: 'env:KYBERION_OPERATOR_SLACK_DM' };
  const scope = { tier: 'personal' as const, nhi_id: 'user:owner' };
  vi.stubEnv('KYBERION_OPERATOR_SLACK_DM', 'U123');
  vi.stubEnv('KYBERION_SURFACE_CHANNEL_MODES', '{}');
  ownerLookup.mockReturnValue({
    member_id: 'owner',
    external_identities: [{ issuer: 'https://slack.com', subject: 'U123' }],
  });
  expect(resumableChronosDelivery('personal schedule', target, scope)?.target.channel).toBe('U123');
  expect(() =>
    resumableChronosDelivery('personal schedule', { ...target, thread_ts: '123' }, scope)
  ).toThrow(/verified owner DM/);
  expect(() =>
    resumableChronosDelivery('personal schedule', target, { ...scope, nhi_id: 'user:other' })
  ).toThrow(/verified owner DM/);
  const queued = {
    ...target,
    channel: 'U123',
    scope: { ...scope, scope_kind: 'system' as const },
    source: 'system' as const,
    correlation_id: 'chronos:personal:run',
    message_id: 'fixture',
    thread_ts: '',
    text: 'fixture',
    created_at: '2026-10-01T00:00:00Z',
  };
  expect(() => assertSurfaceOutboxDeliveryAuthorized(queued)).not.toThrow();
  vi.stubEnv('KYBERION_OPERATOR_SLACK_DM', 'U987');
  expect(() => assertSurfaceOutboxDeliveryAuthorized(queued)).toThrow(
    'SURFACE_OUTBOX_SCHEDULE_DESTINATION_DENIED'
  );
  expect(() => resumableChronosDelivery('personal schedule', target, scope)).toThrow(
    /verified owner DM/
  );
  vi.stubEnv('KYBERION_OPERATOR_SLACK_DM', 'U123');
  ownerLookup.mockReturnValue(null);
  expect(() => resumableChronosDelivery('personal schedule', target, scope)).toThrow(
    /verified owner DM/
  );
});

it('binds scheduled external delivery to an opted-in confidential tenant channel', () => {
  const target = { surface: 'slack' as const, channel: 'C-TEAM' };
  const scope = { tier: 'confidential' as const, tenant_slug: 'acme' };
  const configure = (scheduled_delivery: boolean, max_tier: string) =>
    vi.stubEnv(
      'KYBERION_SURFACE_CHANNEL_MODES',
      JSON.stringify({
        slack: { 'C-TEAM': { mode: 'team', tenant_slug: 'acme', scheduled_delivery, max_tier } },
      })
    );
  configure(true, 'confidential');
  expect(resumableChronosDelivery('schedule', target, scope)?.binding).toMatch(/^[a-f0-9]{64}$/);
  expect(() =>
    resumableChronosDelivery('schedule', target, { ...scope, tenant_slug: 'other' })
  ).toThrow(/same-tenant/);
  expect(() =>
    resumableChronosDelivery('schedule', target, { ...scope, project_id: 'narrower' })
  ).toThrow(/same-tenant/);
  configure(true, 'public');
  expect(() => resumableChronosDelivery('schedule', target, scope)).toThrow(/same-tenant/);
  configure(false, 'confidential');
  expect(() => resumableChronosDelivery('schedule', target, scope)).toThrow(/same-tenant/);
});

const createdMessageIds: string[] = [];
const createdChronosMessageIds: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  withExecutionContext('infrastructure_sentinel', () => {
    const fixtures = [
      ['slack', 'chronos:daily-report:run-1'],
      ['slack', 'chronos:channel-report:run-channel'],
      ['chronos', 'chronos:organization-daily-digest:run-chronos-1'],
      ['chronos', 'chronos:durable-queue:retry-fixture'],
    ];
    for (const [surface, key] of fixtures) {
      const digest = createHash('sha256').update(key).digest('hex');
      safeRmSync(
        pathResolver.resolve(
          `active/shared/coordination/channels/${surface}/outbox-admissions/${digest}.json`
        ),
        { force: true }
      );
    }
  });
  withExecutionContext('slack_bridge', () => {
    for (const messageId of createdMessageIds.splice(0)) {
      clearSurfaceOutboxMessage('slack', messageId);
    }
  });
  withExecutionContext('chronos_gateway', () => {
    for (const messageId of createdChronosMessageIds.splice(0)) {
      clearSurfaceOutboxMessage('chronos', messageId);
    }
  });
});

describe('chronos-delivery', () => {
  it('pins the resolved destination and enumerates required pipeline data', () => {
    const target = { surface: 'slack' as const, channel: 'env:KYBERION_OPERATOR_SLACK_DM' };
    vi.stubEnv('KYBERION_OPERATOR_SLACK_DM', 'user-a');
    const first = resumableChronosDelivery('Report', target);
    expect(first?.target.channel).toBe('user-a');
    expect(
      resumableChronosDelivery('Report', { ...target, template: '{{context.report.count}}' })
        ?.contextKeys
    ).toEqual(['context.report.count']);
    vi.stubEnv('KYBERION_OPERATOR_SLACK_DM', 'user-b');
    expect(resumableChronosDelivery('Report', target)?.binding).not.toBe(first?.binding);
  });

  it('recovers scalar values from completed channels without substituting redacted data', () => {
    const node = { output_channels_snapshot: { report: { count: 3 } } };
    expect(scopeChronosDeliveryContext(['context.report.count'], [node])).toEqual({
      report: { count: 3 },
    });
    expect(
      scopeChronosDeliveryContext(
        ['context.report.count'],
        [node, { ...node, redacted_channels: ['report'] }]
      )
    ).toBeUndefined();
    expect(scopeChronosDeliveryContext(['context.report'], [node])).toBeUndefined();
    expect(scopeChronosDeliveryContext(['context.missing'], [node])).toBeUndefined();
  });

  it('does not send a scoped schedule result to an external surface', () => {
    expect(() =>
      enqueueChronosDelivery({
        scheduleId: 'private',
        pipelineName: 'Private report',
        runId: 'private-run',
        status: 'succeeded',
        target: { surface: 'slack', channel: 'fixture' },
        scope: { tier: 'confidential', scope_kind: 'tenant', tenant_slug: 'fixture-a' },
      })
    ).toThrow(/local Chronos inbox/);
  });

  it('accepts deliver_to as a first-class validated schedule field', () => {
    const pipeline = validatePipelineAdf({
      action: 'pipeline',
      schedule: {
        cron: '0 9 * * *',
        deliver_to: { surface: 'slack', channel: '#ops', template: '{{status}}' },
      },
      steps: [{ op: 'system:log', params: { message: 'ok' } }],
    });
    expect(pipeline.schedule?.deliver_to).toMatchObject({
      surface: 'slack',
      channel: '#ops',
    });
  });

  it('validates the shipped digest schedule that delivers to Chronos', () => {
    // Schema and the runtime allowlist must agree, or chronos silently skips the file.
    const adf = JSON.parse(
      safeReadFile(pathResolver.rootResolve('pipelines/organization-daily-digest.json'), {
        encoding: 'utf8',
      }) as string
    );
    expect(validatePipelineAdf(adf).schedule?.deliver_to).toMatchObject({ surface: 'chronos' });
    // The cross-tenant text must never land in the system-namespace outbox:
    // only counts are delivered; the text lives in per-organization artifacts.
    const template = String(adf.schedule.deliver_to.template);
    expect(template).not.toMatch(/organization_digest\.(text|tenants|organizations)\b/);
    expect(template).toContain('organization_digest.totals.');
    const rendered = renderChronosDeliveryMessage({
      scheduleId: 'organization-daily-digest',
      pipelineName: 'Organization daily digest',
      status: 'succeeded',
      context: {
        organization_digest: {
          status: 'attention',
          organization_count: 5,
          totals: {
            due_operations: 3,
            deadlines: 1,
            pending_decisions: 2,
            open_incidents: 1,
            expiring_services: 0,
          },
        },
      },
      template,
    });
    expect(rendered).not.toContain('{{');
    expect(rendered).toContain('5');
  });

  it('renders a bounded schedule template from pipeline context', () => {
    expect(
      renderChronosDeliveryMessage({
        scheduleId: 'daily-report',
        pipelineName: 'Daily report',
        status: 'succeeded',
        context: { report: { count: 3 } },
        template: '{{pipeline_name}}: {{context.report.count}} ({{status}}) {{missing}}',
      })
    ).toBe('Daily report: 3 (succeeded) {{missing}}');
  });

  it('enqueues direct delivery into the selected surface outbox', () => {
    const messagePath = withExecutionContext('chronos_gateway', () =>
      enqueueChronosDelivery({
        scheduleId: 'daily-report',
        pipelineName: 'Daily report',
        runId: 'run-1',
        status: 'succeeded',
        context: { report: { count: 3 } },
        target: {
          surface: 'slack',
          channel: '#ops',
          thread_ts: 'thread-1',
          template: '{{pipeline_name}} count={{context.report.count}}',
        },
      })
    );
    const message = listSurfaceOutboxMessages('slack').find(
      (entry) => entry.correlation_id === 'chronos:daily-report:run-1'
    );
    if (message) createdMessageIds.push(message.message_id);
    expect(messagePath.replaceAll('\\', '/')).toContain('/coordination/channels/slack/outbox/');
    expect(message).toBeDefined();

    expect(message).toMatchObject({
      correlation_id: 'chronos:daily-report:run-1',
      channel: '#ops',
      thread_ts: 'thread-1',
      text: 'Daily report count=3',
      source: 'system',
      deduplication_key: 'chronos:daily-report:run-1',
    });
  });

  it('delivers to the local Chronos outbox without an external chat bridge', () => {
    const messagePath = withExecutionContext('chronos_gateway', () =>
      enqueueChronosDelivery({
        scheduleId: 'organization-daily-digest',
        pipelineName: 'Organization daily digest',
        runId: 'run-chronos-1',
        status: 'succeeded',
        context: { organization_digest: { text: 'digest body' } },
        target: {
          surface: 'chronos',
          channel: 'chronos',
          template: '{{context.organization_digest.text}}',
        },
      })
    );
    const message = listSurfaceOutboxMessages('chronos').find(
      (entry) => entry.correlation_id === 'chronos:organization-daily-digest:run-chronos-1'
    );
    if (message) createdChronosMessageIds.push(message.message_id);
    expect(messagePath.replaceAll('\\', '/')).toContain('/coordination/channels/chronos/outbox/');
    expect(message).toMatchObject({ channel: 'chronos', text: 'digest body', source: 'system' });
  });

  it('retains the scheduled queue receipt after a receiver removes the message', () => {
    withExecutionContext('chronos_gateway', () => {
      const delivery = {
        scheduleId: 'durable-queue',
        pipelineName: 'Durable queue',
        runId: 'retry-fixture',
        status: 'succeeded' as const,
        target: { surface: 'chronos' as const, channel: 'chronos' },
      };
      const path = enqueueChronosDelivery(delivery);
      const binding = resumableChronosDelivery(delivery.pipelineName, delivery.target)!.binding;
      const state = (override = binding) =>
        readChronosScheduledDeliveryState({ ...delivery, binding: override });
      expect(state()).toBe('queued');
      expect(state('stale binding')).toBe('unverified');
      const message = listSurfaceOutboxMessages('chronos').find(
        (entry) => entry.correlation_id === 'chronos:durable-queue:retry-fixture'
      );
      expect(message).toBeDefined();
      expect(transitionScheduledOutboxAttempt(message!, 'claim')).toBe('claimed');
      expect(transitionScheduledOutboxAttempt(message!, 'claim')).toBe('uncertain');
      expect(state()).toBe('confirmation_required');
      const dead = deadLetterSurfaceOutboxMessage('chronos', message!.message_id, {
        kind: 'transient',
        retryable: false,
        reason: 'response unknown',
      });
      expect(dead).not.toBeNull();
      const replay = (deduplicationKey?: string) =>
        replaySurfaceDeadLetter('chronos', dead!.dead_letter_id, {
          operatorId: 'fixture',
          deduplicationKey,
        });
      try {
        expect(() => replay()).toThrow('CHRONOS_DELIVERY_REPLAY_UNVERIFIED');
        expect(() => replay('new-key')).toThrow('CHRONOS_DELIVERY_ADMISSION_CONFLICT');
        transitionScheduledOutboxAttempt(message!, 'rejected');
        expect(replay()).toBe(path);
      } finally {
        safeRmSync(
          pathResolver.resolve(
            `active/shared/coordination/channels/chronos/dead-letter/${dead!.dead_letter_id}.json`
          ),
          { force: true }
        );
      }
      expect(transitionScheduledOutboxAttempt(message!, 'claim')).toBe('claimed');
      expect(transitionScheduledOutboxAttempt(message!, 'acknowledge')).toBe('sent');
      expect(transitionScheduledOutboxAttempt(message!, 'claim')).toBe('sent');
      clearSurfaceOutboxMessage('chronos', message!.message_id);
      expect(enqueueChronosDelivery(delivery)).toBe(path);
      expect(state()).toBe('delivered');
      expect(
        listSurfaceOutboxMessages('chronos').some(
          (entry) => entry.message_id === message!.message_id
        )
      ).toBe(false);
      expect(() => enqueueChronosDelivery({ ...delivery, pipelineName: 'Edited' })).toThrow(
        'CHRONOS_DELIVERY_ADMISSION_CONFLICT'
      );
    });
  });

  it.each([
    ['ready', 'claim', 'claimed', 'confirmation_required'],
    ['ready', 'acknowledge', 'missing', 'queued'],
    ['ready', 'rejected', 'missing', 'queued'],
    ['sending', 'claim', 'uncertain', 'confirmation_required'],
    ['sending', 'acknowledge', 'sent', 'delivered'],
    ['sending', 'rejected', 'claimed', 'queued'],
    ['sent', 'claim', 'sent', 'delivered'],
    ['sent', 'acknowledge', 'sent', 'delivered'],
    ['sent', 'rejected', 'sent', 'delivered'],
  ] as const)(
    'checks persistent delivery transitions from %s on %s',
    (initial, action, result, observed) => {
      withExecutionContext('chronos_gateway', () => {
        const delivery = {
          scheduleId: 'delivery-transition-model',
          pipelineName: 'Delivery transition model',
          runId: `${process.pid}-${initial}-${action}`,
          status: 'succeeded' as const,
          target: { surface: 'chronos' as const, channel: 'chronos' },
        };
        enqueueChronosDelivery(delivery);
        const message = listSurfaceOutboxMessages('chronos').find(
          (entry) => entry.correlation_id === `chronos:${delivery.scheduleId}:${delivery.runId}`
        );
        expect(message).toBeDefined();
        createdChronosMessageIds.push(message!.message_id);
        if (initial !== 'ready')
          expect(transitionScheduledOutboxAttempt(message!, 'claim')).toBe('claimed');
        if (initial === 'sent')
          expect(transitionScheduledOutboxAttempt(message!, 'acknowledge')).toBe('sent');
        if (result === 'missing') {
          expect(() => transitionScheduledOutboxAttempt(message!, action)).toThrow(
            'CHRONOS_DELIVERY_ATTEMPT_MISSING'
          );
        } else {
          expect(transitionScheduledOutboxAttempt(message!, action)).toBe(result);
        }
        const binding = resumableChronosDelivery(delivery.pipelineName, delivery.target)!.binding;
        expect(readChronosScheduledDeliveryState({ ...delivery, binding })).toBe(observed);
      });
    }
  );

  it('rejects unsupported surfaces and empty targets before writing', () => {
    expect(() =>
      enqueueChronosDelivery({
        scheduleId: 'daily-report',
        pipelineName: 'Daily report',
        runId: 'run-2',
        status: 'succeeded',
        target: { surface: 'email', channel: 'ops@example.com' },
      })
    ).toThrow(/Unsupported Chronos delivery surface/);
    expect(() =>
      enqueueChronosDelivery({
        scheduleId: 'daily-report',
        pipelineName: 'Daily report',
        runId: 'run-3',
        status: 'succeeded',
        target: { surface: 'slack', channel: '' },
      })
    ).toThrow(/channel must be bounded/);
  });

  it('leaves thread_ts empty for a channel-level delivery', () => {
    const messagePath = withExecutionContext('chronos_gateway', () =>
      enqueueChronosDelivery({
        scheduleId: 'channel-report',
        pipelineName: 'Channel report',
        runId: 'run-channel',
        status: 'succeeded',
        target: { surface: 'slack', channel: 'C123' },
      })
    );
    const message = listSurfaceOutboxMessages('slack').find(
      (entry) => entry.correlation_id === 'chronos:channel-report:run-channel'
    );
    if (message) createdMessageIds.push(message.message_id);
    expect(messagePath.replaceAll('\\', '/')).toContain('/coordination/channels/slack/outbox/');
    expect(message).toMatchObject({ channel: 'C123', thread_ts: '' });
  });

  it('resolves an allowlisted env channel reference and fails closed when unset', () => {
    expect(
      resolveChronosDeliveryChannel('env:KYBERION_OPERATOR_SLACK_DM', {
        KYBERION_OPERATOR_SLACK_DM: ' U0TESTDM ',
      })
    ).toBe('U0TESTDM');
    expect(resolveChronosDeliveryChannel('#ops', {})).toBe('#ops');
    expect(() => resolveChronosDeliveryChannel('env:KYBERION_OPERATOR_SLACK_DM', {})).toThrow(
      /\[CONFIG_MISSING\].*KYBERION_OPERATOR_SLACK_DM/
    );
    expect(() =>
      validateChronosDeliveryTarget({ surface: 'slack', channel: 'env:SLACK_BOT_TOKEN' })
    ).toThrow(/not allowlisted: SLACK_BOT_TOKEN/);
    expect(
      validateChronosDeliveryTarget({ surface: 'slack', channel: 'env:KYBERION_OPERATOR_SLACK_DM' })
        .channel
    ).toBe('env:KYBERION_OPERATOR_SLACK_DM');
  });

  it('refuses to enqueue an env channel delivery while the env var is unset', () => {
    vi.stubEnv('KYBERION_OPERATOR_SLACK_DM', '');
    expect(() =>
      withExecutionContext('chronos_gateway', () =>
        enqueueChronosDelivery({
          scheduleId: 'env-dm-report',
          pipelineName: 'Env DM report',
          runId: 'run-env-unset',
          status: 'succeeded',
          target: { surface: 'slack', channel: 'env:KYBERION_OPERATOR_SLACK_DM' },
        })
      )
    ).toThrow(/CONFIG_MISSING/);
    expect(
      listSurfaceOutboxMessages('slack').some(
        (entry) => entry.correlation_id === 'chronos:env-dm-report:run-env-unset'
      )
    ).toBe(false);
  });
});
