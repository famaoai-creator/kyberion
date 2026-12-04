/**
 * Customer-room Gemini Multimodal Live WebSocket relay (HR-05, 2b).
 *
 * Security design:
 * - Two-step ticket handshake: `POST /api/live/session` authenticates the
 *   Bearer invite token through the governed `view` facade, checks that a
 *   Gemini Live key is configured, and mints a one-time, 60s-TTL ticket
 *   (`live-<32hex>`). The invite token never enters a WS URL, and the Gemini API
 *   key never leaves the server.
 * - `GET /api/live` upgrades to a same-origin WebSocket, requires `{type:'auth',ticket}`
 *   within 5s, consumes the ticket immediately, opens the upstream Gemini Live
 *   WebSocket with `buildLiveHearingSystemInstruction(view)`, and relays bounded
 *   audio/text frames with a strict max session duration and concurrency cap.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { getRegisteredEnvText } from '@agent/core/foundation';
import { pickByLocale } from '@agent/core/foundation/locale-normalize';
import { loadVocabularyCatalog } from '@agent/core/knowledge/vocabulary-catalog';
import { GeminiMultimodalLiveClient } from '@agent/shared-voice/gemini-live-client';

/** Customer-visible slice of a view payload for Live system instructions (2b). */
export interface LiveHearingAgendaView {
  agenda: {
    title: string;
    locale: 'ja' | 'en';
    from?: string;
    respond_by?: string;
    objective?: { statement: string; success_criteria?: string[] };
    presentation?: {
      opening_greeting?: string;
      delegation_boundary?: string;
    };
  };
  participant: { name: string; role: 'decider' | 'contributor' };
  entries: Array<{
    entry_id: string;
    kind: string;
    question: string;
    background?: string;
    options: Array<{
      label: string;
      value: unknown;
      impact?: { cost?: string; schedule?: string; scope?: string; rework?: string };
    }>;
    requires_customer: boolean;
    presentation?: {
      follow_up_hints?: string[];
      suggested_replies?: string[];
    };
  }>;
}

/**
 * Build the system instruction for Gemini Multimodal Live (2b) from a
 * customer-visible agenda view. Shares the same agenda scope and delegation
 * boundary as `converse.ts` without importing `reasoning-bootstrap` into the
 * `customer-room` server process.
 */
export function buildLiveHearingSystemInstruction(view: LiveHearingAgendaView): string {
  const { agenda, participant, entries } = view;
  const lang = pickByLocale(agenda.locale, { ja: 'Japanese', en: 'English' });
  const catalog = loadVocabularyCatalog();
  const defaultBoundary =
    catalog?.domains?.customer_decision?.converse_delegation_boundary_live?.[agenda.locale] ??
    'Never commit to prices, binding delivery dates, or contract terms; state that you will bring them back to our representative.';
  const boundary = agenda.presentation?.delegation_boundary ?? defaultBoundary;

  const lines = [
    `You are Kyberion's voice hearing assistant speaking naturally in ${lang} with ${participant.name} (${participant.role}).`,
    `Agenda title: ${agenda.title}`,
    ...(agenda.objective ? [`Hearing objective: ${agenda.objective.statement}`] : []),
    `Delegation boundary (strict): ${boundary}`,
    'Behavior rules:',
    '- Ask one item at a time, listen attentively, ask short clarifying follow-ups if an answer is vague, and briefly summarize what you captured before moving to the next item.',
    '- Never mention internal IDs, schemas, or internal systems. Only discuss the items listed below.',
    '- When all items are covered, invite the participant to review the sheet on screen and submit.',
    '',
    'Items to cover:',
    ...entries.map((entry, idx) => {
      const opts =
        entry.options.length > 0
          ? ` Options: ${entry.options.map((o) => o.label).join(' / ')}.`
          : '';
      const hints = entry.presentation?.follow_up_hints?.length
        ? ` Follow-up hints: ${entry.presentation.follow_up_hints.join('; ')}.`
        : '';
      return `${idx + 1}. ${entry.question}${entry.background ? ` (${entry.background})` : ''}${opts}${hints}`;
    }),
  ];
  return lines.join('\n');
}

export const LIVE_TICKET_TTL_MS = 60_000;
export const LIVE_AUTH_TIMEOUT_MS = 5_000;
export const LIVE_MAX_SESSION_MS = 10 * 60 * 1000;
export const LIVE_MAX_CONCURRENT_SESSIONS = 2;
export const LIVE_MAX_FRAME_BYTES = 128 * 1024;
export const LIVE_WS_PATH = '/api/live';
export const LIVE_TICKET_PATTERN = /^live-[a-f0-9]{32}$/u;

export interface LiveUpstreamSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: WebSocket.RawData) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export interface LiveRelayOptions {
  apiKey?: string;
  maxConcurrent?: number;
  maxSessionMs?: number;
  ticketTtlMs?: number;
  authTimeoutMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  createUpstreamSocket?: (url: string) => LiveUpstreamSocket;
}

interface PendingTicket {
  view: LiveHearingAgendaView;
  expiresAt: number;
}

export interface LiveSessionManager {
  isConfigured(): boolean;
  issueTicket(
    view: LiveHearingAgendaView
  ): { ok: true; ticket: string; max_duration_ms: number } | { ok: false; reason: string };
  consumeTicket(ticket: string): PendingTicket | null;
  activeCount(): number;
  maxConcurrent: number;
  maxSessionMs: number;
  authTimeoutMs: number;
  resolveApiKey(): string;
  createUpstreamSocket(url: string): LiveUpstreamSocket;
  log: (message: string) => void;
  markActive(delta: number): void;
}

export function resolveGeminiLiveApiKey(override?: string): string {
  return (
    override ||
    getRegisteredEnvText('KYBERION_GEMINI_API_KEY') ||
    getRegisteredEnvText('GEMINI_API_KEY') ||
    ''
  ).trim();
}

export function createLiveSessionManager(options: LiveRelayOptions = {}): LiveSessionManager {
  const now = options.now ?? (() => Date.now());
  const ticketTtlMs = options.ticketTtlMs ?? LIVE_TICKET_TTL_MS;
  const maxConcurrent = options.maxConcurrent ?? LIVE_MAX_CONCURRENT_SESSIONS;
  const maxSessionMs = options.maxSessionMs ?? LIVE_MAX_SESSION_MS;
  const authTimeoutMs = options.authTimeoutMs ?? LIVE_AUTH_TIMEOUT_MS;
  const tickets = new Map<string, PendingTicket>();
  let active = 0;

  function pruneExpired(): void {
    const t = now();
    for (const [key, entry] of tickets.entries()) {
      if (entry.expiresAt <= t) tickets.delete(key);
    }
  }

  return {
    maxConcurrent,
    maxSessionMs,
    authTimeoutMs,
    log: options.log ?? (() => {}),
    resolveApiKey: () => resolveGeminiLiveApiKey(options.apiKey),
    isConfigured: () => Boolean(resolveGeminiLiveApiKey(options.apiKey)),
    createUpstreamSocket: options.createUpstreamSocket ?? ((url: string) => new WebSocket(url)),
    activeCount: () => active,
    markActive: (delta: number) => {
      active = Math.max(0, active + delta);
    },
    issueTicket(view) {
      pruneExpired();
      if (!resolveGeminiLiveApiKey(options.apiKey)) {
        return { ok: false, reason: 'live_unavailable' };
      }
      if (active >= maxConcurrent) {
        return { ok: false, reason: 'unavailable' };
      }
      if (tickets.size >= 64) {
        return { ok: false, reason: 'unavailable' };
      }
      const ticket = `live-${randomBytes(16).toString('hex')}`;
      tickets.set(ticket, { view, expiresAt: now() + ticketTtlMs });
      return { ok: true, ticket, max_duration_ms: maxSessionMs };
    },
    consumeTicket(ticket) {
      pruneExpired();
      if (!LIVE_TICKET_PATTERN.test(ticket)) return null;
      const found = tickets.get(ticket);
      if (!found) return null;
      tickets.delete(ticket);
      if (found.expiresAt <= now()) return null;
      return found;
    },
  };
}

function sendJson(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function parseJsonObject(raw: WebSocket.RawData): Record<string, unknown> | null {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function handleLiveConnection(client: WebSocket, manager: LiveSessionManager): void {
  let authenticated = false;
  let closed = false;
  let upstream: LiveUpstreamSocket | null = null;
  let sessionTimer: ReturnType<typeof setTimeout> | null = null;
  let authTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSlotHeld = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (authTimer) clearTimeout(authTimer);
    if (sessionTimer) clearTimeout(sessionTimer);
    if (activeSlotHeld) {
      activeSlotHeld = false;
      manager.markActive(-1);
    }
    try {
      upstream?.close();
    } catch {
      /* ignore */
    }
    upstream = null;
  };

  authTimer = setTimeout(() => {
    if (!authenticated) {
      client.close(4001, 'auth_timeout');
      cleanup();
    }
  }, manager.authTimeoutMs);

  client.on('close', cleanup);
  client.on('error', cleanup);

  client.on('message', (raw, isBinary) => {
    if (closed || isBinary) return;
    const msg = parseJsonObject(raw);
    if (!msg) return;

    if (!authenticated) {
      if (msg.type !== 'auth' || typeof msg.ticket !== 'string') {
        client.close(4001, 'unauthorized');
        cleanup();
        return;
      }
      const pending = manager.consumeTicket(msg.ticket);
      if (!pending) {
        client.close(4001, 'invalid_ticket');
        cleanup();
        return;
      }
      if (manager.activeCount() >= manager.maxConcurrent) {
        client.close(4008, 'busy');
        cleanup();
        return;
      }
      const apiKey = manager.resolveApiKey();
      if (!apiKey) {
        client.close(4003, 'live_unavailable');
        cleanup();
        return;
      }
      authenticated = true;
      if (authTimer) clearTimeout(authTimer);
      activeSlotHeld = true;
      manager.markActive(1);

      const instruction = buildLiveHearingSystemInstruction(pending.view);
      const liveClient = new GeminiMultimodalLiveClient({
        apiKey,
        systemInstruction: instruction,
        modalities: ['AUDIO'],
        onAudioChunk: (pcmBytes) => {
          sendJson(client, {
            type: 'audio',
            data: Buffer.from(pcmBytes).toString('base64'),
          });
        },
        onTextDelta: (text) => {
          sendJson(client, {
            type: 'transcript',
            role: 'assistant',
            text,
            final: false,
          });
        },
      });

      sessionTimer = setTimeout(() => {
        sendJson(client, { type: 'error', reason: 'session_limit' });
        client.close(4000, 'session_limit');
        cleanup();
      }, manager.maxSessionMs);

      try {
        upstream = manager.createUpstreamSocket(liveClient.buildWebSocketUrl());
      } catch {
        sendJson(client, { type: 'error', reason: 'upstream_failed' });
        client.close(1011, 'upstream_failed');
        cleanup();
        return;
      }

      upstream.on('open', () => {
        if (closed || !upstream) return;
        upstream.send(JSON.stringify(liveClient.buildSetupMessage()));
        sendJson(client, { type: 'ready' });
      });

      upstream.on('message', (upstreamRaw) => {
        if (closed) return;
        const serverMsg = parseJsonObject(upstreamRaw);
        if (!serverMsg) return;
        liveClient.handleIncomingServerMessage(serverMsg);
        const sc = serverMsg.serverContent as Record<string, unknown> | undefined;
        if (sc) {
          const inputTx = sc.inputTranscription as { text?: unknown } | undefined;
          if (inputTx && typeof inputTx.text === 'string' && inputTx.text) {
            sendJson(client, {
              type: 'transcript',
              role: 'user',
              text: inputTx.text,
              final: true,
            });
          }
          const outputTx = sc.outputTranscription as { text?: unknown } | undefined;
          if (outputTx && typeof outputTx.text === 'string' && outputTx.text) {
            sendJson(client, {
              type: 'transcript',
              role: 'assistant',
              text: outputTx.text,
              final: true,
            });
          }
          if (sc.interrupted === true) {
            sendJson(client, { type: 'interrupted' });
          }
          if (sc.turnComplete === true) {
            sendJson(client, { type: 'turn_complete' });
          }
        }
      });

      upstream.on('close', () => {
        if (!closed) {
          client.close(1000, 'upstream_closed');
          cleanup();
        }
      });

      upstream.on('error', () => {
        if (!closed) {
          sendJson(client, { type: 'error', reason: 'upstream_error' });
          client.close(1011, 'upstream_error');
          cleanup();
        }
      });
      return;
    }

    if (!upstream || upstream.readyState !== WebSocket.OPEN) return;

    if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data.length <= 96_000) {
      const pcmBytes = Buffer.from(msg.data, 'base64');
      if (pcmBytes.length > 0 && pcmBytes.length <= 64_000) {
        upstream.send(
          JSON.stringify({
            realtimeInput: {
              mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: msg.data }],
            },
          })
        );
      }
      return;
    }

    if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
      upstream.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: msg.text.slice(0, 2000) }] }],
            turnComplete: true,
          },
        })
      );
      return;
    }

    if (msg.type === 'end_turn') {
      upstream.send(JSON.stringify({ clientContent: { turnComplete: true } }));
    }
  });
}

/**
 * Attach the same-origin `/api/live` WebSocket upgrade handler to an HTTP server.
 * Any other upgrade path has its socket destroyed cleanly.
 */
export function attachCustomerRoomLiveWs(
  server: HttpServer,
  manager: LiveSessionManager
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: LIVE_MAX_FRAME_BYTES,
  });

  wss.on('connection', (client) => {
    handleLiveConnection(client, manager);
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== LIVE_WS_PATH) {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let sameOrigin = false;
      try {
        const originUrl = new URL(origin);
        sameOrigin = Boolean(req.headers.host) && originUrl.host === req.headers.host;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  return wss;
}
