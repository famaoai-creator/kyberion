/**
 * Customer-room voice synthesis proxy (HR-05, 2a): forwards validated speech
 * requests to local voice-hub on loopback `127.0.0.1` via `node:http` (never
 * raw `fetch` and never an external host). When voice-hub is unavailable or
 * returns non-200, resolves cleanly with `{ ok: false, status: 501 }` so the
 * browser player falls back to `window.speechSynthesis` + synthetic lipsync.
 */
import * as http from 'node:http';
import { getRegisteredEnvText } from '@agent/core/foundation';

export const SPEAK_MAX_TEXT_CHARS = 800;
export const SPEAK_MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const SPEAK_TIMEOUT_MS = 20_000;

export type SpeakProxyResult =
  | { ok: true; audio: Buffer; headers: Record<string, string> }
  | { ok: false; status: number; reason: string };

export interface VoiceHubSpeakOptions {
  port?: number;
  timeoutMs?: number;
  requestImpl?: typeof http.request;
}

const FORWARDED_HEADERS: ReadonlyArray<[string, RegExp]> = [
  ['x-kyberion-speech-engine', /^[A-Za-z0-9_.:-]{1,64}$/],
  ['x-kyberion-speech-duration-ms', /^\d{1,9}$/],
  ['x-kyberion-speech-language', /^(ja|en)$/],
];

export function resolveVoiceHubPort(): number {
  const raw = Number(getRegisteredEnvText('KYBERION_VOICE_HUB_PORT') || 3032);
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : 3032;
}

export async function synthesizeViaVoiceHub(
  text: string,
  language: 'ja' | 'en',
  opts: VoiceHubSpeakOptions = {}
): Promise<SpeakProxyResult> {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > SPEAK_MAX_TEXT_CHARS) {
    return { ok: false, status: 400, reason: 'invalid_request' };
  }
  const port = opts.port ?? resolveVoiceHubPort();
  const timeoutMs = opts.timeoutMs ?? SPEAK_TIMEOUT_MS;
  const requestFn = opts.requestImpl ?? http.request;
  const payload = JSON.stringify({ text: trimmed, language });

  return new Promise<SpeakProxyResult>((resolve) => {
    let settled = false;
    const finish = (result: SpeakProxyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = requestFn(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/speech/synthesize',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        if (status !== 200 || !contentType.startsWith('audio/wav')) {
          res.resume();
          finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
          return;
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (Number.isFinite(declared) && declared > SPEAK_MAX_AUDIO_BYTES) {
          res.resume();
          finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > SPEAK_MAX_AUDIO_BYTES) {
            res.destroy();
            finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const audio = Buffer.concat(chunks);
          if (audio.byteLength < 12 || audio.subarray(0, 4).toString('latin1') !== 'RIFF') {
            finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
            return;
          }
          const headers: Record<string, string> = {};
          for (const [name, pattern] of FORWARDED_HEADERS) {
            const rawHeader = res.headers[name];
            const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
            if (typeof val === 'string' && pattern.test(val)) {
              headers[name] = val;
            }
          }
          finish({ ok: true, audio, headers });
        });
        res.on('error', () => {
          finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
    });
    req.on('error', () => {
      finish({ ok: false, status: 501, reason: 'synthesis_unavailable' });
    });
    req.write(payload);
    req.end();
  });
}
