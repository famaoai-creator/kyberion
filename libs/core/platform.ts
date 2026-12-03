import * as os from 'node:os';
import { safeExec, safeExecResult, safeExecShellScript, safeWriteFile } from './secure-io.js';
import {
  runWindowsDesktopScript,
  WINDOWS_CAPTURE_SCRIPT,
  WINDOWS_DESKTOP_CAPABILITIES_SCRIPT,
  WINDOWS_SPEAK_SCRIPT,
  WINDOWS_WAV_PLAYBACK_SCRIPT,
} from './virtual/windows-desktop-media.js';
import { windowsCaptureProcessName } from './virtual/windows-os-automation.js';
import { resolveFfmpegBin, resolveFfprobeBin } from './tool/tool-binary-resolvers.js';
import { createLogger } from './logger.js';

const logger = createLogger('platform');

/**
 * Platform Abstraction Layer
 * [SECURE-IO COMPLIANT VERSION]
 */

export {
  isAppleSilicon,
  isLinux,
  isMacOS,
  isWindows,
  normalizePlatform,
} from './platform-facts.js';
export type { Platform } from './platform-facts.js';
import { isLinux, isMacOS, isWindows, normalizePlatform, type Platform } from './platform-facts.js';
import { locateCommandInvocation } from './platform-facts.js';

export interface PlatformCapabilities {
  hasSpeech: boolean;
  hasScreenCapture: boolean;
  hasAudioPlayback: boolean;
  hasFFmpeg: boolean;
  nativeTerminal: string;
}

/**
 * Checks if a command exists in the system path safely.
 */
async function commandExists(cmd: string): Promise<boolean> {
  try {
    const [locator, ...locatorArgs] = locateCommandInvocation(cmd);
    await safeExec(locator, locatorArgs);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveMediaToolBin(tool: 'ffmpeg' | 'ffprobe'): string {
  return tool === 'ffmpeg' ? resolveFfmpegBin() : resolveFfprobeBin();
}

export interface WindowCaptureTarget {
  application: string;
  title?: string;
  matchPolicy: 'strict' | 'prefix' | 'contains';
}

export interface OSDriver {
  captureScreen(outputPath: string): Promise<void>;
  captureFocusedWindow(outputPath: string): Promise<void>;
  captureNamedWindow?(outputPath: string, target: WindowCaptureTarget): Promise<void>;
  listRunningApps(): Promise<string[]>;
  speak(text: string, options?: { voice?: string; rate?: number }): Promise<void>;
  playSound(path: string): Promise<void>;
  open(target: string): Promise<void>;
  getCapabilities(): Promise<PlatformCapabilities>;
  checkBinary(cmd: string): Promise<boolean>;
  runMediaCommand(tool: 'ffmpeg' | 'ffprobe', args: string[]): Promise<string>;
}

function buildMacSpeakArgs(text: string, options?: { voice?: string; rate?: number }): string[] {
  const args: string[] = [];
  if (options?.voice) {
    args.push('-v', options.voice);
  }
  if (options?.rate) {
    args.push('-r', String(options.rate));
  }
  args.push(text);
  return args;
}

/**
 * macOS Implementation
 */
class MacOSDriver implements OSDriver {
  async checkBinary(cmd: string): Promise<boolean> {
    return await commandExists(cmd);
  }

  async captureScreen(outputPath: string): Promise<void> {
    if (!(await commandExists('screencapture'))) throw new Error('screencapture not found');
    await safeExec('screencapture', ['-x', '-t', 'jpg', outputPath]);
  }

  async captureNamedWindow(outputPath: string, target: WindowCaptureTarget): Promise<void> {
    const { resolveMacOSCaptureWindowId } = await import('./virtual/macos-native-automation.js');
    const windowId = resolveMacOSCaptureWindowId(
      target.application,
      target.title,
      target.matchPolicy
    );
    const capture = safeExecResult('screencapture', [
      '-l',
      String(windowId),
      '-x',
      '-t',
      'png',
      outputPath,
    ]);
    if (capture.error || capture.status !== 0) throw new Error('window_image_unavailable');
  }

  async captureFocusedWindow(outputPath: string): Promise<void> {
    if (!(await commandExists('osascript'))) throw new Error('osascript not found');
    if (!(await commandExists('screencapture'))) throw new Error('screencapture not found');

    const areaScript =
      'tell application "System Events" to tell (first application process whose frontmost is true) to tell window 1 to return (item 1 of (get position) as text) & "," & (item 2 of (get position) as text) & "," & (item 1 of (get size) as text) & "," & (item 2 of (get size) as text)';
    let area = '';
    try {
      area = safeExec('osascript', ['-e', areaScript]).trim();
    } catch (err) {
      logger.warn(`[MacOSDriver] Failed to get focused window area: ${err}`);
    }

    if (!area || area.split(',').length !== 4) {
      logger.info(
        '[MacOSDriver] No focused window area found, falling back to full screen capture.'
      );
      return this.captureScreen(outputPath);
    }

    // Use -R (rect) for precise window capture based on coordinates
    await safeExec('screencapture', [`-R${area}`, '-x', '-t', 'jpg', outputPath]);
  }

  async listRunningApps(): Promise<string[]> {
    if (!(await commandExists('osascript'))) return [];
    const script =
      'tell application "System Events" to get name of every application process whose background only is false';
    try {
      const output = safeExec('osascript', ['-e', script]);
      return output.split(',').map((s) => s.trim());
    } catch (err) {
      logger.warn(`[MacOSDriver] Failed to list running apps: ${err}`);
      return [];
    }
  }

  async speak(text: string, options?: { voice?: string; rate?: number }): Promise<void> {
    if (!(await commandExists('say'))) return;
    await safeExec('say', buildMacSpeakArgs(text, options));
  }

  async playSound(path: string): Promise<void> {
    if (!(await commandExists('afplay'))) return;
    await safeExec('afplay', [path]);
  }

  async open(target: string): Promise<void> {
    await safeExec('open', [target]);
  }

  async getCapabilities(): Promise<PlatformCapabilities> {
    return {
      hasSpeech: await commandExists('say'),
      hasScreenCapture: await commandExists('screencapture'),
      hasAudioPlayback: await commandExists('afplay'),
      hasFFmpeg: await commandExists(resolveFfmpegBin()),
      nativeTerminal: 'Terminal.app',
    };
  }

  async runMediaCommand(tool: 'ffmpeg' | 'ffprobe', args: string[]): Promise<string> {
    const binary = resolveMediaToolBin(tool);
    if (!(await this.checkBinary(binary))) {
      throw new Error(`${tool} not found. Please install via 'brew install ffmpeg'`);
    }
    return safeExec(binary, args);
  }
}

/**
 * Windows Implementation
 */
class WindowsDriver implements OSDriver {
  async checkBinary(cmd: string): Promise<boolean> {
    return await commandExists(cmd);
  }

  async captureScreen(outputPath: string): Promise<void> {
    await this.capture(outputPath, 'desktop');
  }

  async captureFocusedWindow(outputPath: string): Promise<void> {
    await this.capture(outputPath, 'focused_window');
  }

  async captureNamedWindow(outputPath: string, target: WindowCaptureTarget): Promise<void> {
    await this.capture(outputPath, 'named_window', {
      ...target,
      application: windowsCaptureProcessName(target.application),
    });
  }

  private async capture(
    outputPath: string,
    mode: 'desktop' | 'focused_window' | 'named_window',
    target?: WindowCaptureTarget
  ): Promise<void> {
    const format = /\.png$/i.test(outputPath) ? 'png' : 'jpeg';
    const encoded = await runWindowsDesktopScript(
      WINDOWS_CAPTURE_SCRIPT,
      {
        WINDOWS_DESKTOP_CAPTURE_MODE: mode,
        WINDOWS_DESKTOP_CAPTURE_FORMAT: format,
        ...(target ? { WINDOWS_DESKTOP_CAPTURE_TARGET: JSON.stringify(target) } : {}),
      },
      { maxOutputMB: 48 }
    );
    const payload = encoded.trim();
    if (/^window_target_(?:unavailable|ambiguous)$/.test(payload)) throw new Error(payload);
    if (payload === 'no_foreground_window') throw new Error('No foreground window available');
    if (payload === 'window_capture_unavailable') {
      throw new Error(
        target ? 'window_image_unavailable' : 'Windows could not render the foreground window'
      );
    }
    const bytes = Buffer.from(payload, 'base64');
    const signature = format === 'png' ? '89504e470d0a1a0a' : 'ffd8ff';
    if (!bytes.subarray(0, signature.length / 2).equals(Buffer.from(signature, 'hex'))) {
      throw new Error('Windows desktop capture returned invalid image data');
    }
    safeWriteFile(outputPath, bytes);
  }

  async listRunningApps(): Promise<string[]> {
    try {
      const output = await runWindowsDesktopScript(
        'Get-Process | Where-Object {$_.MainWindowHandle -ne 0} | Select-Object -ExpandProperty ProcessName | Sort-Object -Unique'
      );
      return output
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean);
    } catch (error) {
      logger.warn(`[WindowsDriver] Failed to list running apps: ${error}`);
      return [];
    }
  }

  async speak(text: string, options?: { voice?: string; rate?: number }): Promise<void> {
    await runWindowsDesktopScript(
      WINDOWS_SPEAK_SCRIPT,
      {
        WINDOWS_DESKTOP_SPEAK_REQUEST: JSON.stringify({ text, voice: options?.voice }),
      },
      { timeoutMs: 120_000 }
    );
  }

  async playSound(path: string): Promise<void> {
    await runWindowsDesktopScript(
      WINDOWS_WAV_PLAYBACK_SCRIPT,
      { WINDOWS_DESKTOP_WAV_PATH: path },
      {
        timeoutMs: 120_000,
      }
    );
  }

  async open(target: string): Promise<void> {
    // `start` is a cmd.exe builtin and cannot be invoked reliably through
    // execFile-style secure execution. explorer.exe is the native Windows
    // shell launcher and accepts both files and URLs directly.
    await safeExec('explorer.exe', [target]);
  }

  async getCapabilities(): Promise<PlatformCapabilities> {
    const [native, hasFFmpeg] = await Promise.all([
      runWindowsDesktopScript(WINDOWS_DESKTOP_CAPABILITIES_SCRIPT).catch(() => ''),
      commandExists(resolveFfmpegBin()),
    ]);
    const capabilities = native.trim().split(/\r?\n/);
    return {
      hasSpeech: capabilities.includes('speech'),
      hasScreenCapture: capabilities.includes('screen'),
      hasAudioPlayback: capabilities.includes('wav'),
      hasFFmpeg,
      nativeTerminal: 'powershell.exe',
    };
  }

  async runMediaCommand(tool: 'ffmpeg' | 'ffprobe', args: string[]): Promise<string> {
    const binary = resolveMediaToolBin(tool);
    if (!(await this.checkBinary(binary))) {
      throw new Error(`${tool} not found. Please install ffmpeg and add it to your PATH.`);
    }
    return safeExec(binary, args);
  }
}

/**
 * Linux Implementation
 */
class LinuxDriver implements OSDriver {
  async checkBinary(cmd: string): Promise<boolean> {
    return await commandExists(cmd);
  }

  async captureScreen(outputPath: string): Promise<void> {
    await safeExec('import', ['-window', 'root', outputPath]);
  }

  async captureFocusedWindow(outputPath: string): Promise<void> {
    if ((await commandExists('import')) && (await commandExists('xprop'))) {
      try {
        const activeWindowId = safeExecShellScript(
          'sh',
          "xprop -root _NET_ACTIVE_WINDOW | awk '{print $5}'"
        ).trim();
        if (activeWindowId && activeWindowId !== '0x0') {
          await safeExec('import', ['-window', activeWindowId, outputPath]);
          return;
        }
      } catch (err) {
        logger.warn(`[LinuxDriver] Failed to get focused window ID via xprop: ${err}`);
      }
    }
    return this.captureScreen(outputPath);
  }

  async listRunningApps(): Promise<string[]> {
    if (await commandExists('wmctrl')) {
      try {
        const output = safeExec('wmctrl', ['-l']);
        return output
          .split('\n')
          .map((line) => {
            const parts = line.split(/\s+/);
            return parts.slice(3).join(' '); // App title is usually from 4th column onwards
          })
          .filter(Boolean);
      } catch (err) {
        logger.warn(`[LinuxDriver] Failed to list running apps via wmctrl: ${err}`);
      }
    }
    return [];
  }

  async speak(text: string): Promise<void> {
    await safeExec('espeak', [text]);
  }

  async playSound(path: string): Promise<void> {
    await safeExec('aplay', [path]);
  }

  async open(target: string): Promise<void> {
    await safeExec('xdg-open', [target]);
  }

  async getCapabilities(): Promise<PlatformCapabilities> {
    return {
      hasSpeech: await commandExists('espeak'),
      hasScreenCapture: await commandExists('import'),
      hasAudioPlayback: await commandExists('aplay'),
      hasFFmpeg: await commandExists(resolveFfmpegBin()),
      nativeTerminal: 'xterm',
    };
  }

  async runMediaCommand(tool: 'ffmpeg' | 'ffprobe', args: string[]): Promise<string> {
    const binary = resolveMediaToolBin(tool);
    if (!(await this.checkBinary(binary))) {
      throw new Error(`${tool} not found. Please install via 'sudo apt install ffmpeg'`);
    }
    return safeExec(binary, args);
  }
}

class UnknownDriver implements OSDriver {
  async checkBinary(): Promise<boolean> {
    return false;
  }
  async captureScreen() {}
  async captureFocusedWindow() {}
  async listRunningApps(): Promise<string[]> {
    return [];
  }
  async speak() {}
  async playSound() {}
  async open() {}
  async getCapabilities(): Promise<PlatformCapabilities> {
    return {
      hasSpeech: false,
      hasScreenCapture: false,
      hasAudioPlayback: false,
      hasFFmpeg: false,
      nativeTerminal: 'sh',
    };
  }
  async runMediaCommand(): Promise<string> {
    throw new Error('Unsupported platform');
  }
}

/**
 * Factory to get the current platform driver
 */
export function getPlatformDriver(): OSDriver {
  const p = os.platform();
  if (isMacOS(p)) return new MacOSDriver();
  if (isWindows(p)) return new WindowsDriver();
  if (isLinux(p)) return new LinuxDriver();
  return new UnknownDriver();
}

export const platform = getPlatformDriver();
export const currentPlatform: Platform = normalizePlatform(process.platform);
/** Raw Node platform token for consumers whose fields are typed `NodeJS.Platform`. */
export const nodePlatform: NodeJS.Platform = process.platform;
export const __test__ = { buildMacSpeakArgs, LinuxDriver, MacOSDriver, WindowsDriver };
