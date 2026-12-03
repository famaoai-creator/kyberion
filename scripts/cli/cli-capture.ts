/**
 * `pnpm kyberion capture [--screen | --window | --camera] [--out <image>] [--json]`
 *
 * The action-side counterpart of `pnpm kyberion see`: still-image capture
 * through the governed system-actuator (`screenshot` / `capture_photo`) — no
 * capture code of its own. Screen-frame redaction stays inside the actuator;
 * this verb only owns arg parsing, repo-boundary checks, and the summary output.
 *
 * Invocation follows the pipeline-steps form
 * (`{action:'pipeline', steps:[{type:'capture', op, params}]}`) — the only
 * form the system-actuator executes. Stdout carries the summary (or --json);
 * the image lands in --out inside the governed store.
 */
import * as path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import { isMacOS, isWindows } from '@agent/core/platform-facts';
import { isRecord } from '@agent/core/foundation/primitives';
import { safeReadFile, safeStat } from '@agent/core/secure-io';
import { ScriptExitError } from '../lib/harness.js';
import {
  isInsideRepository,
  parseCommonOption,
  sniffImageDimensions,
} from '../lib/perception/perception.js';

export const CAPTURE_USAGE = `Usage: pnpm kyberion capture [--screen | --window | --camera] [--out <image>] [--json]

Captures a still image through the governed capture bridges (screen captures are redacted).
  --screen       Capture the current screen (default)
  --window       Capture the focused window (system:screenshot focused_window mode)
  --app <name>   Target a macOS app or Windows process with --window
  --title <name> Match a window's exact title within --app
  --list-windows List titles for --window --app without capturing an image
  --camera       Capture a still photo from the camera (system:capture_photo)
  --out <file>   Where to write (png / jpg / jpeg / webp) inside the governed store
                 (runtime/computer/screenshots/ or /photos/) or active/shared/tmp/
                 Default: runtime/computer/screenshots/capture-<timestamp>.png
                          (photos/ for --camera)
  --json         Print {out, bytes, width, height, mode, warnings} as JSON
  --verbose      Keep runtime logs (off by default)

Read it back with \`pnpm kyberion see <image>\`.`;

export const CAPTURE_OUT_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'] as const;

export interface CaptureArgs {
  json: boolean;
  help: boolean;
  out?: string;
  mode: 'screen' | 'window' | 'camera';
  listWindows?: boolean;
  windowTarget?: { application: string; window_title?: string };
}

export interface CaptureResult {
  out: string;
  bytes: number;
  width?: number;
  height?: number;
  mode: string;
  warnings: string[];
}

/** Everything that touches the OS goes through here so the command stays hermetically testable. */
export interface CaptureDeps {
  capture(input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const WINDOW_CAPTURE_RECOVERY: Record<string, string> = {
  window_target_unavailable:
    'Check the app name and exact title, and make sure the window is on screen.',
  window_target_ambiguous: 'Add --title with the exact title of one on-screen window.',
  screen_recording_unavailable:
    'Run pnpm kyberion permissions to check macOS Screen Recording access.',
  window_image_unavailable:
    'The OS could not render the matched window. Check that it is visible and supports window capture.',
};

export function buildScreenshotPipelineInput(
  target: string,
  captureMode: 'screen' | 'focused_window',
  windowTarget?: CaptureArgs['windowTarget']
): Record<string, unknown> {
  return {
    action: 'pipeline',
    steps: [
      {
        type: 'capture',
        op: 'screenshot',
        params: {
          capture_mode: captureMode,
          path: target,
          export_as: 'screenshot_path',
          ...windowTarget,
        },
      },
    ],
  };
}

export function buildPhotoPipelineInput(target: string): Record<string, unknown> {
  return {
    action: 'pipeline',
    steps: [
      {
        type: 'capture',
        op: 'capture_photo',
        params: { path: target, camera_intent: 'reference', export_as: 'photo_path' },
      },
    ],
  };
}

export const defaultCaptureDeps: CaptureDeps = {
  async capture(input) {
    const { handleAction } = await import('../../libs/actuators/system-actuator/src/index.js');
    return (await handleAction(input as never)) as Record<string, unknown>;
  },
};

function parseCaptureArgs(argv: string[]): CaptureArgs {
  const args: CaptureArgs = { json: false, help: false, mode: 'screen' };
  let application: string | undefined;
  let windowTitle: string | undefined;
  const common: { json: boolean; help: boolean; out?: string } = {
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === undefined) continue;
    const commonRes = parseCommonOption(common, argv, index);
    if (commonRes) {
      index += commonRes.consumed;
      continue;
    }
    if (value === '--app' || value === '--title') {
      const target = argv[index + 1]?.trim();
      if (!target || target.startsWith('--'))
        throw new ScriptExitError(1, `${value} needs a value`);
      if (value === '--app') application = target;
      else windowTitle = target;
      index += 1;
    } else if (value === '--list-windows') args.listWindows = true;
    else if (value === '--screen') args.mode = 'screen';
    else if (value === '--window') args.mode = 'window';
    else if (value === '--camera') args.mode = 'camera';
    else if (value.startsWith('--')) throw new ScriptExitError(1, `Unknown option: ${value}`);
    else throw new ScriptExitError(1, `Unexpected argument: ${value}`);
  }
  args.json = common.json;
  args.help = common.help;
  args.out = common.out;
  if (args.listWindows && (windowTitle || args.out)) {
    throw new ScriptExitError(1, '--list-windows does not take --title or --out');
  }
  if (application || windowTitle || args.listWindows) {
    if (args.mode !== 'window' || !application) {
      throw new ScriptExitError(1, 'A named target requires --window --app <name>');
    }
    if (!isMacOS() && !isWindows()) {
      throw new ScriptExitError(1, 'Named window capture requires macOS or Windows');
    }
    args.windowTarget = { application, ...(windowTitle ? { window_title: windowTitle } : {}) };
  }
  return args;
}

function resolveCaptureOut(out: string | undefined, mode: CaptureArgs['mode']): string {
  const store = mode === 'camera' ? 'photos' : 'screenshots';
  const candidate =
    out ?? path.join('active/shared/runtime/computer', store, `capture-${Date.now()}.png`);
  const target = pathResolver.rootResolve(candidate);
  if (!isInsideRepository(target)) {
    throw new ScriptExitError(1, `[capture] --out ${candidate} must be inside the repository`);
  }
  const ext = path.extname(target).toLowerCase();
  if (!(CAPTURE_OUT_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new ScriptExitError(
      1,
      `[capture] unsupported file type "${ext || '(none)'}". Supported: ${CAPTURE_OUT_EXTENSIONS.join(', ')}.`
    );
  }
  return target;
}

export function renderCaptureResult(result: CaptureResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  const dims = result.width && result.height ? `, ${result.width}x${result.height}` : '';
  const lines = [`[capture] wrote ${result.out} (${result.bytes} bytes${dims}, ${result.mode})`];
  lines.push(...result.warnings.map((w) => `> [capture] ${w}`));
  return lines.join('\n');
}

function escapeWindowControls(text: string, escapeAscii: boolean): string {
  return Array.from(text, (character) => {
    const code = character.codePointAt(0)!;
    const unsafe =
      (escapeAscii && code < 32) ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    return unsafe ? '\\u' + code.toString(16).padStart(4, '0') : character;
  }).join('');
}

async function listCaptureWindows(
  application: string,
  json: boolean,
  print: (text: string) => void,
  deps: CaptureDeps
): Promise<void> {
  const result = await deps.capture({
    action: 'pipeline',
    steps: [{ type: 'capture', op: 'window_list', params: { application } }],
  });
  const windows = isRecord(result.context) ? result.context.window_list : undefined;
  if (
    result.status !== 'succeeded' ||
    !Array.isArray(windows) ||
    !windows.every((title) => typeof title === 'string')
  ) {
    const step = Array.isArray(result.results) ? result.results.find(isRecord) : undefined;
    if (step?.error === 'window_target_ambiguous') {
      throw new ScriptExitError(
        1,
        '[capture] App name is ambiguous. Use its bundle ID with --app.'
      );
    }
    throw new ScriptExitError(
      1,
      '[capture] Cannot list app windows. Check the app name and desktop session access.'
    );
  }
  const titles = windows.filter((title) => title.trim());
  print(
    json
      ? escapeWindowControls(JSON.stringify({ application, windows: titles }, null, 2), false)
      : titles.length
        ? titles.map((title) => escapeWindowControls(title, true)).join('\n')
        : 'No window titles reported for the requested app.'
  );
}

export async function runCaptureCommand(
  argv: string[],
  print: (text: string) => void,
  deps: CaptureDeps = defaultCaptureDeps
): Promise<CaptureResult | undefined> {
  const args = parseCaptureArgs(argv);
  if (args.help) {
    print(CAPTURE_USAGE);
    return undefined;
  }
  if (args.listWindows && args.windowTarget) {
    await listCaptureWindows(args.windowTarget.application, args.json, print, deps);
    return undefined;
  }
  const target = resolveCaptureOut(args.out, args.mode);
  const input =
    args.mode === 'camera'
      ? buildPhotoPipelineInput(target)
      : buildScreenshotPipelineInput(
          target,
          args.mode === 'window' ? 'focused_window' : 'screen',
          args.windowTarget
        );
  const opName = args.mode === 'camera' ? 'capture_photo' : 'screenshot';
  let raw: Record<string, unknown>;
  try {
    raw = await deps.capture(input);
    if (raw.status === 'failed' || raw.status === 'blocked') {
      const step = Array.isArray(raw.results) ? raw.results.find(isRecord) : undefined;
      const code = step?.error;
      if (
        args.windowTarget &&
        typeof code === 'string' &&
        Object.hasOwn(WINDOW_CAPTURE_RECOVERY, code)
      ) {
        throw new Error(`${code}. ${WINDOW_CAPTURE_RECOVERY[code]}`);
      }
      throw new Error(JSON.stringify(raw.results ?? raw.error ?? raw.status));
    }
  } catch (error) {
    throw new ScriptExitError(1, `[capture] system:${opName} failed: ${(error as Error).message}`);
  }
  const context =
    raw.context && typeof raw.context === 'object' ? (raw.context as Record<string, unknown>) : raw;
  const saved =
    typeof context.screenshot_path === 'string'
      ? context.screenshot_path
      : typeof context.photo_path === 'string'
        ? context.photo_path
        : target;
  const relative = path.relative(pathResolver.rootDir(), saved).split(path.sep).join('/');
  let bytes = 0;
  let width: number | undefined;
  let height: number | undefined;
  try {
    const stat = safeStat(saved);
    bytes = stat.size;
    const buffer = safeReadFile(saved, { encoding: null }) as Buffer;
    const dims = sniffImageDimensions(buffer);
    width = dims.width;
    height = dims.height;
  } catch (error) {
    // The actuator reported success; a missing file is still an error surface.
    throw new ScriptExitError(
      1,
      `[capture] system:${opName} reported success but ${relative} is unreadable: ${(error as Error).message}`
    );
  }
  const result: CaptureResult = {
    out: relative,
    bytes,
    width,
    height,
    mode: args.mode,
    warnings: [],
  };
  print(renderCaptureResult(result, args.json));
  return result;
}
