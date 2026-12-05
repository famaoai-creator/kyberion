/**
 * Customer-room routes — exactly these, everything else is a plain 404:
 *
 *   GET  /health          liveness
 *   GET  /r               the page (the invite token is in the URL fragment, never sent here)
 *   GET  /assets/<f>      the page's stylesheets
 *   GET  /assets/avatars/<f> product talking-avatar SVGs (fixed allowlist)
 *   GET  /js/app/*.js     the page's compiled modules
 *   GET  /js/ui/<f>       shared vanilla UI modules (fixed allowlist)
 *   POST /api/view        Authorization: Bearer <token> -> facade `view`
 *   POST /api/respond     Authorization: Bearer <token> -> facade `respond`
 *   POST /api/attachment  Authorization: Bearer <token> -> facade `attachment`
 *   POST /api/converse    Authorization: Bearer <token> -> facade `converse`
 *   POST /api/avatar      Authorization: Bearer <token> -> facade `avatar`
 *   POST /api/speak       Authorization: Bearer <token> -> loopback voice-hub WAV proxy
 *   POST /api/live/session Authorization: Bearer <token> -> mint one-time WS ticket
 *   WS   /api/live        same-origin Gemini Live relay (ticket auth)
 *
 * One process serves one tenant, fixed at start; nothing in a request can
 * change it. The token is read from the Authorization header only, handed to
 * the facade on STDIN, and never logged or echoed.
 */
import type express from 'express';
import expressModule from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import {
  fixedWindowLimiter,
  parseTrustedProxies,
  resolveClientAddress,
  type TrustedProxies,
} from '@agent/core/foundation/rate-limit';
import * as path from 'node:path';
import { sha256Hex } from '@agent/core/foundation/hash';
import { pathResolver } from '@agent/core/path-resolver';
import type { FacadeSpawner, FacadeVerb } from './facade.js';
import { SPEAK_MAX_TEXT_CHARS, synthesizeViaVoiceHub } from './voice-speak.js';
import { LIVE_WS_PATH, type LiveHearingAgendaView, type LiveSessionManager } from './live-relay.js';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  // blob: carries the agenda images the page fetched with the token header.
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const TOKEN_PATTERN = /^inv-[a-f0-9]{16}\.[A-Za-z0-9_-]{43}$/u;
export const MAX_BODY_BYTES = 64 * 1024;
export const ATTACHMENT_ID_PATTERN = /^[a-f0-9]{64}$/u;
export const MAX_ATTACHMENT_BYTES = 512 * 1024;
/** The only image types the room serves, and the leading bytes each must start with. */
const ATTACHMENT_TYPES: Record<string, (bytes: Buffer) => boolean> = {
  'image/png': (bytes) =>
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (bytes) =>
    bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  'image/webp': (bytes) =>
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP',
};
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;
const MAX_ATTACHMENT_BASE64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

/**
 * The image in a facade `attachment` answer, or null when it is not one the
 * room may serve (type outside the allowlist, not base64, empty, too large,
 * or bytes that do not start like the declared type).
 */
export function decodeAttachment(
  body: Record<string, unknown>
): { mediaType: string; bytes: Buffer } | null {
  const mediaType = body.media_type;
  const encoded = body.bytes_base64;
  if (typeof mediaType !== 'string' || !Object.hasOwn(ATTACHMENT_TYPES, mediaType)) return null;
  if (typeof encoded !== 'string' || encoded.length === 0) return null;
  if (encoded.length > MAX_ATTACHMENT_BASE64 || encoded.length % 4 !== 0) return null;
  if (!BASE64_PATTERN.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) return null;
  return ATTACHMENT_TYPES[mediaType](bytes) ? { mediaType, bytes } : null;
}

export const ASSET_FILES: readonly string[] = [
  'app.css',
  'kyberion-ui.css',
  'kyberion-ui-tokens.css',
];

export const UI_MODULE_FILES: readonly string[] = [
  'avatar.js',
  'charts.js',
  'charts-cartesian.js',
  'charts-compact.js',
  'charts-core.js',
  'charts-diagram.js',
  'charts-scale.js',
  'dialog.js',
  'drawing.js',
  'drawing-core.js',
  'drawing-engine.js',
  'forms.js',
  'forms-camera.js',
  'forms-core.js',
  'kyberion-ui.js',
  'kyberion-ui-vocabulary.js',
  'lipsync.js',
  'pads.js',
  'speech-player.js',
  'thought-space-layout.js',
  'thought-space.js',
  'toolbar.js',
  'voice.js',
  'voice-controller.js',
];

export const AVATAR_ASSET_FILES: readonly string[] = [
  'kyberion-neutral.svg',
  'kyberion-joy.svg',
  'kyberion-thinking.svg',
  'kyberion-listening.svg',
  'kyberion-blink.svg',
];

export const AVATAR_EXPRESSION_PARAMS: readonly string[] = [
  'neutral',
  'joy',
  'thinking',
  'listening',
  'blink',
];

/** Customer-safe failure reasons the facade may return, and their HTTP status. */
const REASON_STATUS: Record<string, number> = {
  invalid_request: 400,
  invalid_link: 404,
  not_found: 404,
  expired: 410,
  revoked: 410,
  closed: 410,
  updating: 409,
  stale_version: 409,
  invalid_answers: 422,
  not_entitled: 403,
  live_unavailable: 501,
  synthesis_unavailable: 501,
  unavailable: 503,
};

export interface CustomerRoomRouteOptions {
  spawner: FacadeSpawner;
  staticDir: string;
  /** Directory holding the compiled browser modules (served under `/js/app`). */
  jsDir: string;
  /** Directory holding the shared vanilla UI modules (served under `/js/ui`). */
  uiDir?: string;
  /** Directory holding product avatar SVGs (served under `/assets/avatars`). */
  avatarsDir?: string;
  /** Optional voice-hub synthesis override (tests). */
  synthesizeSpeech?: typeof synthesizeViaVoiceHub;
  /** Optional Gemini Live relay session manager (2b). */
  liveManager?: LiveSessionManager;
  /** The page, already filled with its language data. */
  renderPage: (acceptLanguage: string | undefined) => string;
  log?: (message: string) => void;
  apiLimitPerMinute?: number;
  pageLimitPerMinute?: number;
  converseLimitPerMinute?: number;
  converseConcurrency?: number;
  speakLimitPerMinute?: number;
  speakConcurrency?: number;
  liveSessionLimitPerMinute?: number;
  /** Image fetches per client address per minute (not counted against `apiLimitPerMinute`). */
  attachmentLimitPerMinute?: number;
  /** Image fetches (facade child processes) in flight at once, across every caller. */
  attachmentConcurrency?: number;
  /** Image fetches in flight at once from one client address (so one cannot take every slot). */
  attachmentConcurrencyPerAddress?: number;
  /** Client addresses tracked by the image budget; beyond it new addresses wait, none is evicted. */
  attachmentMaxKeys?: number;
  /**
   * Reverse proxies (public ingress) whose forwarded headers name the client.
   * Default: nobody, so every limit keys on the socket address.
   */
  trustedProxies?: TrustedProxies;
}

const SPEAK_LANGUAGES: readonly ('en' | 'ja')[] = ['en', 'ja'];
export const DEFAULT_ATTACHMENT_LIMIT_PER_MINUTE = 120;
export const DEFAULT_ATTACHMENT_CONCURRENCY = 4;
export const DEFAULT_ATTACHMENT_CONCURRENCY_PER_ADDRESS = 2;
export const DEFAULT_ATTACHMENT_MAX_KEYS = 1024;
export const DEFAULT_CONVERSE_LIMIT_PER_MINUTE = 30;
export const DEFAULT_CONVERSE_CONCURRENCY = 4;
export const DEFAULT_SPEAK_LIMIT_PER_MINUTE = 30;
export const DEFAULT_SPEAK_CONCURRENCY = 2;
export const DEFAULT_LIVE_SESSION_LIMIT_PER_MINUTE = 10;

interface Failure {
  ok: false;
  reason: string;
  errors?: Array<{ entry_id: string; error: string }>;
}

function failure(reason: string): Failure {
  return { ok: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function securityHeaders(
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
}

function bearerToken(req: express.Request): string | null {
  const header = req.header('authorization');
  if (typeof header !== 'string') return null;
  const match = /^Bearer (\S+)$/u.exec(header);
  return match && TOKEN_PATTERN.test(match[1]) ? match[1] : null;
}

const DIAGNOSTIC_CODE_PATTERN = /^[A-Za-z0-9_]{1,64}$/u;

/**
 * Map one facade answer to `{status, body}`. Unknown or malformed output is
 * `unavailable`. `diagnostic` is the facade's reason code for an unexpected
 * failure: logged by the room, never part of the body the customer gets.
 */
export function interpretFacadeOutput(stdout: string): {
  status: number;
  body: Record<string, unknown>;
  diagnostic?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: 503, body: failure('unavailable') as unknown as Record<string, unknown> };
  }
  if (!isRecord(parsed)) {
    return { status: 503, body: failure('unavailable') as unknown as Record<string, unknown> };
  }
  if (parsed.ok === true) return { status: 200, body: parsed };
  const reason = typeof parsed.reason === 'string' ? parsed.reason : 'unavailable';
  const diagnostic =
    typeof parsed.diagnostic_code === 'string' &&
    DIAGNOSTIC_CODE_PATTERN.test(parsed.diagnostic_code)
      ? parsed.diagnostic_code
      : undefined;
  const status = REASON_STATUS[reason];
  if (status === undefined) {
    return {
      status: 503,
      body: failure('unavailable') as unknown as Record<string, unknown>,
      ...(diagnostic ? { diagnostic } : {}),
    };
  }
  const body: Failure = failure(reason);
  if (reason === 'invalid_answers' && Array.isArray(parsed.errors)) {
    body.errors = parsed.errors
      .filter(isRecord)
      .filter((item) => typeof item.entry_id === 'string' && typeof item.error === 'string')
      .slice(0, 100)
      .map((item) => ({ entry_id: String(item.entry_id), error: String(item.error) }));
  }
  return {
    status,
    body: body as unknown as Record<string, unknown>,
    ...(diagnostic ? { diagnostic } : {}),
  };
}

/** Why a facade run produced no usable answer (for the room's log; no request data). */
function outcomeDiagnostic(outcome: { status: number | null; aborted: boolean } | null): string {
  if (!outcome) return 'spawn_failed';
  if (outcome.aborted) return 'child_aborted';
  return outcome.status === null ? 'child_not_run' : `child_exit_${outcome.status}_no_output`;
}

/**
 * The key every per-client limit uses: the socket address, or — only when
 * that peer is a declared proxy — the rightmost `X-Forwarded-For` hop that is
 * not itself a declared proxy (`Forwarded` is never read). IPv6 callers share
 * their /56 (`ipKeyGenerator`), so one cannot rotate through its own range.
 * Express `trust proxy` stays off.
 */
function clientAddressOf(trustedProxies: TrustedProxies) {
  return (req: express.Request): string =>
    ipKeyGenerator(
      resolveClientAddress({
        peer: req.socket.remoteAddress,
        forwardedFor: req.headers['x-forwarded-for'],
        trustedProxies,
      })
    );
}

function limiter(limit: number, clientAddress: (req: express.Request) => string) {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => clientAddress(req),
    // Forwarded headers are read by clientAddress alone, never by Express.
    validate: { xForwardedForHeader: false, trustProxy: false },
    handler: (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '60');
      res.status(429).json(failure('unavailable'));
    },
  });
}

/**
 * The image route's own guard: a fixed window per client address (see
 * `clientAddressOf`) plus a cap on facade runs
 * in flight. The window refuses new addresses when full instead of evicting,
 * so churning addresses cannot reset a limited caller's bucket. A slot is
 * held until the facade run settles, not until the client goes away: a
 * dropped connection does not stop the child, so it must keep its slot.
 */
function attachmentGuard(
  limits: {
    limitPerMinute: number;
    concurrency: number;
    perAddressConcurrency: number;
    maxKeys: number;
  },
  clientAddress: (req: express.Request) => string
) {
  const limit = limits.limitPerMinute;
  const concurrency = limits.concurrency;
  const window = fixedWindowLimiter({
    windowMs: 60_000,
    maxKeys: limits.maxKeys,
    eviction: 'deny',
  });
  const perAddressConcurrency = limits.perAddressConcurrency;
  let inFlight = 0;
  // Only addresses with a run in flight are kept (at most `concurrency` entries).
  const perAddress = new Map<string, number>();
  const refuse = (res: express.Response, retryAfterSeconds: number): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', String(retryAfterSeconds));
    res.status(429).json(failure('unavailable'));
  };
  return {
    /** Per-address budget, before the body is read. */
    window: (req: express.Request, res: express.Response, next: express.NextFunction): void => {
      const decision = window.take(clientAddress(req), limit);
      if ('retryAfterMs' in decision) {
        refuse(res, Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
        return;
      }
      next();
    },
    /** Run `handler` holding an in-flight slot until it settles, or refuse with 429. */
    async run(
      req: express.Request,
      res: express.Response,
      handler: () => Promise<void>
    ): Promise<void> {
      const address = clientAddress(req);
      const mine = perAddress.get(address) ?? 0;
      if (inFlight >= concurrency || mine >= perAddressConcurrency) {
        refuse(res, 1);
        return;
      }
      inFlight += 1;
      perAddress.set(address, mine + 1);
      try {
        await handler();
      } finally {
        inFlight -= 1;
        const left = (perAddress.get(address) ?? 1) - 1;
        if (left > 0) perAddress.set(address, left);
        else perAddress.delete(address);
      }
    },
  };
}

export function registerCustomerRoomRoutes(
  app: express.Express,
  options: CustomerRoomRouteOptions
): void {
  const log = options.log ?? (() => {});
  const clientAddress = clientAddressOf(options.trustedProxies ?? parseTrustedProxies('').proxies);
  const apiLimiter = limiter(options.apiLimitPerMinute ?? 60, clientAddress);
  const pageLimiter = limiter(options.pageLimitPerMinute ?? 120, clientAddress);
  const liveSessionLimiter = limiter(
    options.liveSessionLimitPerMinute ?? DEFAULT_LIVE_SESSION_LIMIT_PER_MINUTE,
    clientAddress
  );
  const attachmentLimiter = attachmentGuard(
    {
      limitPerMinute: options.attachmentLimitPerMinute ?? DEFAULT_ATTACHMENT_LIMIT_PER_MINUTE,
      concurrency: options.attachmentConcurrency ?? DEFAULT_ATTACHMENT_CONCURRENCY,
      perAddressConcurrency:
        options.attachmentConcurrencyPerAddress ?? DEFAULT_ATTACHMENT_CONCURRENCY_PER_ADDRESS,
      maxKeys: options.attachmentMaxKeys ?? DEFAULT_ATTACHMENT_MAX_KEYS,
    },
    clientAddress
  );
  const converseLimiter = attachmentGuard(
    {
      limitPerMinute: options.converseLimitPerMinute ?? DEFAULT_CONVERSE_LIMIT_PER_MINUTE,
      concurrency: options.converseConcurrency ?? DEFAULT_CONVERSE_CONCURRENCY,
      perAddressConcurrency: 2,
      maxKeys: options.attachmentMaxKeys ?? DEFAULT_ATTACHMENT_MAX_KEYS,
    },
    clientAddress
  );
  const speakLimiter = attachmentGuard(
    {
      limitPerMinute: options.speakLimitPerMinute ?? DEFAULT_SPEAK_LIMIT_PER_MINUTE,
      concurrency: options.speakConcurrency ?? DEFAULT_SPEAK_CONCURRENCY,
      perAddressConcurrency: 2,
      maxKeys: options.attachmentMaxKeys ?? DEFAULT_ATTACHMENT_MAX_KEYS,
    },
    clientAddress
  );
  const uiDir = options.uiDir ?? pathResolver.rootResolve('libs/shared-ui/vanilla');
  const avatarsDir =
    options.avatarsDir ??
    pathResolver.rootResolve('presence/displays/presence-studio/static/assets/avatars');
  const synthesizeSpeech = options.synthesizeSpeech ?? synthesizeViaVoiceHub;
  const verifiedTokenCache = new Map<string, number>();
  const TOKEN_CACHE_TTL_MS = 60_000;

  app.disable('x-powered-by');
  app.use(securityHeaders);

  app.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, surface: 'customer-room' });
  });

  app.get('/r', pageLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(options.renderPage(req.header('accept-language')));
  });

  app.get('/assets/:file', pageLimiter, (req, res, next) => {
    const file = String(req.params.file);
    if (!ASSET_FILES.includes(file)) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(options.staticDir, file));
  });
  app.get('/assets/avatars/:file', pageLimiter, (req, res, next) => {
    const file = String(req.params.file);
    if (!AVATAR_ASSET_FILES.includes(file)) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(avatarsDir, file));
  });
  app.get('/js/ui/:file', pageLimiter, (req, res, next) => {
    const file = String(req.params.file);
    if (!UI_MODULE_FILES.includes(file)) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/javascript; charset=utf-8');
    res.sendFile(path.join(uiDir, file));
  });
  const moduleFile = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (/\.js$/u.test(req.path) && !/\.test\.js$/u.test(req.path)) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ ok: false, reason: 'not_found' });
  };
  app.use(
    '/js/app',
    pageLimiter,
    moduleFile,
    expressModule.static(options.jsDir, {
      index: false,
      fallthrough: true,
      dotfiles: 'ignore',
      etag: false,
    })
  );

  const handleApi =
    (verb: FacadeVerb) =>
    async (req: express.Request, res: express.Response): Promise<void> => {
      res.setHeader('Cache-Control', 'no-store');
      const token = bearerToken(req);
      if (!token) {
        res.status(404).json(failure('invalid_link'));
        return;
      }
      const body: unknown = req.body;
      if (!isRecord(body)) {
        res.status(400).json(failure('invalid_request'));
        return;
      }
      let input: Record<string, unknown>;
      if (verb === 'view') {
        input = { token };
      } else if (verb === 'attachment') {
        // Only the id is forwarded, and only in the shape of a stored image's content hash.
        if (
          typeof body.attachment_id !== 'string' ||
          !ATTACHMENT_ID_PATTERN.test(body.attachment_id)
        ) {
          res.status(400).json(failure('invalid_request'));
          return;
        }
        input = { token, attachment_id: body.attachment_id };
      } else if (verb === 'avatar') {
        const expr = typeof body.expression === 'string' ? body.expression : '';
        if (!AVATAR_EXPRESSION_PARAMS.includes(expr)) {
          res.status(404).json(failure('not_found'));
          return;
        }
        input = { token, expression: expr };
      } else if (verb === 'converse') {
        if (
          typeof body.content_hash !== 'string' ||
          typeof body.utterance !== 'string' ||
          body.utterance.length > 4000 ||
          (body.history !== undefined &&
            (!Array.isArray(body.history) || body.history.length > 32)) ||
          (body.drafts !== undefined && (!Array.isArray(body.drafts) || body.drafts.length > 100))
        ) {
          res.status(400).json(failure('invalid_request'));
          return;
        }
        input = {
          token,
          content_hash: body.content_hash,
          utterance: body.utterance,
          ...(typeof body.focus_entry_id === 'string'
            ? { focus_entry_id: body.focus_entry_id }
            : {}),
          ...(Array.isArray(body.history) ? { history: body.history } : {}),
          ...(Array.isArray(body.drafts) ? { drafts: body.drafts } : {}),
        };
      } else {
        // Only these fields are forwarded; a `tenant` (or anything else) in the body is dropped.
        // `general_question` goes through untouched: the facade owns its validation.
        if (typeof body.content_hash !== 'string' || !Array.isArray(body.answers)) {
          res.status(400).json(failure('invalid_request'));
          return;
        }
        input = { token, content_hash: body.content_hash, answers: body.answers };
        if (body.general_question !== undefined) input.general_question = body.general_question;
      }
      const outcome = await options.spawner(verb, input).catch(() => null);
      let result: { status: number; body: Record<string, unknown>; diagnostic?: string } =
        outcome && !outcome.aborted && outcome.stdout.trim()
          ? interpretFacadeOutput(outcome.stdout)
          : {
              status: 503,
              body: failure('unavailable') as unknown as Record<string, unknown>,
              diagnostic: outcomeDiagnostic(outcome),
            };
      if ((verb === 'attachment' || verb === 'avatar') && result.body.ok === true) {
        const image = decodeAttachment(result.body);
        if (image) {
          log(`[customer-room] ${verb} -> 200`);
          res.setHeader('Content-Type', image.mediaType);
          res.setHeader('Content-Length', String(image.bytes.length));
          res.setHeader('Content-Disposition', 'inline');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.status(200).end(image.bytes);
          return;
        }
        result = {
          status: verb === 'avatar' ? 404 : 503,
          body: failure(verb === 'avatar' ? 'not_found' : 'unavailable') as unknown as Record<
            string,
            unknown
          >,
          diagnostic: 'attachment_not_servable',
        };
      }
      log(
        `[customer-room] ${verb} -> ${result.status}${result.body.ok === true ? '' : ` ${String(result.body.reason)}`}${result.diagnostic ? ` (diagnostic: ${result.diagnostic})` : ''}`
      );
      res.status(result.status).json(result.body);
    };

  // An empty body is fine for `view`; the parser must still be tolerant of any content type.
  const jsonBody = expressModule.json({ limit: MAX_BODY_BYTES, type: () => true });
  app.post('/api/view', apiLimiter, jsonBody, (req, res, next) => {
    if (req.body === undefined || req.body === null || Object.keys(req.body).length === 0) {
      req.body = {};
    }
    void handleApi('view')(req, res).catch(next);
  });
  app.post('/api/respond', apiLimiter, jsonBody, (req, res, next) => {
    void handleApi('respond')(req, res).catch(next);
  });
  app.post('/api/attachment', attachmentLimiter.window, jsonBody, (req, res, next) => {
    void attachmentLimiter.run(req, res, () => handleApi('attachment')(req, res)).catch(next);
  });
  app.post('/api/converse', converseLimiter.window, jsonBody, (req, res, next) => {
    void converseLimiter.run(req, res, () => handleApi('converse')(req, res)).catch(next);
  });
  app.post('/api/avatar', attachmentLimiter.window, jsonBody, (req, res, next) => {
    void attachmentLimiter.run(req, res, () => handleApi('avatar')(req, res)).catch(next);
  });

  app.post('/api/speak', speakLimiter.window, jsonBody, (req, res, next) => {
    void speakLimiter
      .run(req, res, async () => {
        res.setHeader('Cache-Control', 'no-store');
        const token = bearerToken(req);
        if (!token) {
          res.status(404).json(failure('invalid_link'));
          return;
        }
        if (!isRecord(req.body) || typeof req.body.text !== 'string') {
          res.status(400).json(failure('invalid_request'));
          return;
        }
        const text = req.body.text.trim();
        if (!text || text.length > SPEAK_MAX_TEXT_CHARS) {
          res.status(400).json(failure('invalid_request'));
          return;
        }
        const rawLang =
          typeof req.body.language === 'string'
            ? req.body.language.toLowerCase().split('-')[0]
            : '';
        const language: 'ja' | 'en' = SPEAK_LANGUAGES.find((code) => code === rawLang) ?? 'en';
        const tokenHash = sha256Hex(token);
        const nowMs = Date.now();
        const cachedUntil = verifiedTokenCache.get(tokenHash);
        if (!cachedUntil || cachedUntil <= nowMs) {
          const outcome = await options.spawner('view', { token }).catch(() => null);
          const viewRes =
            outcome && !outcome.aborted && outcome.stdout.trim()
              ? interpretFacadeOutput(outcome.stdout)
              : { status: 503, body: failure('unavailable') as unknown as Record<string, unknown> };
          if (viewRes.status !== 200 || viewRes.body.state !== 'open') {
            res
              .status(viewRes.status === 200 ? 410 : viewRes.status)
              .json(viewRes.status === 200 ? failure('closed') : viewRes.body);
            return;
          }
          if (verifiedTokenCache.size > 1024) verifiedTokenCache.clear();
          verifiedTokenCache.set(tokenHash, nowMs + TOKEN_CACHE_TTL_MS);
        }
        const synth = await synthesizeSpeech(text, language);
        if (synth.ok === false) {
          res.status(synth.status).json(failure(synth.reason));
          return;
        }
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('Content-Length', String(synth.audio.length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        for (const [k, v] of Object.entries(synth.headers)) res.setHeader(k, v);
        res.status(200).end(synth.audio);
      })
      .catch(next);
  });

  app.post('/api/live/session', liveSessionLimiter, jsonBody, (req, res, next) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      const token = bearerToken(req);
      if (!token) {
        res.status(404).json(failure('invalid_link'));
        return;
      }
      const manager = options.liveManager;
      if (!manager || !manager.isConfigured()) {
        res.status(501).json(failure('live_unavailable'));
        return;
      }
      const outcome = await options.spawner('view', { token }).catch(() => null);
      const viewRes =
        outcome && !outcome.aborted && outcome.stdout.trim()
          ? interpretFacadeOutput(outcome.stdout)
          : { status: 503, body: failure('unavailable') as unknown as Record<string, unknown> };
      if (viewRes.status !== 200) {
        res.status(viewRes.status).json(viewRes.body);
        return;
      }
      if (viewRes.body.state !== 'open') {
        res.status(410).json(failure('closed'));
        return;
      }
      const ticketRes = manager.issueTicket(viewRes.body as unknown as LiveHearingAgendaView);
      if (ticketRes.ok === false) {
        res.status(REASON_STATUS[ticketRes.reason] ?? 503).json(failure(ticketRes.reason));
        return;
      }
      log('[customer-room] live/session -> 200');
      res.status(200).json({
        ok: true,
        ticket: ticketRes.ticket,
        ws_path: LIVE_WS_PATH,
        max_duration_ms: ticketRes.max_duration_ms,
      });
    })().catch(next);
  });

  // Body-parser failures (too large, malformed) and anything unexpected: a plain reason code.
  app.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ): void => {
      res.setHeader('Cache-Control', 'no-store');
      const status = isRecord(error) && typeof error.status === 'number' ? error.status : 500;
      if (status === 413) {
        res.status(413).json(failure('invalid_request'));
      } else if (status >= 400 && status < 500) {
        res.status(400).json(failure('invalid_request'));
      } else {
        res.status(503).json(failure('unavailable'));
      }
    }
  );
  app.use((_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ ok: false, reason: 'not_found' });
  });
}
