import * as path from 'node:path';
import { createBinaryAvailability } from '#binary-availability';
import { getRegisteredEnvText } from '../foundation/env.js';
import { safeExistsSync } from '../secure-io.js';
import { executableName, hostNodePlatform, isMacOS } from '../platform-facts.js';
import {
  engineRuntimePreferencesReadiness,
  type EngineRuntimePreferences,
} from '../voice/engine-runtime-preferences.js';
import {
  findInstalledManagedBinary,
  getToolRuntimeRecord,
  toolRuntimeDisabledReason,
} from './tool-runtime-registry.js';

/**
 * Governed external-tool binary resolvers (WS1).
 *
 * Override order mirrors the blackhole-audio-bus reference pattern
 * (`opts.ffmpeg_bin ?? 'ffmpeg'`): explicit KYBERION_*_BIN env override
 * first, the operator-owned engine-runtime preferences second, an
 * installed `managed_binary` in the tool's managed env third, governed
 * registry command fourth, hardcoded literal last so every call site
 * stays behavior-preserving when neither is configured.
 */

function firstConfiguredEnv(...names: string[]): string | null {
  for (const name of names) {
    const value = getRegisteredEnvText(name)?.trim();
    if (value) return value;
  }
  return null;
}

function enginePreferenceBin(key: keyof EngineRuntimePreferences): string | null {
  const readiness = engineRuntimePreferencesReadiness();
  const value = readiness.status === 'ready' ? readiness.preferences[key] : undefined;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function disabledToolReason(toolId: string): string | undefined {
  try {
    return toolRuntimeDisabledReason(toolId);
  } catch {
    return undefined;
  }
}

function registryCommand(toolId: string): string | null {
  try {
    const record = getToolRuntimeRecord(toolId);
    if (record.tool_id !== toolId) return null;
    const command = record.trial_backend.command?.trim();
    return command || null;
  } catch {
    return null;
  }
}

function managedBinary(toolId: string): string | null {
  try {
    return findInstalledManagedBinary(toolId);
  } catch {
    return null;
  }
}

export function resolveExternalToolBin(
  toolId: string,
  envNames: string[],
  literalFallback: string,
  preferenceKey?: keyof EngineRuntimePreferences
): string {
  const disabled = disabledToolReason(toolId);
  if (disabled) throw new Error(disabled);
  return (
    firstConfiguredEnv(...envNames) ??
    (preferenceKey ? enginePreferenceBin(preferenceKey) : null) ??
    managedBinary(toolId) ??
    registryCommand(toolId) ??
    literalFallback
  );
}

// `which` costs one spawned process per call; scanning PATH entries with stat
// checks is milliseconds — same pattern as actuator-capability.ts.
const hasPathBinary = createBinaryAvailability({
  platform: hostNodePlatform(),
  pathValue: process.env.PATH,
  pathDelimiter: path.delimiter,
  pathExt: process.env.PATHEXT,
  exists: safeExistsSync,
});

/**
 * Whether `resolveExternalToolBin` would resolve to something that exists —
 * a configured env override, an installed managed binary, a governed registry
 * command, or `literalName` visible on PATH. `runtime_requirements.tool_binary`
 * delegates here; a false result maps to `tool_binary:<toolId>` unmet.
 */
export function isExternalToolBinResolvable(spec: {
  toolId: string;
  envNames: readonly string[];
  binary: string;
}): boolean {
  if (disabledToolReason(spec.toolId)) return false;
  if (firstConfiguredEnv(...spec.envNames)) return true;
  if (managedBinary(spec.toolId) || registryCommand(spec.toolId)) return true;
  return hasPathBinary(spec.binary);
}

export function resolveFfmpegBin(): string {
  return resolveExternalToolBin('ffmpeg', ['KYBERION_FFMPEG_BIN'], 'ffmpeg', 'ffmpeg_bin');
}

export function resolveFfprobeBin(): string {
  return resolveExternalToolBin('ffprobe', ['KYBERION_FFPROBE_BIN'], 'ffprobe', 'ffprobe_bin');
}

export function resolveAdbBin(): string {
  const override = firstConfiguredEnv('KYBERION_ADB_BIN');
  if (override) return override;
  const androidHome = firstConfiguredEnv('ANDROID_HOME');
  const androidSdkRoot = firstConfiguredEnv('ANDROID_SDK_ROOT');
  for (const sdkRoot of [androidHome, androidSdkRoot]) {
    if (!sdkRoot) continue;
    const candidate = path.join(sdkRoot, 'platform-tools', executableName('adb'));
    try {
      if (safeExistsSync(candidate)) return candidate;
    } catch {
      continue;
    }
  }
  return registryCommand('adb') ?? 'adb';
}

export function resolveXcrunBin(): string {
  return resolveExternalToolBin('xcrun', ['KYBERION_XCRUN_BIN'], 'xcrun');
}

/** AXe — SimulatorKit HID input injector for iOS simulators (iOS 26-safe). */
export function resolveAxeBin(): string {
  return resolveExternalToolBin('axe', ['KYBERION_AXE_BIN'], 'axe');
}

export function resolveXcodebuildBin(): string {
  return resolveExternalToolBin('xcodebuild', ['KYBERION_XCODEBUILD_BIN'], 'xcodebuild');
}

export function resolvePython3Bin(): string {
  return (
    firstConfiguredEnv('KYBERION_PYTHON_BIN', 'KYBERION_PYTHON') ??
    enginePreferenceBin('python_bin') ??
    'python3'
  );
}

/** Pane-runtime multiplexer CLI (Herdr). Env override wins over registry. */
export function resolveHerdrBin(): string {
  return resolveExternalToolBin('herdr', ['KYBERION_AGENT_PANE_RUNTIME_BIN'], 'herdr');
}

/** espeak-ng TTS CLI backing the governed espeak_ng voice engine. */
export function resolveEspeakNgBin(): string {
  return resolveExternalToolBin('espeak_ng', ['KYBERION_ESPEAK_NG_BIN'], 'espeak-ng');
}

/** macOS ImageSnap still-capture CLI for virtual-camera-capture. */
export function resolveImagesnapBin(): string {
  return resolveExternalToolBin('imagesnap', ['KYBERION_IMAGESNAP_BIN'], 'imagesnap');
}

/** Lightpanda headless browser (CDP server) for the browser-automation-runtime seam. */
export function resolveLightpandaBin(): string {
  return resolveExternalToolBin('lightpanda', ['KYBERION_LIGHTPANDA_BIN'], 'lightpanda');
}

/**
 * RustXNG local search / grounding engine (AGPL-3.0-or-later).
 * Invoke as an external binary over HTTP — never vendor or link.
 */
export function resolveRustxngBin(): string {
  return resolveExternalToolBin('rustxng', ['KYBERION_RUSTXNG_BIN'], 'rustxng');
}

/** speech.cpp local TTS/ASR runtime (MIT; Metal / Vulkan / CPU). */
export function resolveSpeechCppBin(): string {
  return resolveExternalToolBin('speech_cpp', ['KYBERION_SPEECH_CPP_BIN'], 'speech');
}

/**
 * macOS locations of the Tailscale CLI, most specific first: the symlink the
 * app's "Install CLI" creates, a Homebrew formula, then the binary inside the
 * app bundle (`brew install --cask tailscale-app`), which works as the CLI
 * without the extra install step.
 */
export const TAILSCALE_DARWIN_CANDIDATES = [
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
] as const;

/** Tailscale CLI for the public-ingress provider `tailscale-funnel`. */
export function resolveTailscaleBin(
  deps: { platform?: NodeJS.Platform; exists?: (candidate: string) => boolean } = {}
): string {
  const override = firstConfiguredEnv('KYBERION_TAILSCALE_BIN');
  if (override) return override;
  const managed = managedBinary('tailscale');
  if (managed) return managed;
  if (isMacOS(deps.platform)) {
    const exists =
      deps.exists ??
      ((candidate: string) => {
        try {
          return safeExistsSync(candidate);
        } catch {
          return false;
        }
      });
    const found = TAILSCALE_DARWIN_CANDIDATES.find((candidate) => exists(candidate));
    if (found) return found;
  }
  return registryCommand('tailscale') ?? 'tailscale';
}

/** yt-dlp video fetcher for libs/shared-video/src/ingest (never self-updated). */
export function resolveYtDlpBin(): string {
  return resolveExternalToolBin('yt_dlp', ['KYBERION_YTDLP_BIN'], 'yt-dlp');
}

/**
 * agent-desktop accessibility-tree CLI (optional managed tool runtime).
 * Resolution order: KYBERION_AGENT_DESKTOP_BIN override, installed managed
 * binary, registry command, bare `agent-desktop` on PATH.
 */
export function resolveAgentDesktopBin(): string {
  return resolveExternalToolBin('agent_desktop', ['KYBERION_AGENT_DESKTOP_BIN'], 'agent-desktop');
}
