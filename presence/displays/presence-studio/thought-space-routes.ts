/**
 * Shared Thought Space HTTP + SSE routes and vanilla module routes for
 * Presence Studio (Phase A-1).
 */
import * as path from 'node:path';
import type express from 'express';
import { z } from 'zod';
import { parseSafeJsonObjectValue } from '@agent/core/foundation';
import { normalizeLocale } from '@agent/core/foundation/locale-normalize';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';
import { readSurfaceStringParam } from '@agent/core/surface/surface-request-input';
import { t as catalogT, type VocabularyKey } from '@agent/core/t';
import {
  PresenceStudioViewerError,
  narrowPresenceStudioTenant,
  requirePresenceStudioLocalAdmin,
  resolvePresenceStudioViewerContext,
} from './security.js';
import {
  ThoughtSpaceRuntimeManager,
  type ThoughtSpaceAttentionAction,
  type ThoughtSpaceRuntimeOptions,
} from './thought-space-runtime.js';
import { THOUGHT_SPACE_PROMOTION_TARGETS } from './thought-space-promotions.js';

export const THOUGHT_SPACE_ROUTE = '/thought-space';
export const THOUGHT_SPACE_HTML_FILE =
  'presence/displays/presence-studio/static/thought-space.html';

export const THOUGHT_SPACE_SHARED_UI_MODULES: Readonly<Record<string, string>> = Object.freeze({
  '/shared-ui/thought-space.js': 'libs/shared-ui/vanilla/thought-space.js',
  '/shared-ui/thought-space-layout.js': 'libs/shared-ui/vanilla/thought-space-layout.js',
});

export const THOUGHT_SPACE_VOCABULARY_KEYS = [
  'presence_studio:thought_space_page_title',
  'presence_studio:thought_space_title',
  'presence_studio:thought_space_subtitle',
  'presence_studio:thought_space_transport_label',
  'presence_studio:thought_space_transport_native',
  'presence_studio:thought_space_transport_gemini',
  'presence_studio:thought_space_local_only',
  'presence_studio:thought_space_prompt_placeholder',
  'presence_studio:thought_space_send',
  'presence_studio:thought_space_voice_start',
  'presence_studio:thought_space_voice_stop',
  'presence_studio:thought_space_interrupt',
  'presence_studio:thought_space_synthesize_table',
  'presence_studio:thought_space_synthesize_flow',
  'presence_studio:thought_space_transcript_heading',
  'presence_studio:thought_space_back_home',
  'presence_studio:thought_space_promote_heading',
  'presence_studio:thought_space_promote_decision',
  'presence_studio:thought_space_promote_mission',
  'presence_studio:thought_space_promote_agenda',
  'presence_studio:thought_space_promote_command_label',
  'presence_studio:thought_space_promote_copied',
  'presence_studio:thought_space_thinking',
  'presence_studio:thought_space_focus_prefix',
  'presence_studio:thought_space_send_error',
  'presence_studio:thought_space_synthesize_chart',
  'presence_studio:thought_space_synthesize_sequence',
  'presence_studio:thought_space_synthesize_sketch',
  'presence_studio:thought_space_add_image',
  'presence_studio:thought_space_voice_readout_on',
  'presence_studio:thought_space_voice_readout_off',
  'presence_studio:thought_space_voice_idle',
  'presence_studio:thought_space_voice_listening',
  'presence_studio:thought_space_voice_speaking',
  'presence_studio:thought_space_voice_stopped',
  'presence_studio:thought_space_voice_unsupported',
  'presence_studio:thought_space_voice_denied',
  'presence_studio:thought_space_replay_audio',
  'presence_studio:thought_space_copy_command',
  'presence_studio:thought_space_copied_ok',
  'presence_studio:thought_space_save_sketch',
  'presence_studio:thought_space_image_too_large',
  'presence_studio:thought_space_artifact_added',
] as const satisfies readonly VocabularyKey[];

const createSessionSchema = z.object({
  title: z.string().trim().max(200).optional(),
  tenant: z.string().trim().max(64).optional(),
  project_id: z.string().trim().max(120).optional(),
  locale: z.string().trim().max(16).optional(),
  preferred_transport: z.enum(['kyberion_native', 'gemini_live', 'external_realtime']).optional(),
  local_only: z.boolean().optional(),
  attention_mode: z.enum(['calm', 'balanced', 'active']).optional(),
});

const turnSchema = z.object({
  text: z.string().trim().min(1).max(4000),
});

const promoteSchema = z.object({
  target: z.enum(THOUGHT_SPACE_PROMOTION_TARGETS),
});

const attentionSchema: z.ZodType<ThoughtSpaceAttentionAction> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hover'),
    target: z.object({
      kind: z.enum(['node', 'shelf', 'artifact']),
      id: z.string().trim().min(1).max(120),
      since_ms: z.number().int().nonnegative(),
    }),
  }),
  z.object({ kind: z.literal('clear_hover') }),
  z.object({
    kind: z.literal('pin'),
    node_id: z.string().trim().min(1).max(120),
    pinned: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('view'),
    view: z.enum(['board', 'graph', 'mindmap', 'outline']),
  }),
  z.object({
    kind: z.literal('mode'),
    mode: z.enum(['calm', 'balanced', 'active']),
  }),
  z.object({
    kind: z.literal('open_shelf'),
    shelf_id: z.string().trim().min(1).max(120),
  }),
  z.object({
    kind: z.literal('close_artifact'),
    artifact_id: z.string().trim().min(1).max(120),
  }),
  z.object({
    kind: z.literal('synthesize_visual'),
    visual_kind: z.enum(['table', 'flow', 'chart', 'sequence', 'sketch']),
  }),
  z.object({
    kind: z.literal('add_media'),
    title: z.string().trim().min(1).max(200),
    media_url: z
      .string()
      .trim()
      .min(1)
      .max(750_000)
      .regex(/^(?:data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+|\/[^/].*)$/iu),
    media_mime: z.string().trim().max(80).optional(),
    caption: z.string().trim().max(400).optional(),
  }),
  z.object({
    kind: z.literal('switch_transport'),
    preferred: z.enum(['kyberion_native', 'gemini_live', 'external_realtime']).optional(),
    local_only: z.boolean().optional(),
  }),
]);

function readRepoSource(relPath: string): string {
  return safeReadFile(pathResolver.rootResolve(relPath), { encoding: 'utf8' }) as string;
}

function sendRouteError(res: express.Response, error: unknown): void {
  const status = error instanceof PresenceStudioViewerError ? error.status : 500;
  const message = error instanceof Error ? error.message : 'Unexpected Shared Thought Space error.';
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ ok: false, error: message });
}

function authorizeThoughtSpaceViewer(
  req: express.Request,
  requestedTenant?: string
): { tenantSlug?: string } {
  const viewer = resolvePresenceStudioViewerContext(req);
  requirePresenceStudioLocalAdmin(viewer);
  const narrowed = narrowPresenceStudioTenant(viewer, requestedTenant);
  const tenantSlug =
    Array.isArray(narrowed) && narrowed.length > 0
      ? narrowed[0]
      : Array.isArray(viewer.tenantSlugs) && viewer.tenantSlugs.length > 0
        ? viewer.tenantSlugs[0]
        : viewer.loopbackDefaultTenant;
  return { tenantSlug };
}

function assertSessionInScope(
  manager: ThoughtSpaceRuntimeManager,
  sessionId: string,
  req: express.Request
) {
  const session = manager.getSession(sessionId);
  const requestedTenant = readSurfaceStringParam(req.query.tenant);
  const viewer = resolvePresenceStudioViewerContext(req);
  requirePresenceStudioLocalAdmin(viewer);
  if (requestedTenant) {
    narrowPresenceStudioTenant(viewer, requestedTenant);
  }
  if (!session) return null;
  if (session.tenantSlug) {
    narrowPresenceStudioTenant(viewer, session.tenantSlug);
  }
  return session;
}

/**
 * Serve the Shared Thought Space vanilla ES modules (`/shared-ui/thought-space*.js`)
 * before `registerUiGalleryRoutes` binds `/shared-ui/:file`.
 */
export function registerThoughtSpaceModuleRoutes(app: express.Express): void {
  for (const [routePath, sourcePath] of Object.entries(THOUGHT_SPACE_SHARED_UI_MODULES)) {
    const content = readRepoSource(sourcePath);
    app.get(routePath, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.type('text/javascript; charset=utf-8').send(content);
    });
  }
}

export interface RegisterThoughtSpaceRoutesOptions extends ThoughtSpaceRuntimeOptions {
  manager?: ThoughtSpaceRuntimeManager;
  htmlPath?: string;
}

/** Register `/thought-space` page, vocabulary, session CRUD, turn, attention, and SSE routes. */
export function registerThoughtSpaceRoutes(
  app: express.Express,
  options: RegisterThoughtSpaceRoutesOptions = {}
): ThoughtSpaceRuntimeManager {
  const manager = options.manager ?? new ThoughtSpaceRuntimeManager(options);
  const htmlPath = options.htmlPath ?? pathResolver.rootResolve(THOUGHT_SPACE_HTML_FILE);

  app.get(THOUGHT_SPACE_ROUTE, (_req, res) => {
    try {
      const html = safeReadFile(htmlPath, { encoding: 'utf8' }) as string;
      res.setHeader('Cache-Control', 'no-store');
      res.type('text/html; charset=utf-8').send(html);
    } catch (error) {
      sendRouteError(res, error);
    }
  });

  app.get('/api/thought-space/vocabulary', (req, res) => {
    const locale = normalizeLocale(readSurfaceStringParam(req.query.locale)) ?? 'en';
    const texts = Object.fromEntries(
      THOUGHT_SPACE_VOCABULARY_KEYS.map((key) => [key, catalogT(key, undefined, locale)])
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, locale, texts });
  });

  app.post('/api/thought-space/sessions', async (req, res) => {
    try {
      const rawBody = parseSafeJsonObjectValue(req.body ?? {}, 'thought space create session');
      const parsed = createSessionSchema.safeParse(rawBody);
      if (!parsed.success) {
        res.setHeader('Cache-Control', 'no-store');
        return res
          .status(400)
          .json({ ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid request.' });
      }
      const { tenantSlug } = authorizeThoughtSpaceViewer(req, parsed.data.tenant);
      const created = await manager.createSession({
        tenantSlug,
        projectId: parsed.data.project_id,
        title: parsed.data.title,
        locale: parsed.data.locale,
        preferredTransport: parsed.data.preferred_transport,
        localOnly: parsed.data.local_only,
        attentionMode: parsed.data.attention_mode,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ ok: true, ...created });
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  app.get('/api/thought-space/sessions/:id', (req, res) => {
    try {
      const sessionId = path.basename(readSurfaceStringParam(req.params.id) ?? '');
      const session = assertSessionInScope(manager, sessionId, req);
      res.setHeader('Cache-Control', 'no-store');
      if (!session)
        return res.status(404).json({ ok: false, error: 'Thought space session not found.' });
      const snapshot = manager.getSnapshot(sessionId);
      return res.json({ ok: true, ...snapshot });
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  app.post('/api/thought-space/sessions/:id/turn', async (req, res) => {
    try {
      const sessionId = path.basename(readSurfaceStringParam(req.params.id) ?? '');
      const session = assertSessionInScope(manager, sessionId, req);
      res.setHeader('Cache-Control', 'no-store');
      if (!session)
        return res.status(404).json({ ok: false, error: 'Thought space session not found.' });

      const rawBody = parseSafeJsonObjectValue(req.body ?? {}, 'thought space turn');
      const parsed = turnSchema.safeParse(rawBody);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid turn.' });
      }
      const result = await manager.submitTurn(sessionId, parsed.data.text);
      return res.json({ ok: true, ...result });
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  app.post('/api/thought-space/sessions/:id/attention', (req, res) => {
    try {
      const sessionId = path.basename(readSurfaceStringParam(req.params.id) ?? '');
      const session = assertSessionInScope(manager, sessionId, req);
      res.setHeader('Cache-Control', 'no-store');
      if (!session)
        return res.status(404).json({ ok: false, error: 'Thought space session not found.' });

      const rawBody = parseSafeJsonObjectValue(req.body ?? {}, 'thought space attention');
      const parsed = attentionSchema.safeParse(rawBody);
      if (!parsed.success) {
        return res
          .status(400)
          .json({
            ok: false,
            error: parsed.error.issues[0]?.message ?? 'Invalid attention payload.',
          });
      }
      const updated = manager.applyAttention(sessionId, parsed.data);
      return res.json({ ok: true, ...updated });
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  app.post('/api/thought-space/sessions/:id/interrupt', (req, res) => {
    try {
      const sessionId = path.basename(readSurfaceStringParam(req.params.id) ?? '');
      const session = assertSessionInScope(manager, sessionId, req);
      res.setHeader('Cache-Control', 'no-store');
      if (!session)
        return res.status(404).json({ ok: false, error: 'Thought space session not found.' });
      manager.interrupt(sessionId);
      return res.json({ ok: true });
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  app.post('/api/thought-space/sessions/:id/promote', (req, res) => {
    try {
      const sessionId = path.basename(readSurfaceStringParam(req.params.id) ?? '');
      const session = assertSessionInScope(manager, sessionId, req);
      res.setHeader('Cache-Control', 'no-store');
      if (!session)
        return res.status(404).json({ ok: false, error: 'Thought space session not found.' });

      const rawBody = parseSafeJsonObjectValue(req.body ?? {}, 'thought space promote');
      const parsed = promoteSchema.safeParse(rawBody);
      if (!parsed.success) {
        return res
          .status(400)
          .json({
            ok: false,
            error: parsed.error.issues[0]?.message ?? 'Invalid promotion target.',
          });
      }
      const promoted = manager.promoteSession(sessionId, parsed.data.target);
      return res.json({ ok: true, ...promoted });
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  app.get('/api/thought-space/sessions/:id/events', (req, res) => {
    try {
      const sessionId = path.basename(readSurfaceStringParam(req.params.id) ?? '');
      const session = assertSessionInScope(manager, sessionId, req);
      if (!session) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(404).json({ ok: false, error: 'Thought space session not found.' });
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const writeEvent = (state: unknown) => {
        res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      };
      writeEvent(session.coordinator.getState());
      const unsub = manager.subscribe(sessionId, writeEvent);
      req.on('close', () => {
        unsub();
      });
      return undefined;
    } catch (error) {
      return sendRouteError(res, error);
    }
  });

  return manager;
}
