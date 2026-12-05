/**
 * Kyberion Native Realtime Voice Adapter for Shared Thought Space.
 *
 * Bridges Kyberion's in-process voice primitives (`VadTurnSegmenter` +
 * `VoiceTurnCancellationCoordinator` + `computeChunkRms`) and governed reasoning
 * + TTS callbacks into the canonical `ThoughtDialoguePort` contract.
 */

import { computeChunkRms } from '@agent/core/voice/voice-activity-detector';
import type { AudioChunk, AudioFormat } from '@agent/core/meeting/meeting-session-types';
import {
  formatThoughtContextInstruction,
  type ThoughtBackgroundNote,
  type ThoughtContextSnapshot,
  type ThoughtDialogueCapabilities,
  type ThoughtDialogueConnectionState,
  type ThoughtDialogueEvent,
  type ThoughtDialoguePort,
} from '@agent/shared-interaction';
import { VadTurnSegmenter, type VadTurnSegmenterOptions } from '../vad-turn-recorder.js';
import {
  VoiceTurnCancellationCoordinator,
  type VoiceTurnCancelReason,
} from '../voice-turn-cancellation.js';
import { extractDialogueCuesFromText, formatBackgroundNoteMessage } from './cue-parser.js';

export interface KyberionNativeHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface KyberionNativeReplyInput {
  userText: string;
  systemContext: string;
  snapshot: ThoughtContextSnapshot | null;
  backgroundNotes: readonly ThoughtBackgroundNote[];
  history: readonly KyberionNativeHistoryTurn[];
  signal: AbortSignal;
}

export interface KyberionNativeReplyOutput {
  text: string;
  highlightIds?: string[];
  openShelfIds?: string[];
  openArtifactIds?: string[];
}

export interface KyberionNativeAudioChunk {
  pcmBase64: string;
  sampleRateHz: number;
}

export interface KyberionNativeDialogueOptions {
  baseSystemInstruction?: string;
  vad?: VadTurnSegmenterOptions;
  bargeInRmsThreshold?: number;
  maxQueuedNotes?: number;
  maxHistoryTurns?: number;
  transcribe: (pcm: Buffer, sampleRateHz: number, signal: AbortSignal) => Promise<string>;
  generateReply: (input: KyberionNativeReplyInput) => Promise<KyberionNativeReplyOutput>;
  synthesizeSpeech?: (
    text: string,
    signal: AbortSignal
  ) => AsyncIterable<KyberionNativeAudioChunk> | Promise<readonly KyberionNativeAudioChunk[]>;
  now?: () => number;
}

const DEFAULT_MAX_QUEUED_NOTES = 8;
const DEFAULT_MAX_HISTORY_TURNS = 24;

function normalizeSampleRate(sampleRateHz: number): AudioFormat['sample_rate_hz'] {
  if (sampleRateHz === 24000 || sampleRateHz === 48000) return sampleRateHz;
  return 16000;
}

function mergeCueIds(primary: readonly string[] | undefined, parsed: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...(primary ?? []), ...parsed]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Provider-neutral `ThoughtDialoguePort` backed by Kyberion Native VAD,
 * cancellation coordinator, governed reasoning, and TTS playback.
 */
export class KyberionNativeThoughtDialogueAdapter implements ThoughtDialoguePort {
  readonly capabilities: ThoughtDialogueCapabilities = {
    transport: 'kyberion_native',
    full_duplex_audio: true,
    barge_in: true,
    supports_context_injection: true,
    supports_background_notes: true,
  };

  private readonly now: () => number;
  private readonly maxQueuedNotes: number;
  private readonly maxHistoryTurns: number;
  private readonly cancellation = new VoiceTurnCancellationCoordinator();
  private readonly listeners = new Set<(event: ThoughtDialogueEvent) => void>();
  private readonly queuedNotes: ThoughtBackgroundNote[] = [];
  private readonly history: KyberionNativeHistoryTurn[] = [];
  private segmenter: VadTurnSegmenter | null = null;
  private snapshot: ThoughtContextSnapshot | null = null;
  private connectionState: ThoughtDialogueConnectionState = 'idle';
  private turnCounter = 0;
  private activeTurnToken: ReturnType<VoiceTurnCancellationCoordinator['arm']> | null = null;
  private activeTurnPromise: Promise<void> | null = null;

  constructor(private readonly options: KyberionNativeDialogueOptions) {
    this.now = options.now ?? (() => Date.now());
    this.maxQueuedNotes = options.maxQueuedNotes ?? DEFAULT_MAX_QUEUED_NOTES;
    this.maxHistoryTurns = options.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS;
  }

  async connect(initialSnapshot: ThoughtContextSnapshot): Promise<void> {
    this.snapshot = initialSnapshot;
    this.segmenter = new VadTurnSegmenter(this.options.vad);
    this.setConnectionState('listening');
  }

  async disconnect(): Promise<void> {
    this.cancellation.abortCurrent('user_cancel');
    await this.segmenter?.dispose();
    this.segmenter = null;
    this.setConnectionState('closed');
  }

  sendAudioFrame(pcmBase64: string, sampleRateHz: number): void {
    if (!this.segmenter || this.connectionState === 'closed' || this.connectionState === 'idle') {
      return;
    }
    const payload = Buffer.from(pcmBase64, 'base64');
    if (payload.byteLength === 0) return;

    const chunk: AudioChunk = {
      format: {
        encoding: 'pcm_s16le',
        sample_rate_hz: normalizeSampleRate(sampleRateHz),
        channels: 1,
      },
      payload,
      ts_ms: this.now(),
    };

    if (
      this.connectionState === 'speaking' &&
      this.options.bargeInRmsThreshold !== undefined &&
      computeChunkRms(chunk) >= this.options.bargeInRmsThreshold
    ) {
      this.cancelActiveTurn('barge_in');
    }

    const pushResult = this.segmenter.push(chunk);
    if (!pushResult.endpoint && !pushResult.capped) return;

    const segment = this.segmenter.takeSegment();
    if (segment.pcm.byteLength === 0) return;

    const turnRate = normalizeSampleRate(sampleRateHz);
    this.activeTurnPromise = this.executeAudioTurn(segment.pcm, turnRate);
  }

  async sendTextTurn(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed || this.connectionState === 'closed') return;
    if (this.connectionState === 'thinking' || this.connectionState === 'speaking') {
      this.cancelActiveTurn('barge_in');
    }
    const run = this.executeTextTurn(trimmed);
    this.activeTurnPromise = run;
    await run;
  }

  interrupt(): void {
    this.cancelActiveTurn('user_cancel');
  }

  updateContextSnapshot(snapshot: ThoughtContextSnapshot): void {
    this.snapshot = snapshot;
  }

  injectBackgroundNote(note: ThoughtBackgroundNote): void {
    const existingIdx = this.queuedNotes.findIndex((item) => item.note_id === note.note_id);
    if (existingIdx >= 0) {
      this.queuedNotes.splice(existingIdx, 1, note);
    } else {
      this.queuedNotes.push(note);
    }
    while (this.queuedNotes.length > this.maxQueuedNotes) {
      this.queuedNotes.shift();
    }
  }

  onEvent(listener: (event: ThoughtDialogueEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Wait for any in-flight turn (useful in deterministic tests and shutdown). */
  async waitForIdle(): Promise<void> {
    if (this.activeTurnPromise) {
      await this.activeTurnPromise;
    }
  }

  private cancelActiveTurn(reason: VoiceTurnCancelReason): void {
    const current = this.activeTurnToken;
    if (!current || current.aborted) return;
    current.abort(reason);
    this.emit({ type: 'interrupted', at_ms: this.now() });
    if (this.connectionState !== 'closed') {
      this.setConnectionState('listening');
    }
  }

  private async executeAudioTurn(pcm: Buffer, sampleRateHz: number): Promise<void> {
    await this.runGuardedTurn(async (utteranceId, token) => {
      const userText = (await this.options.transcribe(pcm, sampleRateHz, token.signal)).trim();
      if (token.aborted) return;
      if (!userText) {
        this.setConnectionState('listening');
        return;
      }
      await this.runReplyAndSpeech(utteranceId, userText, token.signal, () => token.aborted);
    });
  }

  private async executeTextTurn(userText: string): Promise<void> {
    await this.runGuardedTurn(async (utteranceId, token) => {
      await this.runReplyAndSpeech(utteranceId, userText, token.signal, () => token.aborted);
    });
  }

  private async runGuardedTurn(
    fn: (
      utteranceId: string,
      token: ReturnType<VoiceTurnCancellationCoordinator['arm']>
    ) => Promise<void>
  ): Promise<void> {
    const utteranceId = this.nextUtteranceId();
    const token = this.cancellation.arm(utteranceId);
    this.activeTurnToken = token;
    this.setConnectionState('thinking');

    try {
      await fn(utteranceId, token);
    } catch (error) {
      this.handleTurnError(error, token.aborted);
    } finally {
      if (this.activeTurnToken === token) {
        this.activeTurnToken = null;
      }
    }
  }

  private async runReplyAndSpeech(
    utteranceId: string,
    userText: string,
    signal: AbortSignal,
    isAborted: () => boolean
  ): Promise<void> {
    this.emit({
      type: 'transcript_final',
      utterance_id: utteranceId,
      text: userText,
      at_ms: this.now(),
    });

    const notes = this.queuedNotes.splice(0, this.queuedNotes.length);
    const systemContext = this.buildSystemContext(notes);
    const reply = await this.options.generateReply({
      userText,
      systemContext,
      snapshot: this.snapshot,
      backgroundNotes: notes,
      history: [...this.history],
      signal,
    });
    if (isAborted()) return;

    const parsed = extractDialogueCuesFromText(reply.text);
    const highlightIds = mergeCueIds(reply.highlightIds, parsed.highlightIds);
    const openShelfIds = mergeCueIds(reply.openShelfIds, parsed.openShelfIds);
    const openArtifactIds = mergeCueIds(reply.openArtifactIds, parsed.openArtifactIds);

    this.pushHistory('user', userText);
    if (parsed.spokenText) {
      this.pushHistory('assistant', parsed.spokenText);
      this.emit({ type: 'assistant_text_delta', text: parsed.spokenText, at_ms: this.now() });
    }
    this.emitVisualCues(highlightIds, openShelfIds, openArtifactIds);

    if (this.options.synthesizeSpeech && parsed.spokenText) {
      this.setConnectionState('speaking');
      const speechStream = await this.options.synthesizeSpeech(parsed.spokenText, signal);
      for await (const chunk of speechStream) {
        if (isAborted()) return;
        this.emit({
          type: 'audio_output_delta',
          pcm_base64: chunk.pcmBase64,
          sample_rate_hz: chunk.sampleRateHz,
          at_ms: this.now(),
        });
      }
    }

    if (isAborted()) return;
    this.emit({ type: 'turn_completed', at_ms: this.now() });
    this.setConnectionState('listening');
  }

  private emitVisualCues(
    highlightIds: readonly string[],
    openShelfIds: readonly string[],
    openArtifactIds: readonly string[]
  ): void {
    const atMs = this.now();
    if (highlightIds.length > 0) {
      this.emit({ type: 'highlight_cue', target_ids: [...highlightIds], at_ms: atMs });
    }
    for (const shelfId of openShelfIds) {
      this.emit({ type: 'open_artifact_cue', shelf_id: shelfId, at_ms: atMs });
    }
    for (const artifactId of openArtifactIds) {
      this.emit({ type: 'open_artifact_cue', artifact_id: artifactId, at_ms: atMs });
    }
  }

  private buildSystemContext(notes: readonly ThoughtBackgroundNote[]): string {
    const sections: string[] = [];
    if (this.options.baseSystemInstruction) {
      sections.push(this.options.baseSystemInstruction);
    }
    if (this.snapshot) {
      sections.push(formatThoughtContextInstruction(this.snapshot));
    }
    for (const note of notes) {
      sections.push(formatBackgroundNoteMessage(note));
    }
    return sections.join('\n\n');
  }

  private pushHistory(role: 'user' | 'assistant', text: string): void {
    this.history.push({ role, text });
    while (this.history.length > this.maxHistoryTurns) {
      this.history.shift();
    }
  }

  private handleTurnError(error: unknown, aborted: boolean): void {
    if (aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    this.emit({
      type: 'error',
      code: 'kyberion_native_turn_failed',
      message,
      at_ms: this.now(),
    });
    if (this.connectionState !== 'closed') {
      this.setConnectionState('listening');
    }
  }

  private nextUtteranceId(): string {
    this.turnCounter += 1;
    return `kn-utt-${this.turnCounter}`;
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
