import { randomUUID } from 'node:crypto';
import { startBridgePollLoop, type BridgePollLoopHandle } from '@agent/core/bridge-poll-loop';
import { NextRequest } from 'next/server';
import { type EventScopeFilter } from '@agent/core/event-scope';
import { guardOpsRequest, requireOpsAccess } from '../../../../../lib/ops/ops-request-guard';
import { CollaborationEventBatcher } from '../../../../../lib/ops/collaboration-stream';
import {
  resolveOpsViewerForRequest,
  viewerErrorResponse,
  viewerScopeTenantSlugs,
  withViewerExecutionContext,
} from '../../../../../lib/ops/ops-viewer';
import { readChronosOptionalStringParam } from '../../../../../lib/ops/request-input';
import { createEventPoller, readEvents } from './helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function sse(eventName: string, data: unknown, id?: string): string {
  return `${id ? `id: ${id}\n` : ''}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function GET(req: NextRequest) {
  const denied = guardOpsRequest(req);
  if (denied) return denied;
  const requiresAccess = requireOpsAccess(req, 'readonly');
  if (requiresAccess) return requiresAccess;
  const resolvedViewer = resolveOpsViewerForRequest(req);
  if (resolvedViewer.response) return resolvedViewer.response;

  const encoder = new TextEncoder();
  const missionId = readChronosOptionalStringParam(req.nextUrl.searchParams.get('mission'));
  const scopeKind = readChronosOptionalStringParam(req.nextUrl.searchParams.get('scope_kind'));
  const allowedScopeKinds = new Set([
    'system',
    'tenant',
    'organization',
    'project',
    'mission',
    'task',
    'session',
  ]);
  const scopeFilter: Omit<EventScopeFilter, 'tenant_slug' | 'tenant_slugs'> = {
    ...(readChronosOptionalStringParam(req.nextUrl.searchParams.get('organization'))
      ? {
          organization_id: readChronosOptionalStringParam(
            req.nextUrl.searchParams.get('organization')
          )!,
        }
      : {}),
    ...(readChronosOptionalStringParam(req.nextUrl.searchParams.get('project'))
      ? { project_id: readChronosOptionalStringParam(req.nextUrl.searchParams.get('project'))! }
      : {}),
    ...(readChronosOptionalStringParam(req.nextUrl.searchParams.get('task'))
      ? { task_id: readChronosOptionalStringParam(req.nextUrl.searchParams.get('task'))! }
      : {}),
    ...(readChronosOptionalStringParam(req.nextUrl.searchParams.get('session'))
      ? { session_id: readChronosOptionalStringParam(req.nextUrl.searchParams.get('session'))! }
      : {}),
    ...(scopeKind && allowedScopeKinds.has(scopeKind)
      ? { scope_kind: scopeKind as EventScopeFilter['scope_kind'] }
      : {}),
  };
  let tenantSlugs: string[] | 'all';
  try {
    tenantSlugs = viewerScopeTenantSlugs(
      resolvedViewer.context,
      readChronosOptionalStringParam(req.nextUrl.searchParams.get('tenant'))
    );
  } catch (error) {
    return viewerErrorResponse(error);
  }
  const tierAccess = resolvedViewer.context.tierAccess ?? ['public', 'confidential'];
  const requestedCursor = req.headers.get('last-event-id');
  let cursor = requestedCursor;
  let closed = false;
  let timer: BridgePollLoopHandle | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let abort: () => void;
  let batcher: CollaborationEventBatcher | undefined;

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) timer.stop();
    timer = undefined;
    if (ping) clearInterval(ping);
    batcher?.flush();
    req.signal.removeEventListener('abort', abort);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        if (closed) return;
        close();
        controller.close();
      };
      if (req.signal.aborted) {
        abort();
        return;
      }
      req.signal.addEventListener('abort', abort, { once: true });
      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const eventBatcher = new CollaborationEventBatcher((events) => {
        if (closed || events.length === 0) return;
        cursor = events[events.length - 1].id;
        write(sse(events.length === 1 ? events[0].type : 'batch', { events }, cursor));
      });
      batcher = eventBatcher;
      const pollEvents = createEventPoller(requestedCursor, (afterId, files) =>
        readEvents(afterId, missionId, tenantSlugs, scopeFilter, tierAccess, files)
      );
      const poll = () => {
        if (closed) return;
        const events = withViewerExecutionContext(resolvedViewer.context, pollEvents);
        for (const event of events) eventBatcher.push(event);
      };
      write('retry: 1500\n\n');
      poll();
      if (closed) return;
      timer = startBridgePollLoop({
        name: 'surface-sse:' + randomUUID(),
        intervalMs: 500,
        poll: poll,
      });
      ping = setInterval(() => write(': keep-alive\n\n'), 15_000);
    },
    cancel() {
      close();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
