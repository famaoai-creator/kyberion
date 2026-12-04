import { describe, expect, it, vi } from 'vitest';
import {
  buildThoughtContextSnapshot,
  createThoughtSpaceState,
  ThoughtSpaceSessionCoordinator,
  type ThoughtDialogueEvent,
} from '@agent/shared-interaction';
import {
  createThoughtDialoguePort,
  extractDialogueCuesFromText,
  formatBackgroundNoteMessage,
  GeminiLiveThoughtDialogueAdapter,
  KyberionNativeThoughtDialogueAdapter,
  selectThoughtDialogueTransport,
  type GeminiLiveSocketLike,
} from './index.js';

function makePcm16Base64(amplitude: number, durationMs: number, sampleRateHz = 16000): string {
  const sampleCount = Math.floor((sampleRateHz * durationMs) / 1000);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  }
  return buf.toString('base64');
}

function createFakeGeminiSocket() {
  const sent: Array<Record<string, unknown>> = [];
  let openCb: (() => void) | null = null;
  let messageCb: ((raw: string | Buffer) => void) | null = null;
  let closeCb: ((code: number, reason: string) => void) | null = null;
  let errorCb: ((err: Error) => void) | null = null;

  const socket: GeminiLiveSocketLike = {
    send(payload: string) {
      sent.push(JSON.parse(payload) as Record<string, unknown>);
    },
    close(code = 1000, reason = '') {
      closeCb?.(code, reason);
    },
    onOpen(cb) {
      openCb = cb;
    },
    onMessage(cb) {
      messageCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    onError(cb) {
      errorCb = cb;
    },
  };

  return {
    socket,
    sent,
    triggerOpen() {
      openCb?.();
    },
    emitServerMessage(msg: Record<string, unknown>) {
      messageCb?.(JSON.stringify(msg));
    },
    triggerError(err: Error) {
      errorCb?.(err);
    },
  };
}

describe('Shared Thought Space voice adapters (Phase C-2)', () => {
  it('extracts inline highlight/open cues while leaving clean spoken text', () => {
    const parsed = extractDialogueCuesFromText(
      'Let us look at this branch [[highlight:n1,n2]] and inspect [[open_shelf:s1]] plus [[open_artifact:art-1]].'
    );
    expect(parsed.spokenText).toBe('Let us look at this branch and inspect plus .');
    expect(parsed.highlightIds).toEqual(['n1', 'n2']);
    expect(parsed.openShelfIds).toEqual(['s1']);
    expect(parsed.openArtifactIds).toEqual(['art-1']);

    const noteText = formatBackgroundNoteMessage({
      note_id: 'note-42',
      source: 'knowledge_retrieve',
      text: 'Found matching architecture note.',
      related_node_ids: ['n1'],
      urgency: 'relevant',
    });
    expect(noteText).toContain(
      '[BACKGROUND_NOTE id=note-42 source=knowledge_retrieve related=n1 urgency=relevant]'
    );
    expect(noteText).toContain('Found matching architecture note.');
  });

  it('selects transport according to localOnly and availability', () => {
    expect(
      selectThoughtDialogueTransport({
        preferred: 'gemini_live',
        geminiLiveAvailable: true,
        localOnly: true,
      })
    ).toBe('kyberion_native');
    expect(
      selectThoughtDialogueTransport({
        preferred: 'gemini_live',
        geminiLiveAvailable: false,
      })
    ).toBe('kyberion_native');
    expect(
      selectThoughtDialogueTransport({
        preferred: 'gemini_live',
        geminiLiveAvailable: true,
      })
    ).toBe('gemini_live');
    expect(
      selectThoughtDialogueTransport({
        preferred: 'kyberion_native',
        geminiLiveAvailable: true,
      })
    ).toBe('kyberion_native');
  });

  it('drives KyberionNativeThoughtDialogueAdapter end-to-end across VAD audio, cues, notes, and barge-in', async () => {
    let clockMs = 1000;
    const transcribe = vi.fn(async () => 'Can we focus on this requirement?');
    const generateReply = vi.fn(async () => ({
      text: 'Focusing on that item [[highlight:n1]] and opening the spec [[open_shelf:s1]].',
    }));
    const synthesizeSpeech = vi.fn(async () => [
      { pcmBase64: makePcm16Base64(200, 40, 24000), sampleRateHz: 24000 },
    ]);

    const port = createThoughtDialoguePort({
      kind: 'kyberion_native',
      options: {
        baseSystemInstruction: 'Be concise.',
        vad: {
          rmsThreshold: 500,
          endpointMs: 200,
          prerollMs: 100,
        },
        bargeInRmsThreshold: 1200,
        transcribe,
        generateReply,
        synthesizeSpeech,
        now: () => clockMs,
      },
    }) as KyberionNativeThoughtDialogueAdapter;

    const events: ThoughtDialogueEvent[] = [];
    port.onEvent((event) => events.push(event));

    const state = createThoughtSpaceState({
      session_id: 'ts-native-1',
      scope: { surface: 'presence-studio', project_id: 'PRJ-1' },
      now_ms: clockMs,
    });
    const coordinator = new ThoughtSpaceSessionCoordinator({
      initialState: state,
      port,
      hoverDwellMs: 400,
    });
    coordinator.applyPatches(
      [
        {
          type: 'upsert_node',
          node: { id: 'n1', label: 'Offline audio mode', kind: 'requirement' },
        },
        {
          type: 'upsert_shelf_item',
          item: {
            id: 's1',
            title: 'Voice Privacy Spec',
            snippet: 'Keep audio on loopback',
            kind: 'knowledge',
            source_ref: 'knowledge/product/architecture/voice.md',
            provenance_tier: 'public',
          },
        },
      ],
      clockMs
    );

    await port.connect(coordinator.getSnapshot());

    // Hover + queue background note before speech completes.
    clockMs = 1500;
    coordinator.observeHover('node', 'n1', clockMs);
    clockMs = 2000;
    coordinator.observeHover('node', 'n1', clockMs);
    port.injectBackgroundNote({
      note_id: 'bg-1',
      source: 'knowledge_retrieve',
      text: 'Privacy doc ready.',
      related_node_ids: ['n1'],
    });

    // Feed speech then silence to trigger VadTurnSegmenter endpoint.
    port.sendAudioFrame(makePcm16Base64(2000, 150), 16000);
    port.sendAudioFrame(makePcm16Base64(0, 100), 16000);
    port.sendAudioFrame(makePcm16Base64(0, 150), 16000);
    await port.waitForIdle();

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(generateReply).toHaveBeenCalledTimes(1);
    const replyArg = generateReply.mock.calls[0]?.[0];
    expect(replyArg?.systemContext).toContain('Be concise.');
    expect(replyArg?.systemContext).toContain('Pointing at (node n1): Offline audio mode');
    expect(replyArg?.systemContext).toContain('[BACKGROUND_NOTE id=bg-1 source=knowledge_retrieve');
    expect(replyArg?.backgroundNotes).toHaveLength(1);

    // Synchronized cues reached ThoughtSpaceSessionCoordinator.
    expect(coordinator.getState().nodes[0]?.highlight_until_ms).toBeGreaterThan(clockMs);
    expect(coordinator.getState().shelf[0]?.opened).toBe(true);
    expect(coordinator.getState().opened_artifacts[0]?.shelf_id).toBe('s1');
    expect(events.some((e) => e.type === 'audio_output_delta')).toBe(true);
    expect(events.some((e) => e.type === 'turn_completed')).toBe(true);

    // Barge-in / interrupt cancels an active turn cleanly without emitting stale output.
    let resolveSlowReply!: (value: { text: string }) => void;
    const slowPort = new KyberionNativeThoughtDialogueAdapter({
      transcribe,
      generateReply: () =>
        new Promise<{ text: string }>((resolve) => {
          resolveSlowReply = resolve;
        }),
      synthesizeSpeech,
      now: () => clockMs,
    });
    const slowEvents: ThoughtDialogueEvent[] = [];
    slowPort.onEvent((event) => slowEvents.push(event));
    await slowPort.connect(buildThoughtContextSnapshot(coordinator.getState()));

    const slowTurn = slowPort.sendTextTurn('Tell me everything about that');
    slowPort.interrupt();
    resolveSlowReply({ text: 'Stale reply that must be dropped' });
    await slowTurn;

    expect(slowEvents.some((e) => e.type === 'interrupted')).toBe(true);
    expect(slowEvents.some((e) => e.type === 'assistant_text_delta')).toBe(false);
    expect(slowEvents.some((e) => e.type === 'turn_completed')).toBe(false);

    coordinator.dispose();
    await port.disconnect();
    await slowPort.disconnect();
  });

  it('drives GeminiLiveThoughtDialogueAdapter across setup, Deixis dedupe, notes, and server cues', async () => {
    let clockMs = 5000;
    const fake = createFakeGeminiSocket();
    const port = createThoughtDialoguePort({
      kind: 'gemini_live',
      options: {
        clientOptions: { apiKey: 'test-key' },
        createSocket: () => fake.socket,
        baseSystemInstruction: 'Follow agenda scope.',
        now: () => clockMs,
      },
    }) as GeminiLiveThoughtDialogueAdapter;

    const initialState = createThoughtSpaceState({
      session_id: 'ts-gemini-1',
      scope: { surface: 'customer-room', tenant_slug: 'default', agenda_id: 'agd-1' },
      now_ms: clockMs,
    });
    const coordinator = new ThoughtSpaceSessionCoordinator({
      initialState,
      port,
      hoverDwellMs: 400,
    });
    coordinator.applyPatches(
      [
        { type: 'upsert_node', node: { id: 'n1', label: 'Delivery target', kind: 'agenda_item' } },
        {
          type: 'upsert_shelf_item',
          item: {
            id: 's1',
            title: 'Schedule options',
            snippet: 'Phase 1 vs Phase 2 milestone breakdown',
            kind: 'agenda_attachment',
            source_ref: 'attachments/schedule.png',
            provenance_tier: 'confidential',
          },
        },
      ],
      clockMs
    );

    const connectPromise = port.connect(coordinator.getSnapshot());
    fake.triggerOpen();
    await connectPromise;

    // Setup frame carries base instruction + Thought Space snapshot.
    const setupText = JSON.stringify(fake.sent[0]);
    expect(setupText).toContain('Follow agenda scope.');
    expect(setupText).toContain('[SHARED_THOUGHT_SPACE');

    // Identical snapshot is deduplicated; hover change injects `turnComplete: false`.
    port.updateContextSnapshot(coordinator.getSnapshot());
    expect(fake.sent).toHaveLength(1);

    clockMs = 6000;
    coordinator.observeHover('node', 'n1', clockMs);
    clockMs = 6450;
    coordinator.observeHover('node', 'n1', clockMs);
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]).toMatchObject({
      clientContent: {
        turnComplete: false,
      },
    });
    expect(JSON.stringify(fake.sent[1])).toContain('Pointing at (node n1): Delivery target');

    // Background note injects cleanly without completing the user turn.
    port.injectBackgroundNote({
      note_id: 'note-gl-1',
      source: 'visual_synthesize',
      text: 'Timeline comparison table generated.',
    });
    expect(fake.sent).toHaveLength(3);
    expect(JSON.stringify(fake.sent[2])).toContain('[BACKGROUND_NOTE id=note-gl-1');

    // Audio & text forwarding work symmetrically with Kyberion Native.
    const pcmChunk = makePcm16Base64(500, 40, 16000);
    port.sendAudioFrame(pcmChunk, 16000);
    expect(fake.sent[3]).toMatchObject({
      realtimeInput: {
        mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: pcmChunk }],
      },
    });

    const events: ThoughtDialogueEvent[] = [];
    port.onEvent((event) => events.push(event));

    // Server messages drive transcript_final, audio_output_delta, highlight/open cues, and barge-in.
    fake.emitServerMessage({
      serverContent: {
        inputTranscription: { text: 'Can we open the schedule options?' },
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: makePcm16Base64(300, 20, 24000),
              },
            },
            {
              text: 'Sure, here is the comparison [[highlight:n1]] [[open_shelf:s1]].',
            },
          ],
        },
        turnComplete: true,
      },
    });

    expect(events.some((e) => e.type === 'transcript_final')).toBe(true);
    expect(events.some((e) => e.type === 'audio_output_delta')).toBe(true);
    expect(events.find((e) => e.type === 'assistant_text_delta')).toMatchObject({
      text: 'Sure, here is the comparison .',
    });
    expect(coordinator.getState().nodes[0]?.highlight_until_ms).toBeGreaterThan(clockMs);
    expect(coordinator.getState().shelf[0]?.opened).toBe(true);
    expect(coordinator.getState().opened_artifacts[0]?.shelf_id).toBe('s1');

    fake.emitServerMessage({ serverContent: { interrupted: true } });
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);

    coordinator.dispose();
    await port.disconnect();
  });
});
