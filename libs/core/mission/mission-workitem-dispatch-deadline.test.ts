import { expect, it, vi } from 'vitest';
import {
  resolveWorkItemResponseTimeoutMs,
  runWithWorkItemResponseDeadline,
} from './mission-workitem-dispatch-review.js';

it('passes owner cancellation to the execution port and refuses a late result', async () => {
  const owner = new AbortController();
  const reason = new Error('Project delivery authority revoked');
  await expect(runWithWorkItemResponseDeadline(async (signal) => {
    owner.abort(reason);
    expect(signal.reason).toBe(reason);
    return 'late response';
  }, owner.signal)).rejects.toBe(reason);
});

it('refuses results returned after the WorkItem response deadline', async () => {
  vi.useFakeTimers();
  try {
    const response = runWithWorkItemResponseDeadline(async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return 'response after the deadline';
    });
    await Promise.all([
      expect(response).rejects.toThrow('[WORKITEM_RESPONSE_TIMEOUT]'),
      vi.advanceTimersByTimeAsync(resolveWorkItemResponseTimeoutMs()),
    ]);
  } finally {
    vi.useRealTimers();
  }
});
