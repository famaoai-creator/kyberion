/**
 * MeetingJoinDriver — the layer that knows how to actually walk
 * through a meeting platform's pre-join UI (browser automation /
 * vendor SDK / 3rd-party bot service) and hand back a `MeetingSession`.
 *
 * Why a registry instead of `if (platform === 'meet') ...`: we want
 * to ship the abstractions before any one concrete driver is final.
 * Drivers register themselves at module load (`browser-playwright`,
 * `zoom-sdk`, `recall-ai`, `stub`) and the coordinator picks one by
 * `(platform, driver_id)` pair.
 */

import type {
  MeetingPlatform,
  MeetingSession,
  MeetingSessionState,
  MeetingTarget,
  AudioChunk,
} from './meeting-session-types.js';
import { abortableAudioChunks } from './meeting-session-types.js';
import { nowIso } from '../foundation/time.js';
import {
  createHumanActuationPause,
  type HumanActuationPause,
} from '../contracts/human-actuation.js';
import {
  clearHumanActuationGate,
  recordHumanActuationGate,
} from '../surface/operator-gate-record.js';
import type { AudioBus } from '../voice/audio-bus.js';
import { coreSeamCatalog, createSeam, createSeamLifecycle } from '../seam.js';
import { resolveSeamDefaultProvider } from '../provider/seam-provider-selection.js';
import {
  findMeetingPlatform,
  matchMeetingPlatformHost,
  meetingHostPathAllowed,
  resolveMeetingPlatformByHost,
} from './meeting-platform-registry.js';

/** A registered meeting platform id (see meeting-platforms.json). */
export type MeetingJoinPlatform = Exclude<MeetingPlatform, 'in_room' | 'auto'>;

export interface MeetingParticipationDriverInstallOptions {
  headed?: boolean;
  accountSlug?: string;
  microphoneDevice?: string;
  speakerDevice?: string;
  cameraDevice?: string;
  userDataDir?: string;
  profileDirectory?: string;
  connectOverCdp?: boolean;
  cdpUrl?: string;
  cdpPort?: number;
  browserChannel?: 'chrome' | 'chromium';
  extensionWsPort?: number;
  extensionWsHost?: string;
  extensionJoinTimeoutSec?: number;
}

export interface MeetingJoinDriver {
  readonly driver_id: string;
  /** Platforms this driver can handle (a driver may serve multiple). */
  readonly supported_platforms: readonly MeetingPlatform[];
  /**
   * Capability probe. Returns `available=false` (with a reason) when
   * the host environment can't satisfy this driver — e.g., Playwright
   * not installed. Coordinator falls back to a different driver.
   */
  probe(): Promise<{ available: boolean; reason?: string }>;
  /**
   * Walk the pre-join UI / SDK handshake and return an open session.
   * Errors throw with a structured message; caller is responsible
   * for emitting the audit-chain entry.
   */
  join(target: MeetingTarget, bus: AudioBus): Promise<MeetingSession>;
}

function normalizedMeetingHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return null;
    return parsed.hostname.replace(/\.+$/u, '').toLowerCase();
  } catch {
    return null;
  }
}

export function redactMeetingUrl(url: string | undefined): string {
  if (!url) return 'missing-url';
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

/** Resolve a registered platform id from a meeting URL's host (and entry path). */
export function resolveMeetingPlatformFromUrl(url: string): MeetingJoinPlatform | null {
  try {
    const parsed = new URL(url);
    const host = normalizedMeetingHost(url);
    if (!host) return null;
    return (resolveMeetingPlatformByHost(host, parsed.pathname)?.id as MeetingJoinPlatform) ?? null;
  } catch {
    return null;
  }
}

export function resolveMeetingPlatform(target: MeetingTarget): MeetingJoinPlatform | 'in_room' {
  if (target.platform !== 'auto') return target.platform;
  const inferred = resolveMeetingPlatformFromUrl(target.url);
  if (!inferred) {
    throw new Error(
      `[browser-driver] unsupported meeting URL for auto platform detection: ${redactMeetingUrl(target.url)}; pass --platform explicitly`
    );
  }
  return inferred;
}

export function validateMeetingTarget(
  target: MeetingTarget
): MeetingTarget & { platform: MeetingJoinPlatform | 'in_room' } {
  const platform = resolveMeetingPlatform(target);
  // 同席モード: the meeting happens in the physical room — there is no URL
  // host to allow-list. Accept the sentinel room:// URL as-is.
  if (platform === 'in_room') {
    return { ...target, platform, url: target.url || 'room://local' };
  }
  // Hosts and entry-path restrictions are registry data (meeting-platforms.json).
  const descriptor = findMeetingPlatform(platform);
  if (!descriptor) {
    throw new Error(`[browser-driver] unsupported meeting platform: ${String(platform)}`);
  }
  const host = normalizedMeetingHost(target.url);
  if (!host || host === 'invalid-url' || host === 'missing-url') {
    throw new Error(`[browser-driver] invalid meeting URL host: ${redactMeetingUrl(target.url)}`);
  }
  const entry = matchMeetingPlatformHost(descriptor, host);
  if (!entry) {
    throw new Error(
      `[browser-driver] meeting URL host '${host}' is not allow-listed for platform '${platform}'. Allowed hosts: ${descriptor.hosts.map((item) => item.host).join(', ')}.`
    );
  }
  const pathname = new URL(target.url).pathname.toLowerCase();
  if (!meetingHostPathAllowed(entry, pathname)) {
    throw new Error(
      `[browser-driver] ${descriptor.display_name} on ${entry.host} must use the ${entry.required_path} entry page; got path '${pathname}'.`
    );
  }
  return { ...target, platform };
}

/* ------------------------------------------------------------------ *
 * Lobby / waiting-room admission (MEET-03)
 * ------------------------------------------------------------------ */

/**
 * Deterministic text signals that a join is parked in the waiting room until
 * a host admits the guest. Matched against pre/post-join page text or a join
 * result message; a match never carries the text forward (only the signal id).
 */
const MEETING_LOBBY_SIGNALS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'waiting_for_host', pattern: /waiting\s+for\s+(the\s+)?host/i },
  { id: 'waiting_room', pattern: /waiting\s+room|in\s+the\s+lobby/i },
  {
    id: 'someone_will_let_you_in',
    pattern: /(someone|the\s+host|the\s+meeting\s+host)[^.\n]{0,40}(will|should)\s+let\s+you\s+in/i,
  },
  { id: 'asking_to_join', pattern: /asking\s+to\s+(be\s+let\s+in|join)/i },
  {
    id: 'waiting_for_admission',
    pattern: /waiting\s+(to\s+be\s+admitted|for\s+(someone|the\s+host)\s+to\s+(let|admit))/i,
  },
  { id: 'ja_waiting_room', pattern: /待機室|ホストが[^。\n]{0,12}(許可|承認|入室)/ },
];

export interface MeetingLobbyDetection {
  waiting: boolean;
  /** Id of the first matching signal (never the page text). */
  signal?: string;
}

/** True when `text` (page body / join message) says the guest is waiting for a host. */
export function detectMeetingLobbyWait(text: string | undefined | null): MeetingLobbyDetection {
  const haystack = typeof text === 'string' ? text : '';
  if (!haystack.trim()) return { waiting: false };
  for (const signal of MEETING_LOBBY_SIGNALS) {
    if (signal.pattern.test(haystack)) return { waiting: true, signal: signal.id };
  }
  return { waiting: false };
}

/** Default lifetime of a lobby wait pause before it reads as stale. */
export const MEETING_LOBBY_PAUSE_TTL_MS = 15 * 60_000;

/**
 * Concierge gate id for a lobby_admission pause. Singleton — status/join/listen
 * may carry different platform/display_name params than the original join, so
 * a keyed id would leave the banner after the advertised `meeting:status` CTA.
 */
export function meetingLobbyGateId(
  _input: { platform?: string; displayName?: string } = {}
): string {
  return 'meeting-lobby';
}

/** Clear a previously recorded lobby gate once the guest is admitted / not waiting. */
export function clearMeetingLobbyGate(
  input: { platform?: string; displayName?: string } = {},
  clearedAt: Date = new Date()
): void {
  try {
    clearHumanActuationGate(meetingLobbyGateId(input), clearedAt);
  } catch {
    // Advisory ledger only.
  }
}

/** The `lobby_admission` pause: a host must admit the guest; no Kyberion action can. */
export function buildMeetingLobbyPause(
  input: { platform?: string; displayName?: string; requestedAt?: Date } = {}
): HumanActuationPause {
  const who = input.displayName?.trim() || 'Kyberion';
  const where = input.platform && input.platform !== 'auto' ? ` (${input.platform})` : '';
  const pause = createHumanActuationPause({
    kind: 'lobby_admission',
    reason: `Waiting for the host to admit ${who} to the meeting${where}`,
    resume_check: `${who} is admitted (the waiting-room notice is gone and ${who} is in the participant list)`,
    resume_command: `Ask the host to admit "${who}", then re-run the meeting join (or \`meeting:status\`) to confirm`,
    ttl_ms: MEETING_LOBBY_PAUSE_TTL_MS,
    ...(input.requestedAt ? { requested_at: input.requestedAt } : {}),
  });
  try {
    recordHumanActuationGate({
      id: meetingLobbyGateId(input),
      pause,
      source: 'meeting-lobby',
    });
  } catch {
    // Gate ledger is advisory; never block the pause itself.
  }
  return pause;
}

/* ------------------------------------------------------------------ *
 * Registry
 * ------------------------------------------------------------------ */

export const MEETING_JOIN_DRIVER_SEAM = 'meeting-join-driver';

/** Hermetic fallback when the governed policy cannot be read. */
export const BUILTIN_DEFAULT_MEETING_JOIN_DRIVER = 'chrome-extension';

const meetingJoinDriverSeam = createSeam<MeetingJoinDriver>({
  key: MEETING_JOIN_DRIVER_SEAM,
  multiplicity: 'named',
  catalog: coreSeamCatalog,
  owner: 'libs/core/meeting/meeting-join-driver.ts',
});
const registrations = createSeamLifecycle(meetingJoinDriverSeam);

export function registerMeetingJoinDriver(driver: MeetingJoinDriver): () => void {
  return registrations.register(driver.driver_id, driver, {
    provenance: 'builtin',
    source: 'meeting-join-driver',
  });
}

export function getMeetingJoinDriver(driver_id: string): MeetingJoinDriver | undefined {
  return meetingJoinDriverSeam.getOptional(driver_id);
}

/**
 * The driver id to use when the caller names none: the saved seam default
 * (`seam select default meeting-join-driver=<id>`) → the governed policy
 * default (knowledge/product/governance/seam-provider-selection/meeting-join-driver.json)
 * → `chrome-extension`. Drivers load on demand, so availability is still
 * checked by the caller's probe.
 */
export function resolveDefaultMeetingJoinDriverId(): string {
  return (
    resolveSeamDefaultProvider(MEETING_JOIN_DRIVER_SEAM, {
      builtin: [BUILTIN_DEFAULT_MEETING_JOIN_DRIVER],
    })?.provider ?? BUILTIN_DEFAULT_MEETING_JOIN_DRIVER
  );
}

/**
 * Return all registered drivers that claim `platform`. Useful when
 * the coordinator wants to fall back: try `zoom-sdk` first, fall to
 * `browser-playwright`, fall to `stub`.
 */
export function listMeetingJoinDriversFor(platform: MeetingPlatform): MeetingJoinDriver[] {
  return meetingJoinDriverSeam
    .list()
    .map(({ implementation }) => implementation)
    .filter(
      (d) => d.supported_platforms.includes(platform) || d.supported_platforms.includes('auto')
    );
}

export function resetMeetingJoinDriverRegistry(): void {
  registrations.reset();
}

/* ------------------------------------------------------------------ *
 * StubMeetingJoinDriver — works against a `StubAudioBus`. Used in
 * tests + the autonomous fallback when no other driver is available.
 * The session's audio I/O passes through the bus so the coordinator's
 * agent loop can run end-to-end with no hardware.
 * ------------------------------------------------------------------ */

export class StubMeetingJoinDriver implements MeetingJoinDriver {
  readonly driver_id = 'stub';
  readonly supported_platforms = ['zoom', 'teams', 'meet', 'auto'] as const;

  async probe(): Promise<{ available: boolean }> {
    return { available: true };
  }

  async join(target: MeetingTarget, bus: AudioBus): Promise<MeetingSession> {
    const state: MeetingSessionState = {
      session_id: `stub-${Date.now()}`,
      platform: target.platform === 'auto' ? 'meet' : target.platform,
      status: 'in_meeting',
      joined_at: nowIso(),
    };
    let leftSignaled = false;
    return {
      state,
      async *audioInput(): AsyncIterable<AudioChunk> {
        for await (const chunk of bus.inputStream()) {
          if (leftSignaled) return;
          yield chunk;
        }
      },
      async audioOutput(stream: AsyncIterable<AudioChunk>, signal?: AbortSignal): Promise<void> {
        await bus.writeOutput(abortableAudioChunks(stream, signal));
      },
      async chat(_text: string): Promise<void> {
        /* no-op */
      },
      async leave(): Promise<void> {
        leftSignaled = true;
        state.status = 'ended';
        state.left_at = nowIso();
        await bus.close();
      },
    };
  }
}

// Pre-register the stub so a fresh import always has at least one driver.
registerMeetingJoinDriver(new StubMeetingJoinDriver());
