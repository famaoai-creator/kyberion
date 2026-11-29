import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route.js';

const { poll, stop, start } = vi.hoisted(() => ({
  poll: vi.fn(() => []),
  stop: vi.fn(),
  start: vi.fn(),
}));

vi.mock('@agent/core/bridge-poll-loop', () => ({ startBridgePollLoop: start }));
vi.mock('./helpers', () => ({ createEventPoller: () => poll, readEvents: vi.fn() }));
vi.mock('../../../../../lib/ops/ops-request-guard', () => ({
  guardOpsRequest: () => undefined,
  requireOpsAccess: () => undefined,
}));
vi.mock('../../../../../lib/ops/ops-viewer', () => ({
  resolveOpsViewerForRequest: () => ({ context: { tierAccess: ['public'] } }),
  viewerErrorResponse: () => new Response(null, { status: 403 }),
  viewerScopeTenantSlugs: () => 'all',
  withViewerExecutionContext: (_context: unknown, run: () => unknown) => run(),
}));

function request(signal: AbortSignal) {
  return new NextRequest('http://localhost/api/ops/collaboration/stream', { signal });
}

describe('collaboration stream abort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    start.mockReturnValue({ stop });
  });

  it('ends an already aborted stream before polling', async () => {
    const abort = new AbortController();
    abort.abort();
    const response = await GET(request(abort.signal));

    await expect(response.body!.getReader().read()).resolves.toMatchObject({ done: true });
    expect(poll).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('ends a pending read and stops polling on abort', async () => {
    const abort = new AbortController();
    const response = await GET(request(abort.signal));
    const reader = response.body!.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    const pending = reader.read();

    abort.abort();

    await expect(pending).resolves.toMatchObject({ done: true });
    expect(poll).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });
});
