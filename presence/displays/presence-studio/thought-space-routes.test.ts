import { describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';
import {
  registerThoughtSpaceModuleRoutes,
  registerThoughtSpaceRoutes,
} from './thought-space-routes.js';

type RouteHandler = (req: unknown, res: unknown) => unknown | Promise<unknown>;

function createFakeApp() {
  const routes = new Map<string, RouteHandler>();
  const app = {
    get(routePath: string, handler: RouteHandler) {
      routes.set(`GET ${routePath}`, handler);
    },
    post(routePath: string, handler: RouteHandler) {
      routes.set(`POST ${routePath}`, handler);
    },
  };
  return { app: app as unknown as import('express').Express, routes };
}

function fakeReq(
  options: {
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
    remoteAddress?: string;
  } = {}
) {
  return {
    params: options.params ?? {},
    query: options.query ?? {},
    body: options.body ?? {},
    headers: {},
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    path: '/api/thought-space',
    originalUrl: '/api/thought-space',
    url: '/api/thought-space',
    on: vi.fn(),
  } as never;
}

function fakeRes() {
  const chunks: string[] = [];
  const res = {
    statusCode: 200,
    contentType: '',
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    chunks,
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
    },
    type(mime: string) {
      res.contentType = mime;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
    send(payload: unknown) {
      res.body = payload;
      return res;
    },
    flushHeaders: vi.fn(),
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
  };
  return res;
}

describe('Presence Studio Shared Thought Space routes & runtime (Phase A-1)', () => {
  it('serves /shared-ui/thought-space*.js modules cleanly before ui-gallery', () => {
    const { app, routes } = createFakeApp();
    registerThoughtSpaceModuleRoutes(app);

    const modRes = fakeRes();
    routes.get('GET /shared-ui/thought-space.js')!(fakeReq(), modRes);
    expect(modRes.statusCode).toBe(200);
    expect(modRes.contentType).toContain('text/javascript');
    expect(String(modRes.body)).toContain('mountThoughtSpaceCanvas');

    const layoutRes = fakeRes();
    routes.get('GET /shared-ui/thought-space-layout.js')!(fakeReq(), layoutRes);
    expect(layoutRes.statusCode).toBe(200);
    expect(layoutRes.contentType).toContain('text/javascript');
    expect(String(layoutRes.body)).toContain('layoutGraphView');

    const runtimeData = String(
      safeReadFile(
        pathResolver.rootResolve(
          'presence/displays/presence-studio/presence-studio-runtime-data.ts'
        ),
        { encoding: 'utf8' }
      )
    );
    expect(runtimeData.indexOf('registerThoughtSpaceModuleRoutes(app)')).toBeGreaterThan(-1);
    expect(runtimeData.indexOf('registerThoughtSpaceModuleRoutes(app)')).toBeLessThan(
      runtimeData.indexOf('registerUiGalleryRoutes(app, staticDir)')
    );

    const serverSource = String(
      safeReadFile(pathResolver.rootResolve('presence/displays/presence-studio/server.ts'), {
        encoding: 'utf8',
      })
    );
    expect(serverSource).toContain('registerThoughtSpaceRoutes(presenceStudioData.app);');
  });

  it('denies remote unauthenticated requests and respects localOnly transport lock', async () => {
    const { app, routes } = createFakeApp();
    registerThoughtSpaceRoutes(app, {
      geminiLiveAvailable: () => true,
    });

    const deniedRes = fakeRes();
    await routes.get('POST /api/thought-space/sessions')!(
      fakeReq({ remoteAddress: '203.0.113.42', body: {} }),
      deniedRes
    );
    expect([401, 403]).toContain(deniedRes.statusCode);

    const createRes = fakeRes();
    await routes.get('POST /api/thought-space/sessions')!(
      fakeReq({
        body: {
          title: 'Private design sync',
          preferred_transport: 'gemini_live',
          local_only: true,
        },
      }),
      createRes
    );
    expect(createRes.statusCode).toBe(200);
    expect(createRes.body).toMatchObject({
      ok: true,
      transport: 'kyberion_native',
      local_only: true,
      gemini_live_available: true,
    });
  });

  it('drives dialogue turn, knowledge shelf retrieval, Deixis focus, calm throttling, A2UI synthesis, and SSE', async () => {
    let clockMs = 10_000;
    const retrieveKnowledge = vi.fn(async () => [
      {
        path: 'knowledge/confidential/default/architecture/voice-privacy.md',
        title: 'Tenant Voice Privacy',
        excerpt: 'Keep tenant recordings strictly inside confidential storage.',
        source_sha256: 'abc1234567890',
        tags: ['voice'],
        score: 0.92,
        tenant_slug: 'default',
      },
    ]);
    const replyGenerator = vi.fn(async (input) => ({
      text: `Ack (${input.userText}) [snapshot=${Boolean(input.snapshot)}]`,
    }));

    const { app, routes } = createFakeApp();
    registerThoughtSpaceRoutes(app, {
      now: () => clockMs,
      retrieveKnowledge,
      replyGenerator,
      geminiLiveAvailable: () => false,
    });

    // 1. Page and vocabulary endpoints
    const pageRes = fakeRes();
    routes.get('GET /thought-space')!(fakeReq(), pageRes);
    expect(pageRes.statusCode).toBe(200);
    expect(pageRes.contentType).toContain('text/html');
    expect(String(pageRes.body)).toContain('/thought-space.js');

    const vocabRes = fakeRes();
    routes.get('GET /api/thought-space/vocabulary')!(
      fakeReq({ query: { locale: 'ja' } }),
      vocabRes
    );
    expect(vocabRes.statusCode).toBe(200);
    expect(
      (vocabRes.body as { texts: Record<string, string> }).texts[
        'presence_studio:thought_space_title'
      ]
    ).toBe('共有思考空間');

    // 2. Create session
    const createRes = fakeRes();
    await routes.get('POST /api/thought-space/sessions')!(
      fakeReq({ body: { title: 'Phase A-1 Alignment', locale: 'en' } }),
      createRes
    );
    const sessionId = (createRes.body as { session_id: string }).session_id;
    expect(sessionId).toMatch(/^ts-/);

    // 3. Submit dialogue turn -> extracts concepts, summary, and Quiet Shelf items
    const turnRes = fakeRes();
    await routes.get('POST /api/thought-space/sessions/:id/turn')!(
      fakeReq({
        params: { id: sessionId },
        body: { text: 'We must keep audio isolated. Why use two adapters?' },
      }),
      turnRes
    );
    expect(turnRes.statusCode).toBe(200);
    const turnBody = turnRes.body as {
      ok: boolean;
      reply: string;
      history: Array<{ role: string; text: string }>;
      state: {
        nodes: Array<{ id: string; kind: string; label: string }>;
        shelf: Array<{ id: string; title: string; opened: boolean }>;
        running_summary: { bullets: string[] };
      };
    };
    expect(turnBody.history).toHaveLength(2);
    expect(turnBody.state.nodes).toHaveLength(2);
    expect(turnBody.state.nodes.map((n) => n.kind)).toEqual(['requirement', 'question']);
    expect(turnBody.state.shelf).toHaveLength(1);
    expect(turnBody.state.shelf[0]?.opened).toBe(false);
    expect(retrieveKnowledge).toHaveBeenCalledTimes(1);

    // 4. Pin node, hover node, open shelf, and synthesize both ui:table & ui:flow A2UI
    const pinRes = fakeRes();
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({
        params: { id: sessionId },
        body: { kind: 'pin', node_id: 'node-1', pinned: true },
      }),
      pinRes
    );
    expect(
      (pinRes.body as { state: { attention: { pinned_ids: string[] } } }).state.attention.pinned_ids
    ).toEqual(['node-1']);

    const shelfId = turnBody.state.shelf[0]!.id;
    const openShelfRes = fakeRes();
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({ params: { id: sessionId }, body: { kind: 'open_shelf', shelf_id: shelfId } }),
      openShelfRes
    );
    expect(
      (openShelfRes.body as { state: { shelf: Array<{ opened: boolean }> } }).state.shelf[0]?.opened
    ).toBe(true);

    const tableRes = fakeRes();
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({
        params: { id: sessionId },
        body: { kind: 'synthesize_visual', visual_kind: 'table' },
      }),
      tableRes
    );
    const artifactsAfterTable = (
      tableRes.body as {
        state: { opened_artifacts: Array<{ a2ui_messages?: Array<{ type: string }> }> };
      }
    ).state.opened_artifacts;
    expect(artifactsAfterTable.some((a) => a.a2ui_messages?.[0]?.type === 'ui:table')).toBe(true);

    const flowRes = fakeRes();
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({
        params: { id: sessionId },
        body: { kind: 'synthesize_visual', visual_kind: 'flow' },
      }),
      flowRes
    );
    const artifactsAfterFlow = (
      flowRes.body as {
        state: { opened_artifacts: Array<{ a2ui_messages?: Array<{ type: string }> }> };
      }
    ).state.opened_artifacts;
    expect(artifactsAfterFlow.some((a) => a.a2ui_messages?.[0]?.type === 'ui:flow')).toBe(true);

    for (const [visualKind, expectedType] of [
      ['chart', 'ui:donut'],
      ['sequence', 'ui:sequence'],
      ['sketch', 'ui:sketch-board'],
    ] as const) {
      const visRes = fakeRes();
      routes.get('POST /api/thought-space/sessions/:id/attention')!(
        fakeReq({
          params: { id: sessionId },
          body: { kind: 'synthesize_visual', visual_kind: visualKind },
        }),
        visRes
      );
      expect(visRes.statusCode).toBe(200);
      const arts = (
        visRes.body as {
          state: { opened_artifacts: Array<{ a2ui_messages?: Array<{ type: string }> }> };
        }
      ).state.opened_artifacts;
      expect(arts.some((a) => a.a2ui_messages?.[0]?.type === expectedType)).toBe(true);
    }

    const mediaRes = fakeRes();
    const tinyPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({
        params: { id: sessionId },
        body: { kind: 'add_media', title: 'Sketch', media_url: tinyPng, caption: 'Diagram' },
      }),
      mediaRes
    );
    expect(mediaRes.statusCode).toBe(200);
    const mediaArts = (
      mediaRes.body as { state: { opened_artifacts: Array<{ kind: string; media_url?: string }> } }
    ).state.opened_artifacts;
    expect(mediaArts.some((a) => a.kind === 'media' && a.media_url === tinyPng)).toBe(true);

    const badMediaRes = fakeRes();
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({
        params: { id: sessionId },
        body: { kind: 'add_media', title: 'Bad', media_url: 'javascript:alert(1)' },
      }),
      badMediaRes
    );
    expect(badMediaRes.statusCode).toBe(400);

    // 5. Switch to calm mode -> subsequent turn pauses automatic background extraction
    routes.get('POST /api/thought-space/sessions/:id/attention')!(
      fakeReq({ params: { id: sessionId }, body: { kind: 'mode', mode: 'calm' } }),
      fakeRes()
    );
    clockMs = 20_000;
    const calmTurnRes = fakeRes();
    await routes.get('POST /api/thought-space/sessions/:id/turn')!(
      fakeReq({ params: { id: sessionId }, body: { text: 'New idea that should not auto-add.' } }),
      calmTurnRes
    );
    const calmState = (
      calmTurnRes.body as {
        state: {
          nodes: unknown[];
          background_tasks: Array<{ status: string }>;
        };
      }
    ).state;
    expect(calmState.nodes).toHaveLength(2);
    expect(calmState.background_tasks[0]?.status).toBe('throttled');

    // 6. Promote drafts for decision_record, mission_outcome, and customer_agenda (non-mutating A2UI artifacts)
    for (const [target, expectedType] of [
      ['decision_record', 'ui:kv'],
      ['mission_outcome', 'ui:kv'],
      ['customer_agenda', 'ui:table'],
    ] as const) {
      const promoRes = fakeRes();
      routes.get('POST /api/thought-space/sessions/:id/promote')!(
        fakeReq({ params: { id: sessionId }, body: { target } }),
        promoRes
      );
      expect(promoRes.statusCode).toBe(200);
      const promoBody = promoRes.body as {
        draft: {
          target: string;
          cli_command: string;
          a2ui_artifact: { a2ui_messages: Array<{ type: string }> };
        };
      };
      expect(promoBody.draft.target).toBe(target);
      expect(promoBody.draft.cli_command.length).toBeGreaterThan(0);
      expect(promoBody.draft.a2ui_artifact.a2ui_messages[0]?.type).toBe(expectedType);
    }

    const badPromoRes = fakeRes();
    routes.get('POST /api/thought-space/sessions/:id/promote')!(
      fakeReq({ params: { id: sessionId }, body: { target: 'unknown' } }),
      badPromoRes
    );
    expect(badPromoRes.statusCode).toBe(400);

    // 7. SSE stream emits initial state frame + live subsequent updates
    const sseRes = fakeRes();
    routes.get('GET /api/thought-space/sessions/:id/events')!(
      fakeReq({ params: { id: sessionId } }),
      sseRes
    );
    expect(sseRes.headers['content-type']).toContain('text/event-stream');
    expect(sseRes.chunks.length).toBeGreaterThanOrEqual(1);
    expect(sseRes.chunks[0]).toContain('event: state');
  });
});
