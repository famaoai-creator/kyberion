/**
 * MeetingParticipationCoordinator — the runtime that ties join + audio
 * + STT + LLM + TTS + leave together into a real meeting attendance.
 *
 * The coordinator owns the loop:
 *
 *   1. acquire driver, audio bus, STT, TTS, VAD from constructor
 *   2. driver.join(target, bus) → session
 *   3. start STT over `session.audioInput()`
 *   4. for each FINAL transcript chunk:
 *        a. feed into the agent (text → reply)
 *        b. when the participant has paused (VAD endpoint),
 *           synthesize the reply through TTS and write back to bus
 *   5. on duration / explicit signal / agent says "leave",
 *      session.leave()
 *
 * It is small on purpose. Each piece is replaceable. The coordinator
 * only enforces the *order* and the *budget* (max duration, max
 * silence, etc.); intelligence lives in the agent callback.
 */

import * as path from 'node:path';
import { getRegisteredEnvText } from '../foundation/env.js';
import { readJsonIfPresent } from '../foundation/json.js';
import { isValidTenantSlug } from '../foundation/scope.js';
import { pathResolver } from '../path-resolver.js';
import { nowIso } from '../foundation/time.js';
import { logger } from '../core.js';
import { auditChain } from '../governance/audit-chain.js';
import { TraceContext } from '../analysis/trace.js';
import { teeAudio } from '../voice/audio-tee.js';
import type { AudioBus } from '../voice/audio-bus.js';
import type { MeetingJoinDriver } from './meeting-join-driver.js';
import type { StreamingSpeechToTextBridge } from '../voice/streaming-stt-bridge.js';
import type { StreamingTextToSpeechBridge } from '../voice/streaming-tts-bridge.js';
import type { VoiceActivityDetector } from '../voice/voice-activity-detector.js';
import type {
  AudioChunk,
  AudioFormat,
  MeetingSession,
  MeetingTarget,
  TranscriptChunk,
} from './meeting-session-types.js';
import { abortableAudioChunks } from './meeting-session-types.js';
import {
  MediaEventBuffer,
  transcriptChunkToMediaEvent,
  type MediaEvent,
} from '../media/realtime-media-session.js';
import { BargeInController } from '../voice/barge-in-controller.js';
import {
  evaluateMissionVoiceConsent,
  type MissionVoiceConsentResult,
} from '../voice/voice-consent.js';
import { recordGrantMissionBinding, resolveStandingGrant } from '../governance/grant-resolver.js';
import { missionPathOrNull } from '../mission/mission-lookup.js';
import { resolveIdentityContext } from '../authority.js';
import type { HumanActuationPause } from '../contracts/human-actuation.js';
import {
  MeetingHumanActuationRequired,
  buildMeetingConsentPause,
  isMeetingHumanActuationRequired,
} from './meeting-consent-pause.js';

// One public subpath for consent gating: pause helpers ride with the gate.
export {
  MeetingHumanActuationRequired,
  buildMeetingConsentPause,
  buildMeetingConsentResumeCommand,
  isMeetingHumanActuationRequired,
  type MeetingConsentPurpose,
} from './meeting-consent-pause.js';

export interface ConversationAgent {
  /**
   * Receive an utterance from a meeting participant; return what the
   * AI wants to say (or null when it should remain silent). The agent
   * is responsible for keeping its own conversation state.
   */
  onUtterance(utterance: TranscriptChunk): Promise<{
    speech?: string;
    leave?: boolean;
  }>;
}

export interface MeetingParticipationOptions {
  /** Mission whose evidence directory carries live-meeting consent. */
  mission_id?: string;
  /** Max wall-clock minutes the AI will stay. Hard ceiling. */
  max_minutes: number;
  /** Max consecutive seconds of total silence before the AI leaves. */
  max_idle_silence_sec?: number;
  /** Voice profile id for TTS (see voice-profile-registry). */
  voice_profile_id: string;
  /** Audio format both bus and TTS must agree on. */
  audio_format: AudioFormat;
  /** Tenant slug for audit emission, when set. */
  tenant_slug?: string;
  /** Fail closed before opening the audio bus unless consent exists. Defaults to true when mission_id is set. */
  require_recording_consent?: boolean;
  /** Fail closed before TTS speech unless consent exists. Defaults to true when mission_id is set. */
  require_voice_consent?: boolean;
  /** Suppress the assistant's own BlackHole return audio while speaking. */
  self_audio_suppression_ms?: number;
  /** Additional suppression window after output drains. */
  post_playback_drain_ms?: number;
  /** Optional sustained-speech interruption; disabled for the default half-duplex mode. */
  barge_in_enabled?: boolean;
  barge_in_rms_multiplier?: number;
  barge_in_min_duration_ms?: number;
  /** Baseline input RMS used by the generic barge-in detector. */
  barge_in_base_rms_threshold?: number;
  /**
   * Where transcripts come from. `stt` (default) runs local STT over the
   * audio bus; `driver_captions` consumes the driver's native caption
   * stream (session.transcriptInput) and replies over meeting chat.
   */
  transcript_source?: 'stt' | 'driver_captions';
  /**
   * Called with the live session right after join. Lets the caller
   * (e.g. an interactive CLI loop) drive declared session verbs
   * (`raiseHand`, `admit`, `chat`) while the run proceeds.
   * Throwing here fails the run — keep handlers non-throwing.
   */
  onSession?: (session: MeetingSession) => void;
  /**
   * Optional canonical media-event buffer factory. The factory runs after the
   * driver assigns its session id, so observers can subscribe before the
   * lifecycle and transcript events are published.
   */
  media_event_buffer_factory?: (session_id: string) => MediaEventBuffer;
}

export interface MeetingParticipationReport {
  session_id: string;
  joined_at: string;
  left_at: string;
  utterances_received: number;
  utterances_spoken: number;
  /** Whether `max_minutes` triggered the leave (vs. agent / error). */
  ended_by_timeout: boolean;
  error?: string;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The tenant a mission belongs to, from its own mission-state.json. A mission
 * that cannot be found or read, or that names no valid tenant, yields no
 * tenant — standing grants are tenant-bound, so it cannot use one.
 */
function readMissionTenant(missionId: string): { tenant?: string; reason?: string } {
  let missionDir: string | null;
  try {
    // Refusals (not visible / ambiguous owner) degrade to null: no tenant, no grant.
    missionDir = missionPathOrNull(pathResolver.findMissionPath, missionId);
  } catch (err: unknown) {
    return {
      reason: `mission ${missionId} rejected: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!missionDir) return { reason: `mission ${missionId} not found` };
  let state: Record<string, unknown> | null;
  try {
    state = readJsonIfPresent<Record<string, unknown>>(path.join(missionDir, 'mission-state.json'));
  } catch (err: unknown) {
    return {
      reason: `mission ${missionId} state unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const tenant =
    normalizeOptionalString(state?.tenant_slug) ?? normalizeOptionalString(state?.tenant_id);
  if (!tenant || !isValidTenantSlug(tenant)) {
    return {
      reason: `mission ${missionId} is not bound to a tenant; a standing grant is tenant-bound`,
    };
  }
  return { tenant };
}

export interface MeetingParticipationConsentResult {
  allowed: boolean;
  reason?: string;
  grant_id?: string;
  /** What to run so the check passes (standing-grant request command). */
  remedy?: string;
  /** Why the mission voice consent failed (see evaluateMissionVoiceConsent). */
  code?: MissionVoiceConsentResult['code'];
  /**
   * Set only when the sole gap is a consent record nobody has granted yet:
   * the caller should pause for the operator (awaiting_human_actuation)
   * instead of reporting a policy denial.
   */
  pause?: HumanActuationPause;
}

/**
 * Fail-closed participation consent. `voice` (speaking) needs the mission's
 * voice-consent.json — never a standing grant. `recording` accepts the
 * mission's voice-consent.json and otherwise a `meeting.recording` standing
 * grant of the tenant that covers the meeting (series id or URL, PG-04); a use
 * inside a mission is then recorded in the mission evidence
 * (`evidence/grant-bindings.json`).
 */
export function checkMeetingParticipationConsent(input: {
  mission_id?: string;
  tenant_slug?: string;
  purpose: 'recording' | 'voice';
  /** The meeting being recorded (standing-grant match for `recording`). */
  meeting?: { url?: string; series_id?: string };
  /**
   * Record a standing-grant use in the mission evidence (default true).
   * Readiness checks pass false: they ask, they do not use.
   */
  record_binding?: boolean;
}): MeetingParticipationConsentResult {
  if (getRegisteredEnvText('KYBERION_SUDO') === 'true') return { allowed: true };
  const missionId = normalizeOptionalString(input.mission_id);
  const consent = evaluateMissionVoiceConsent({
    missionId,
    tenantSlug: input.tenant_slug,
    purpose: input.purpose,
  });
  if (consent.allowed) return { allowed: true };
  // Only a consent record that is simply absent is a pause: the operator can
  // grant it. Revoked / expired / malformed / foreign-tenant records, a
  // rejected path, and a missing mission stay true denials. A pause is an
  // attribute of this result, never a replacement for `allowed: false`.
  const withPause = <T extends { allowed: false; reason?: string }>(denial: T): T => {
    if (consent.code !== 'missing' || !missionId) return denial;
    return {
      ...denial,
      pause: buildMeetingConsentPause({
        purpose: input.purpose,
        missionId,
        reason: denial.reason ?? consent.reason ?? `${input.purpose} consent is not granted`,
      }),
    };
  };
  // Speaking never falls back to a standing grant; a rejected mission path
  // never falls back to anything.
  if (input.purpose !== 'recording' || consent.code === 'path_rejected') {
    return withPause({
      allowed: false as const,
      reason: consent.reason,
      ...(consent.code ? { code: consent.code } : {}),
    });
  }
  const callerTenant = normalizeOptionalString(input.tenant_slug);
  const ambientTenant = normalizeOptionalString(resolveIdentityContext().tenantSlug);
  let tenantSlug: string | undefined;
  if (missionId) {
    // Inside a mission the grant must belong to the mission's tenant; a caller
    // or ambient tenant that disagrees never widens it.
    const mission = readMissionTenant(missionId);
    const denyGrant = (why: string) => ({
      allowed: false as const,
      reason: `${consent.reason}; standing grant: ${why}`,
    });
    if (!mission.tenant) {
      // Unbound mission: no standing grant can apply, but the operator can
      // still grant mission-scoped consent, so a missing record is a pause.
      return withPause(denyGrant(mission.reason ?? `mission ${missionId} has no tenant`));
    }
    for (const [label, other] of [
      ['caller', callerTenant],
      ['ambient', ambientTenant],
    ] as const) {
      if (other && other !== mission.tenant) {
        // Cross-tenant: deny-unless-brokered — never a pause.
        return denyGrant(
          `mission ${missionId} belongs to tenant ${mission.tenant}, not the ${label} tenant ${other}`
        );
      }
    }
    tenantSlug = mission.tenant;
  } else {
    tenantSlug = callerTenant ?? ambientTenant;
  }
  const grant = resolveStandingGrant('meeting.recording', {
    ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
    ...(missionId ? { mission_id: missionId } : {}),
    ...(input.meeting ? { meeting: input.meeting } : {}),
  });
  if (!grant.allowed || !grant.grant_id) {
    const remedy = grant.remedy ? ` | or: ${grant.remedy}` : '';
    return withPause({
      allowed: false as const,
      reason: `${consent.reason}; standing grant: ${grant.reason ?? 'not found'}${remedy}`,
      ...(grant.remedy ? { remedy: grant.remedy } : {}),
    });
  }
  if (missionId && input.record_binding !== false) {
    try {
      recordGrantMissionBinding(missionId, {
        capability: 'meeting.recording',
        grant_id: grant.grant_id,
      });
    } catch (err: unknown) {
      return {
        allowed: false,
        reason: `standing grant ${grant.grant_id} matched but the mission binding could not be recorded for ${missionId}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { allowed: true, grant_id: grant.grant_id };
}

export function filterSelfAudioFromMeetingInput(
  source: AsyncIterable<AudioChunk>,
  isSpeaking: () => boolean,
  drainUntilMs: () => number,
  onSuppressed?: (chunk: AudioChunk) => void,
  replaySuppressed?: () => AudioChunk[]
): AsyncIterable<AudioChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const chunk of source) {
        if (isSpeaking() || Date.now() < drainUntilMs()) {
          onSuppressed?.(chunk);
          continue;
        }
        for (const replayChunk of replaySuppressed?.() ?? []) yield replayChunk;
        yield chunk;
      }
    },
  };
}

export class MeetingParticipationCoordinator {
  constructor(
    private readonly deps: {
      driver: MeetingJoinDriver;
      bus: AudioBus;
      stt: StreamingSpeechToTextBridge;
      tts: StreamingTextToSpeechBridge;
      vad: VoiceActivityDetector;
      agent: ConversationAgent;
      trace?: TraceContext;
    }
  ) {}

  async run(
    target: MeetingTarget,
    options: MeetingParticipationOptions
  ): Promise<MeetingParticipationReport> {
    const startedAt = Date.now();
    const deadline = startedAt + options.max_minutes * 60_000;
    let utterancesReceived = 0;
    let utterancesSpoken = 0;
    let endedByTimeout = false;
    let session: MeetingSession | null = null;
    let traceEnded = false;
    const closeTrace = (status: 'ok' | 'error', error?: string): void => {
      if (!this.deps.trace || traceEnded) return;
      this.deps.trace.endSpan(status, error);
      traceEnded = true;
    };

    if (this.deps.trace) {
      this.deps.trace.startSpan('meeting_participation.run', {
        platform: target.platform,
        driver: this.deps.driver.driver_id,
      });
      this.deps.trace.addEvent('meeting_participation.start', {
        platform: target.platform,
        driver: this.deps.driver.driver_id,
      });
    }

    const requireRecordingConsent =
      options.require_recording_consent ?? Boolean(options.mission_id);
    if (requireRecordingConsent) {
      const consent = checkMeetingParticipationConsent({
        mission_id: options.mission_id,
        tenant_slug: options.tenant_slug,
        purpose: 'recording',
        meeting: {
          url: target.url,
          ...(target.series_id ? { series_id: target.series_id } : {}),
        },
      });
      if (!consent.allowed && consent.pause) {
        // Nobody has granted consent yet: pause for the operator, do not deny.
        this.deps.trace?.addEvent('meeting_participation.recording_awaiting_human_actuation', {
          pause_kind: consent.pause.kind,
          ...(consent.pause.resume_command ? { resume_command: consent.pause.resume_command } : {}),
        });
        closeTrace('ok');
        this.recordAudit(
          'meeting_participation.recording_awaiting_human_actuation',
          target,
          'completed',
          consent.reason
        );
        throw new MeetingHumanActuationRequired(
          consent.pause,
          `[meeting-participation] ${consent.reason}`
        );
      }
      if (!consent.allowed) {
        this.deps.trace?.addEvent('meeting_participation.recording_denied', {
          ...(consent.reason ? { reason: consent.reason } : {}),
        });
        closeTrace('error', consent.reason);
        this.recordAudit(
          'meeting_participation.recording_denied',
          target,
          'denied',
          consent.reason
        );
        throw new Error(`[meeting-participation] ${consent.reason}`);
      }
      this.deps.trace?.addEvent('meeting_participation.recording_consent_granted', {
        ...(options.mission_id ? { mission_id: options.mission_id } : {}),
      });
    }

    // 1. Open the bus + join.
    await this.deps.bus.open(options.audio_format);
    this.deps.trace?.addEvent('meeting_participation.bus_open', {
      format: options.audio_format.encoding,
      sample_rate_hz: options.audio_format.sample_rate_hz,
    });
    this.recordAudit('meeting_participation.join', target, 'allowed');
    try {
      this.deps.trace?.addEvent('meeting_participation.join_requested', {
        platform: target.platform,
      });
      session = await this.deps.driver.join(target, this.deps.bus);
      this.deps.trace?.addEvent('meeting_participation.joined', {
        session_id: session.state.session_id,
      });
      try {
        options.onSession?.(session);
      } catch (err: any) {
        logger.warn(
          `[participation-coordinator] onSession handler failed: ${err?.message ?? String(err)}`
        );
      }
    } catch (err: any) {
      this.deps.trace?.addEvent('meeting_participation.join_failed', {
        error: err?.message ?? String(err),
      });
      closeTrace('error', err?.message ?? String(err));
      this.recordAudit('meeting_participation.join_failed', target, 'error', err?.message);
      await this.deps.bus.close();
      throw err;
    }

    const joinedAt = session.state.joined_at ?? nowIso();
    const mediaEventBuffer = options.media_event_buffer_factory?.(session.state.session_id);
    const publishMediaEvent = (event: MediaEvent): void => {
      try {
        mediaEventBuffer?.append(event);
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn(`[participation-coordinator] media event observer failed: ${reason}`);
        this.deps.trace?.addEvent('meeting_participation.media_event_failed', { reason });
      }
    };
    publishMediaEvent({
      event_id: `meeting:${session.state.session_id}:started`,
      session_id: session.state.session_id,
      type: 'session_started',
      at_ms: 0,
      emitted_at: joinedAt,
      source: this.deps.driver.driver_id,
    });

    // 2. Pick the transcript source: local STT over the inbound audio
    //    (default), or the driver's native caption stream (captions_first).
    //    STT mode also drives the VAD so silence/endpoints are tracked.
    const useDriverCaptions = options.transcript_source === 'driver_captions';
    let speaking = false;
    let selfAudioDrainUntilMs = 0;
    let bargeController: BargeInController | null = null;
    let activeSpeechAbortController: AbortController | null = null;
    let pendingBargeReplay: AudioChunk[] = [];
    let bargeTriggeredForSpeech = false;

    // 3. Drain transcripts and run the agent. Speak when agent has
    //    a reply AND VAD reports a recent endpoint.
    try {
      let transcriptIterator: AsyncIterable<TranscriptChunk>;
      if (useDriverCaptions) {
        if (typeof session.transcriptInput !== 'function') {
          throw new Error(
            `[meeting-participation] transcript_source 'driver_captions' requires a driver that exposes transcriptInput(), but '${this.deps.driver.driver_id}' does not`
          );
        }
        this.deps.trace?.addEvent('meeting_participation.transcript_source', {
          source: 'driver_captions',
        });
        transcriptIterator = session.transcriptInput();
      } else {
        const taps = teeInbound(session.audioInput());
        transcriptIterator = this.deps.stt.transcribeStream(
          filterSelfAudioFromMeetingInput(
            taps.toStt,
            () => speaking,
            () => selfAudioDrainUntilMs,
            () => {
              this.deps.trace?.addEvent('meeting_participation.self_audio_suppressed', {});
            },
            () => {
              if (speaking || Date.now() < selfAudioDrainUntilMs) return [];
              const replay = pendingBargeReplay;
              pendingBargeReplay = [];
              return replay;
            }
          )
        );
        const vadIterator = this.driveVad(
          taps.toVad,
          deadline,
          () => speaking,
          (chunk) => {
            if (!bargeController) return;
            const observation = bargeController.observe(chunk);
            if (!observation.triggered) return;
            pendingBargeReplay.push(...observation.buffered_chunks);
            bargeTriggeredForSpeech = true;
            activeSpeechAbortController?.abort();
            this.deps.trace?.addEvent('meeting_participation.barge_in', {
              buffered_chunks: observation.buffered_chunks.length,
            });
          }
        );
        void consumeIterator(vadIterator); // keep VAD active in background
      }
      for await (const utterance of transcriptIterator) {
        if (Date.now() > deadline) {
          endedByTimeout = true;
          this.deps.trace?.addEvent('meeting_participation.timeout', {
            max_minutes: options.max_minutes,
          });
          break;
        }
        if (!utterance.is_final) continue;
        utterancesReceived += 1;
        publishMediaEvent(
          transcriptChunkToMediaEvent({
            session_id: session.state.session_id,
            chunk: utterance,
            event_id: `meeting:${session.state.session_id}:transcript:${utterancesReceived}`,
            source: useDriverCaptions
              ? `${this.deps.driver.driver_id}:captions`
              : this.deps.stt.bridge_id,
          })
        );
        this.deps.trace?.addEvent('meeting_participation.transcript', {
          utterance_index: utterancesReceived,
          chars: utterance.text.length,
          speaker: utterance.speaker_label ?? 'unknown',
        });
        const decision = await this.deps.agent.onUtterance(utterance);
        if (decision.leave) {
          this.deps.trace?.addEvent('meeting_participation.agent_leave', {
            utterance_index: utterancesReceived,
          });
          this.recordAudit('meeting_participation.agent_leave', target, 'allowed');
          break;
        }
        if (decision.speech) {
          publishMediaEvent({
            event_id: `meeting:${session.state.session_id}:assistant:${utterancesReceived}`,
            session_id: session.state.session_id,
            type: 'assistant_text_delta',
            at_ms: Date.now() - startedAt,
            emitted_at: nowIso(),
            source: 'meeting-participation-agent',
            text: decision.speech,
            is_final: true,
          });
          if (useDriverCaptions) {
            // Caption mode has no synthesized-voice path — reply over chat.
            this.deps.trace?.addEvent('meeting_participation.chat_requested', {
              chars: decision.speech.length,
            });
            await session.chat(decision.speech);
            utterancesSpoken += 1;
            this.deps.trace?.addEvent('meeting_participation.chat_sent', {
              utterance_index: utterancesReceived,
              chars: decision.speech.length,
            });
            this.recordAudit('meeting_participation.chat_sent', target, 'allowed', decision.speech);
          } else {
            this.deps.trace?.addEvent('meeting_participation.speak_requested', {
              chars: decision.speech.length,
            });
            const speechAbortController = new AbortController();
            activeSpeechAbortController = speechAbortController;
            bargeTriggeredForSpeech = false;
            bargeController = options.barge_in_enabled
              ? new BargeInController({
                  base_rms_threshold: options.barge_in_base_rms_threshold ?? 800,
                  threshold_multiplier: options.barge_in_rms_multiplier ?? 2,
                  min_speech_ms: options.barge_in_min_duration_ms ?? 250,
                })
              : null;
            speaking = true;
            selfAudioDrainUntilMs = Date.now() + (options.self_audio_suppression_ms ?? 0);
            try {
              await this.speak(
                session,
                decision.speech,
                options.voice_profile_id,
                target,
                options,
                speechAbortController.signal
              );
            } finally {
              speaking = false;
              bargeController = null;
              activeSpeechAbortController = null;
              selfAudioDrainUntilMs = bargeTriggeredForSpeech
                ? 0
                : Date.now() + (options.post_playback_drain_ms ?? 400);
            }
            utterancesSpoken += 1;
            this.deps.trace?.addEvent('meeting_participation.spoke', {
              utterance_index: utterancesReceived,
              chars: decision.speech.length,
            });
            this.recordAudit('meeting_participation.spoke', target, 'allowed', decision.speech);
          }
        }
      }
      this.deps.trace?.addEvent('meeting_participation.loop_finished', {
        utterances_received: utterancesReceived,
        utterances_spoken: utterancesSpoken,
        ended_by_timeout: endedByTimeout,
      });
    } catch (err: any) {
      if (isMeetingHumanActuationRequired(err)) {
        // Voice consent went missing mid-run: the session still leaves cleanly
        // (finally block) and the pause already carries the resume command.
        closeTrace('ok');
        throw err;
      }
      this.deps.trace?.addEvent('meeting_participation.error', {
        error: err?.message ?? String(err),
      });
      closeTrace('error', err?.message ?? String(err));
      this.recordAudit('meeting_participation.error', target, 'error', err?.message);
      throw err;
    } finally {
      await session.leave().catch((err: any) => {
        logger.warn(`[participation-coordinator] leave failed: ${err?.message ?? err}`);
        this.deps.trace?.addEvent('meeting_participation.leave_failed', {
          error: err?.message ?? String(err),
        });
      });
      this.deps.trace?.addEvent('meeting_participation.leave', {
        session_id: session.state.session_id,
      });
      this.recordAudit('meeting_participation.leave', target, 'allowed');
      publishMediaEvent({
        event_id: `meeting:${session.state.session_id}:ended`,
        session_id: session.state.session_id,
        type: 'session_ended',
        at_ms: Date.now() - startedAt,
        emitted_at: session.state.left_at ?? nowIso(),
        source: this.deps.driver.driver_id,
        reason: endedByTimeout ? 'timeout' : 'completed',
      });
      try {
        await this.deps.vad?.dispose?.();
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn(`[participation-coordinator] VAD dispose failed: ${reason}`);
      }
    }

    closeTrace('ok');

    return {
      session_id: session.state.session_id,
      joined_at: joinedAt,
      left_at: session.state.left_at ?? nowIso(),
      utterances_received: utterancesReceived,
      utterances_spoken: utterancesSpoken,
      ended_by_timeout: endedByTimeout,
    };
  }

  /**
   * Synthesize `text` and write into `session.audioOutput`. We send
   * the entire reply as a single segment iterator — the TTS bridge
   * is responsible for chunking the audio inside.
   */
  private async speak(
    session: MeetingSession,
    text: string,
    voiceProfileId: string,
    target: MeetingTarget,
    options: MeetingParticipationOptions,
    signal: AbortSignal
  ): Promise<void> {
    const requireVoiceConsent = options.require_voice_consent ?? Boolean(options.mission_id);
    if (requireVoiceConsent) {
      const consent = checkMeetingParticipationConsent({
        mission_id: options.mission_id,
        tenant_slug: options.tenant_slug,
        purpose: 'voice',
      });
      if (!consent.allowed && consent.pause) {
        this.deps.trace?.addEvent('meeting_participation.speak_awaiting_human_actuation', {
          pause_kind: consent.pause.kind,
          ...(consent.pause.resume_command ? { resume_command: consent.pause.resume_command } : {}),
        });
        this.recordAudit(
          'meeting_participation.speak_awaiting_human_actuation',
          target,
          'completed',
          consent.reason
        );
        throw new MeetingHumanActuationRequired(
          consent.pause,
          `[meeting-participation] ${consent.reason}`
        );
      }
      if (!consent.allowed) {
        this.deps.trace?.addEvent('meeting_participation.speak_denied', {
          ...(consent.reason ? { reason: consent.reason } : {}),
        });
        this.recordAudit('meeting_participation.speak_denied', target, 'denied', consent.reason);
        throw new Error(`[meeting-participation] ${consent.reason}`);
      }
    }
    this.deps.trace?.startSpan('meeting_participation.tts', {
      chars: text.length,
      voice_profile_id: voiceProfileId,
    });
    async function* singleSegment(): AsyncIterable<string> {
      yield text;
    }
    try {
      await session.audioOutput(
        abortableAudioChunks(
          this.deps.tts.synthesizeStream(singleSegment(), voiceProfileId),
          signal
        ),
        signal
      );
      this.deps.trace?.endSpan('ok');
    } catch (err: any) {
      if (signal.aborted) {
        this.deps.trace?.endSpan('ok');
        return;
      }
      this.deps.trace?.endSpan('error', err?.message ?? String(err));
      throw err;
    }
  }

  /**
   * Drive the VAD over the inbound stream as a side-effect. Yields
   * `endpoint` markers for diagnostics; coordinators that want
   * speak-on-endpoint behavior can extend this loop.
   */
  private async *driveVad(
    audio: AsyncIterable<AudioChunk>,
    deadline: number,
    isSpeaking?: () => boolean,
    onSpeakingChunk?: (chunk: AudioChunk) => void
  ): AsyncGenerator<{ endpoint: boolean; silence_ms: number }> {
    for await (const chunk of audio) {
      if (Date.now() > deadline) return;
      if (isSpeaking?.()) onSpeakingChunk?.(chunk);
      const state = this.deps.vad.ingest(chunk);
      yield { endpoint: state.endpoint, silence_ms: state.silence_ms };
    }
  }

  private recordAudit(
    action: string,
    target: MeetingTarget,
    result: 'allowed' | 'error' | 'denied' | 'completed',
    reason?: string
  ): void {
    try {
      auditChain.record({
        agentId: 'meeting-participation-coordinator',
        action,
        operation: target.url ? new URL(target.url).host : target.platform,
        result,
        ...(reason ? { reason } : {}),
        metadata: {
          platform: target.platform,
          driver: this.deps.driver.driver_id,
          bus: this.deps.bus.bus_id,
          stt: this.deps.stt.bridge_id,
          tts: this.deps.tts.bridge_id,
          ...(target.tenant_slug ? { tenant_slug: target.tenant_slug } : {}),
        },
      });
    } catch (err: any) {
      logger.warn(`[participation-coordinator] audit emission failed: ${err?.message ?? err}`);
    }
  }
}

/* ------------------------------------------------------------------ *
 * teeInbound — split a single audio iterator into two independent
 * consumers (STT + VAD) without re-pulling the underlying source.
 * Implementation is small but correct: we buffer chunks per-consumer
 * with backpressure (max 64 chunks queued).
 * ------------------------------------------------------------------ */

function teeInbound(source: AsyncIterable<AudioChunk>): {
  toStt: AsyncIterable<AudioChunk>;
  toVad: AsyncIterable<AudioChunk>;
} {
  const [toStt, toVad] = teeAudio(source, 2, { label: 'participation-coordinator' });
  return { toStt, toVad };
}

async function consumeIterator(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iter) {
    /* drain */
  }
}
