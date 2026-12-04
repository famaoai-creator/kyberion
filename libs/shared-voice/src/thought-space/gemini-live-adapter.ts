/**
 * Gemini Multimodal Live Adapter for Shared Thought Space.
 *
 * Adapts `GeminiMultimodalLiveClient` + a pluggable WebSocket-like transport seam
 * to the canonical `ThoughtDialoguePort` contract so Thought Space surfaces can
 * switch transparently between Gemini Live and Kyberion Native voice.
 */

import {
  formatThoughtContextInstruction,
  type ThoughtBackgroundNote,
  type ThoughtContextSnapshot,
  type ThoughtDialogueCapabilities,
  type ThoughtDialogueConnectionState,
  type ThoughtDialogueEvent,
  type ThoughtDialoguePort,
} from '@agent/shared-interaction';
import { GeminiMultimodalLiveClient, type GeminiLiveClientOptions } from '../gemini-live-client.js';
import { extractDialogueCuesFromText, formatBackgroundNoteMessage } from './cue-parser.js';

export interface GeminiLiveSocketLike {
  send(payload: string): void;
  close(code?: number, reason?: string): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (raw: string | Buffer) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
  onError(cb: (err: Error) => void): void;
}

export interface GeminiLiveDialogueOptions {
  clientOptions?: GeminiLiveClientOptions;
  createSocket: (wsUrl: string) => GeminiLiveSocketLike;
  baseSystemInstruction?: string;
  outputSampleRateHz?: number;
  now?: () => number;
}

const DEFAULT_OUTPUT_SAMPLE_RATE_HZ = 24000;

function snapshotFingerprint(snapshot: ThoughtContextSnapshot): string {
  return JSON.stringify({
    rev: snapshot.revision,
    hover: snapshot.hover_focus,
    pinned: snapshot.pinned_nodes.map((n) => n.id),
    open: snapshot.open_artifacts.map((a) => a.id),
    mode: snapshot.attention_mode,
  });
}

function parseServerJson(raw: string | Buffer): Record<string, unknown> | null {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * `ThoughtDialoguePort` backed by Gemini Multimodal Live BidiGenerateContent.
 */
export class GeminiLiveThoughtDialogueAdapter implements ThoughtDialoguePort {
  readonly capabilities: ThoughtDialogueCapabilities = {
    transport: 'gemini_live',
    full_duplex_audio: true,
    barge_in: true,
    supports_context_injection: true,
    supports_background_notes: true,
  };

  private readonly now: () => number;
  private readonly outputSampleRateHz: number;
  private readonly listeners = new Set<(event: ThoughtDialogueEvent) => void>();
  private socket: GeminiLiveSocketLike | null = null;
  private liveClient: GeminiMultimodalLiveClient | null = null;
  private connectionState: ThoughtDialogueConnectionState = 'idle';
  private lastSnapshotKey = '';
  private utteranceCounter = 0;

  constructor(private readonly options: GeminiLiveDialogueOptions) {
    this.now = options.now ?? (() => Date.now());
    this.outputSampleRateHz = options.outputSampleRateHz ?? DEFAULT_OUTPUT_SAMPLE_RATE_HZ;
  }

  connect(initialSnapshot: ThoughtContextSnapshot): Promise<void> {
    if (this.socket) {
      this.socket.close(1000, 'reconnect');
      this.socket = null;
    }

    const combinedInstruction = [
      this.options.baseSystemInstruction,
      formatThoughtContextInstruction(initialSnapshot),
    ]
      .filter(Boolean)
      .join('\n\n');

    this.liveClient = new GeminiMultimodalLiveClient({
      ...this.options.clientOptions,
      systemInstruction: combinedInstruction,
    });
    this.lastSnapshotKey = snapshotFingerprint(initialSnapshot);
    this.setConnectionState('connecting');

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = this.options.createSocket(this.liveClient!.buildWebSocketUrl());
      this.socket = socket;

      socket.onOpen(() => {
        if (this.socket !== socket || !this.liveClient) return;
        socket.send(JSON.stringify(this.liveClient.buildSetupMessage()));
        this.setConnectionState('listening');
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      socket.onMessage((raw) => {
        if (this.socket !== socket) return;
        this.handleServerMessage(raw);
      });

      socket.onClose(() => {
        if (this.socket === socket) {
          this.socket = null;
          this.setConnectionState('closed');
        }
      });

      socket.onError((err) => {
        this.emit({
          type: 'error',
          code: 'gemini_live_socket_error',
          message: err.message,
          at_ms: this.now(),
        });
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  async disconnect(): Promise<void> {
    if (this.socket) {
      this.socket.close(1000, 'disconnect');
      this.socket = null;
    }
    this.setConnectionState('closed');
  }

  sendAudioFrame(pcmBase64: string, sampleRateHz: number): void {
    if (!this.socket || !pcmBase64) return;
    this.socket.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: `audio/pcm;rate=${sampleRateHz}`,
              data: pcmBase64,
            },
          ],
        },
      })
    );
  }

  sendTextTurn(text: string): void {
    const trimmed = text.trim();
    if (!this.socket || !trimmed) return;
    this.socket.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text: trimmed }] }],
          turnComplete: true,
        },
      })
    );
  }

  interrupt(): void {
    this.emit({ type: 'interrupted', at_ms: this.now() });
    if (this.connectionState !== 'closed' && this.connectionState !== 'idle') {
      this.setConnectionState('listening');
    }
  }

  updateContextSnapshot(snapshot: ThoughtContextSnapshot): void {
    if (!this.socket) return;
    const key = snapshotFingerprint(snapshot);
    if (key === this.lastSnapshotKey) return;
    this.lastSnapshotKey = key;
    this.socket.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text: formatThoughtContextInstruction(snapshot) }] }],
          turnComplete: false,
        },
      })
    );
  }

  injectBackgroundNote(note: ThoughtBackgroundNote): void {
    if (!this.socket) return;
    this.socket.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text: formatBackgroundNoteMessage(note) }] }],
          turnComplete: false,
        },
      })
    );
  }

  onEvent(listener: (event: ThoughtDialogueEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private handleServerMessage(raw: string | Buffer): void {
    const msg = parseServerJson(raw);
    if (!msg) return;
    const sc = msg.serverContent as Record<string, unknown> | undefined;
    if (!sc) return;

    const inputTx = sc.inputTranscription as { text?: unknown } | undefined;
    if (inputTx && typeof inputTx.text === 'string' && inputTx.text.trim()) {
      this.utteranceCounter += 1;
      this.emit({
        type: 'transcript_final',
        utterance_id: `gl-utt-${this.utteranceCounter}`,
        text: inputTx.text.trim(),
        at_ms: this.now(),
      });
    }

    const modelTurn = sc.modelTurn as { parts?: unknown } | undefined;
    if (Array.isArray(modelTurn?.parts)) {
      this.handleModelParts(modelTurn.parts);
    }

    const outputTx = sc.outputTranscription as { text?: unknown } | undefined;
    if (outputTx && typeof outputTx.text === 'string' && outputTx.text) {
      this.emitParsedAssistantText(outputTx.text);
    }

    if (sc.interrupted === true) {
      this.emit({ type: 'interrupted', at_ms: this.now() });
      this.setConnectionState('listening');
    }

    if (sc.turnComplete === true) {
      this.emit({ type: 'turn_completed', at_ms: this.now() });
      this.setConnectionState('listening');
    }
  }

  private handleModelParts(parts: readonly unknown[]): void {
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      const inlineData = rec.inlineData as { mimeType?: unknown; data?: unknown } | undefined;
      if (
        inlineData &&
        typeof inlineData.mimeType === 'string' &&
        inlineData.mimeType.startsWith('audio/pcm') &&
        typeof inlineData.data === 'string'
      ) {
        if (this.connectionState !== 'speaking') {
          this.setConnectionState('speaking');
        }
        this.emit({
          type: 'audio_output_delta',
          pcm_base64: inlineData.data,
          sample_rate_hz: this.outputSampleRateHz,
          at_ms: this.now(),
        });
      }
      if (typeof rec.text === 'string' && rec.text) {
        this.emitParsedAssistantText(rec.text);
      }
    }
  }

  private emitParsedAssistantText(rawText: string): void {
    const parsed = extractDialogueCuesFromText(rawText);
    const atMs = this.now();
    if (parsed.spokenText) {
      this.emit({ type: 'assistant_text_delta', text: parsed.spokenText, at_ms: atMs });
    }
    if (parsed.highlightIds.length > 0) {
      this.emit({ type: 'highlight_cue', target_ids: parsed.highlightIds, at_ms: atMs });
    }
    for (const shelfId of parsed.openShelfIds) {
      this.emit({ type: 'open_artifact_cue', shelf_id: shelfId, at_ms: atMs });
    }
    for (const artifactId of parsed.openArtifactIds) {
      this.emit({ type: 'open_artifact_cue', artifact_id: artifactId, at_ms: atMs });
    }
  }

  private setConnectionState(next: ThoughtDialogueConnectionState): void {
    if (this.connectionState === next) return;
    this.connectionState = next;
    this.emit({ type: 'state_changed', state: next, at_ms: this.now() });
  }

  private emit(event: ThoughtDialogueEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
