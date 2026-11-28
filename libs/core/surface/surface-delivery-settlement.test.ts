import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clearSurfaceDeadTarget: vi.fn(),
  listOutbox: vi.fn(),
  transition: vi.fn(),
  deadLetterSurfaceOutboxMessage: vi.fn(),
  markSurfaceDeadTarget: vi.fn(),
  updateSurfaceOutboxMessage: vi.fn(),
  sendOpsAlert: vi.fn(),
}));

vi.mock('./surface-coordination-store.js', () => ({
  clearSurfaceDeadTarget: mocks.clearSurfaceDeadTarget,
  listSurfaceOutboxMessages: mocks.listOutbox,
  transitionScheduledOutboxAttempt: mocks.transition,
  deadLetterSurfaceOutboxMessage: mocks.deadLetterSurfaceOutboxMessage,
  markSurfaceDeadTarget: mocks.markSurfaceDeadTarget,
  updateSurfaceOutboxMessage: mocks.updateSurfaceOutboxMessage,
}));
vi.mock('../daemon/ops-alert.js', () => ({ sendOpsAlert: mocks.sendOpsAlert }));

vi.mock('../organization/tenant-registry.js', async (original) => ({
  ...(await original<object>()),
  resolveTenant: vi.fn(),
}));

afterEach(() => vi.unstubAllEnvs());

import {
  assertSurfaceOutboxDeliveryAuthorized,
  drainSurfaceOutbox,
  recordSurfaceDeliverySuccess,
  settleSurfaceOutboxFailure,
} from './surface-delivery.js';

const message = {
  message_id: 'SLACK-OUTBOX-1',
  surface: 'slack',
  correlation_id: 'corr-1',
  channel: 'C123',
  thread_ts: '',
  text: '通知',
  source: 'system' as const,
  created_at: '2026-07-18T00:00:00.000Z',
};

describe('surface delivery settlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('dead-letters permanent failures, records the dead target, and alerts operators', () => {
    const decision = settleSurfaceOutboxFailure('slack', message, {
      status: 404,
      message: 'unknown channel',
    });

    expect(decision).toMatchObject({ dead_letter: true, attempt_count: 1 });
    expect(mocks.markSurfaceDeadTarget).toHaveBeenCalledWith(
      'slack',
      'C123',
      expect.objectContaining({ kind: 'not_found', retryable: false })
    );
    expect(mocks.deadLetterSurfaceOutboxMessage).toHaveBeenCalledWith(
      'slack',
      'SLACK-OUTBOX-1',
      expect.objectContaining({ kind: 'not_found' })
    );
    expect(mocks.sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'critical',
        dedupe_key: 'surface-dead-letter:slack:C123',
      })
    );
    expect(mocks.updateSurfaceOutboxMessage).not.toHaveBeenCalled();
  });

  it('settles a personal system message in its owner partition without publishing a shared alert', () => {
    const scope = {
      scope_kind: 'system' as const,
      tier: 'personal' as const,
      nhi_id: 'user:owner',
    };
    settleSurfaceOutboxFailure('slack', { ...message, scope }, { status: 403 });
    expect(mocks.deadLetterSurfaceOutboxMessage).toHaveBeenCalledWith(
      'slack',
      message.message_id,
      expect.objectContaining({ kind: 'forbidden' }),
      scope
    );
    expect(mocks.sendOpsAlert).not.toHaveBeenCalled();
  });

  it('persists retry metadata for transient failures without dead-lettering', () => {
    const decision = settleSurfaceOutboxFailure('slack', message, new Error('ETIMEDOUT'), 1_000);

    expect(decision).toMatchObject({ dead_letter: false, attempt_count: 1 });
    expect(mocks.updateSurfaceOutboxMessage).toHaveBeenCalledWith(
      'slack',
      'SLACK-OUTBOX-1',
      expect.objectContaining({
        attempt_count: 1,
        last_error_kind: 'transient',
        next_attempt_at: new Date(2_000).toISOString(),
      })
    );
    expect(mocks.deadLetterSurfaceOutboxMessage).not.toHaveBeenCalled();
  });

  it('clears a dead-target marker after successful delivery', () => {
    recordSurfaceDeliverySuccess('slack', 'C123');
    expect(mocks.clearSurfaceDeadTarget).toHaveBeenCalledWith('slack', 'C123');
  });

  it('holds an ambiguous scheduled send and does not call the provider after recovery', async () => {
    const queued = {
      ...message,
      correlation_id: 'chronos:schedule:run',
      deduplication_key: 'chronos:schedule:run',
    };
    const deliver = vi.fn().mockRejectedValue(new Error('response timeout'));
    mocks.listOutbox.mockReturnValue([queued]);
    mocks.transition.mockReturnValueOnce('claimed').mockReturnValueOnce('uncertain');
    expect(await drainSurfaceOutbox('slack', deliver)).toEqual({ delivered: 0, failed: 1 });
    expect(await drainSurfaceOutbox('slack', deliver)).toEqual({ delivered: 0, failed: 1 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(mocks.updateSurfaceOutboxMessage).not.toHaveBeenCalled();
    expect(mocks.deadLetterSurfaceOutboxMessage).toHaveBeenCalledWith(
      'slack',
      queued.message_id,
      expect.objectContaining({
        retryable: false,
        reason: expect.stringContaining('Verify the provider'),
      })
    );
  });

  it('rechecks the schedule destination when a queued tenant message is drained', () => {
    const queued = {
      ...message,
      correlation_id: 'chronos:schedule:run',
      scope: {
        scope_kind: 'tenant' as const,
        tier: 'confidential' as const,
        tenant_slug: 'tenant-a',
      },
    };
    vi.stubEnv(
      'KYBERION_SURFACE_CHANNEL_MODES',
      JSON.stringify({
        slack: { C123: { mode: 'team', tenant_slug: 'tenant-a', scheduled_delivery: true } },
      })
    );
    expect(() => assertSurfaceOutboxDeliveryAuthorized(queued)).not.toThrow();
    vi.stubEnv('KYBERION_SURFACE_CHANNEL_MODES', '{}');
    expect(() => assertSurfaceOutboxDeliveryAuthorized(queued)).toThrow(
      'SURFACE_OUTBOX_SCHEDULE_DESTINATION_DENIED'
    );
  });

  it('rejects tenant delivery without an active channel binding', () => {
    expect(() =>
      assertSurfaceOutboxDeliveryAuthorized({
        ...message,
        scope: {
          scope_kind: 'tenant',
          tier: 'confidential',
          tenant_slug: 'tenant-a',
        },
      })
    ).toThrow('SURFACE_OUTBOX_SCOPE_BINDING_REQUIRED');
  });
});
