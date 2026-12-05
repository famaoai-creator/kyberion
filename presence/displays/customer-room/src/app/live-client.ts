/**
 * Customer-room Gemini Multimodal Live client (HR-05, 2b):
 * connects to same-origin `/api/live`, authenticates with a one-time ticket,
 * streams 16kHz PCM16 microphone audio, plays 24kHz PCM16 reply audio via Web
 * Audio (`AudioContext` + `AnalyserNode` driving the avatar's lipsync), and
 * emits transcripts and turn completions so the right-hand hearing sheet stays
 * in sync.
 */
import type { KbAnalyserLike } from '../../../../../libs/shared-ui/vanilla/lipsync.js';

export interface LiveLipsyncTarget {
  attachAnalyser(node: KbAnalyserLike): () => void;
  detachAnalyser(): void;
}

export type LiveClientState = 'idle' | 'connecting' | 'active' | 'error';

export interface LiveVoiceClientOptions {
  wsUrl: string;
  ticket: string;
  lipsync?: LiveLipsyncTarget | null;
  onState?: (state: LiveClientState, reason?: string) => void;
  onTranscript?: (role: 'user' | 'assistant', text: string, final: boolean) => void;
  onTurnComplete?: () => void;
  onError?: (reason: string) => void;
}

export interface LiveVoiceClient {
  start(): Promise<void>;
  sendText(text: string): void;
  stop(): void;
  readonly active: boolean;
}

function downsampleTo16kPcm16(input: Float32Array, inputRate: number): Int16Array {
  if (inputRate <= 16000) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / 16000;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += input[j];
    const avg = end > start ? sum / (end - start) : 0;
    const s = Math.max(-1, Math.min(1, avg));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToPcm24Float32(b64: string): Float32Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const samples = Math.floor(bytes.length / 2);
  const out = new Float32Array(samples);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < samples; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function createLiveVoiceClient(options: LiveVoiceClientOptions): LiveVoiceClient {
  let ws: WebSocket | null = null;
  let audioCtx: AudioContext | null = null;
  let micStream: MediaStream | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let analyser: AnalyserNode | null = null;
  let nextPlayTime = 0;
  const activeSources = new Set<AudioBufferSourceNode>();
  let isActive = false;
  let disposed = false;

  const setState = (state: LiveClientState, reason?: string) => {
    options.onState?.(state, reason);
  };

  const clearPlayback = () => {
    for (const node of activeSources) {
      try {
        node.stop();
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
    activeSources.clear();
    nextPlayTime = 0;
  };

  const cleanup = () => {
    isActive = false;
    clearPlayback();
    try {
      options.lipsync?.detachAnalyser();
    } catch {
      /* ignore */
    }
    try {
      processorNode?.disconnect();
      sourceNode?.disconnect();
      analyser?.disconnect();
    } catch {
      /* ignore */
    }
    processorNode = null;
    sourceNode = null;
    analyser = null;
    if (micStream) {
      for (const track of micStream.getTracks()) track.stop();
      micStream = null;
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        /* ignore */
      }
      ws = null;
    }
  };

  const schedulePcm24 = (b64: string) => {
    if (!audioCtx || !analyser) return;
    const samples = base64ToPcm24Float32(b64);
    if (samples.length === 0) return;
    const buffer = audioCtx.createBuffer(1, samples.length, 24000);
    buffer.copyToChannel(new Float32Array(samples), 0);
    const node = audioCtx.createBufferSource();
    node.buffer = buffer;
    node.connect(analyser);
    activeSources.add(node);
    node.onended = () => {
      activeSources.delete(node);
    };
    const now = audioCtx.currentTime;
    if (nextPlayTime < now) nextPlayTime = now + 0.02;
    node.start(nextPlayTime);
    nextPlayTime += buffer.duration;
  };

  return {
    get active() {
      return isActive;
    },
    sendText(text: string) {
      if (ws && ws.readyState === WebSocket.OPEN && text.trim()) {
        ws.send(JSON.stringify({ type: 'text', text: text.trim() }));
      }
    },
    stop() {
      if (disposed) return;
      disposed = true;
      cleanup();
      setState('idle');
    },
    async start() {
      if (disposed || isActive) return;
      if (typeof WebSocket === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setState('error', 'not_supported');
        options.onError?.('not_supported');
        return;
      }
      setState('connecting');
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) {
        setState('error', 'not_supported');
        options.onError?.('not_supported');
        return;
      }

      try {
        audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.connect(audioCtx.destination);
        options.lipsync?.attachAnalyser(analyser as unknown as KbAnalyserLike);

        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (disposed) {
          cleanup();
          return;
        }
        sourceNode = audioCtx.createMediaStreamSource(micStream);
        // ScriptProcessorNode provides broad browser compatibility without requiring
        // an external AudioWorklet file URL under strict CSP.
        processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        sourceNode.connect(processorNode);
        processorNode.connect(silentGain);
        silentGain.connect(audioCtx.destination);

        ws = new WebSocket(options.wsUrl);
        await new Promise<void>((resolve, reject) => {
          if (!ws) {
            reject(new Error('ws_missing'));
            return;
          }
          ws.addEventListener('open', () => {
            ws?.send(JSON.stringify({ type: 'auth', ticket: options.ticket }));
            resolve();
          });
          ws.addEventListener('error', () => {
            reject(new Error('ws_connect_failed'));
          });
        });

        processorNode.onaudioprocess = (event) => {
          if (!ws || ws.readyState !== WebSocket.OPEN || !isActive || !audioCtx) return;
          const input = event.inputBuffer.getChannelData(0);
          const pcm16 = downsampleTo16kPcm16(input, audioCtx.sampleRate);
          const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
          ws.send(JSON.stringify({ type: 'audio', data: bytesToBase64(bytes) }));
        };

        ws.addEventListener('message', (event) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.type === 'ready') {
            isActive = true;
            setState('active');
          } else if (msg.type === 'audio' && typeof msg.data === 'string') {
            schedulePcm24(msg.data);
          } else if (msg.type === 'transcript' && typeof msg.text === 'string') {
            const role = msg.role === 'user' ? 'user' : 'assistant';
            options.onTranscript?.(role, msg.text, Boolean(msg.final));
          } else if (msg.type === 'interrupted') {
            clearPlayback();
          } else if (msg.type === 'turn_complete') {
            options.onTurnComplete?.();
          } else if (msg.type === 'error') {
            const reason = typeof msg.reason === 'string' ? msg.reason : 'live_error';
            setState('error', reason);
            options.onError?.(reason);
          }
        });

        ws.addEventListener('close', () => {
          if (!disposed) {
            cleanup();
            setState('idle');
          }
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'live_failed';
        cleanup();
        setState('error', reason);
        options.onError?.(reason);
      }
    },
  };
}
