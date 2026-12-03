import { describe, expect, it, vi } from 'vitest';
import { isMacOS, isWindows } from '@agent/core/platform-facts';
import * as path from 'node:path';
import { pathResolver, safeWriteFile, safeStat } from '@agent/core';
import {
  CAPTURE_USAGE,
  buildPhotoPipelineInput,
  buildScreenshotPipelineInput,
  renderCaptureResult,
  runCaptureCommand,
} from './cli-capture.js';

vi.mock('@agent/core/platform-facts', async (original) => ({
  ...(await original<typeof import('@agent/core/platform-facts')>()),
  isMacOS: vi.fn(() => true),
  isWindows: vi.fn(() => false),
}));

function pngHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(33);
  buffer.writeUInt32BE(0x89504e47, 0);
  buffer.writeUInt32BE(0x0d0a1a0a, 4);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

describe('pnpm kyberion capture', () => {
  it('builds pipeline-steps inputs (the only form the system-actuator executes)', () => {
    expect(buildScreenshotPipelineInput('/tmp/a.png', 'screen')).toEqual({
      action: 'pipeline',
      steps: [
        {
          type: 'capture',
          op: 'screenshot',
          params: { capture_mode: 'screen', path: '/tmp/a.png', export_as: 'screenshot_path' },
        },
      ],
    });
    expect(buildPhotoPipelineInput('/tmp/b.jpg')).toMatchObject({
      action: 'pipeline',
      steps: [{ type: 'capture', op: 'capture_photo' }],
    });
  });

  it('captures the screen through the injected runner and prints a repo-relative summary', async () => {
    const out = 'active/shared/tmp/capture-screen-test.png';
    const absolute = pathResolver.rootResolve(out);
    const output: string[] = [];
    const seen: Record<string, unknown>[] = [];
    const result = await runCaptureCommand(['--screen', '--out', out], (t) => output.push(t), {
      async capture(input) {
        seen.push(input);
        const step = (input.steps as Array<Record<string, unknown>>)[0]!;
        const params = step.params as Record<string, unknown>;
        safeWriteFile(String(params.path), pngHeader(320, 200));
        return { status: 'succeeded', context: { screenshot_path: String(params.path) } };
      },
    });
    expect(seen[0]).toMatchObject({
      action: 'pipeline',
      steps: [{ type: 'capture', op: 'screenshot' }],
    });
    expect(result).toMatchObject({ out, mode: 'screen', width: 320, height: 200 });
    expect(safeStat(absolute).size).toBe(33);
    expect(output.join('\n')).toContain(`[capture] wrote ${out}`);
  });

  it('maps --window to focused_window mode and --camera to capture_photo', async () => {
    const seen: Record<string, unknown>[] = [];
    const photoOut = 'active/shared/tmp/capture-camera-test.jpg';
    await runCaptureCommand(
      ['--window', '--out', 'active/shared/tmp/capture-window-test.png'],
      () => {},
      {
        async capture(input) {
          seen.push(input);
          const step = (input.steps as Array<Record<string, unknown>>)[0]!;
          const params = step.params as Record<string, unknown>;
          safeWriteFile(String(params.path), pngHeader(100, 50));
          return { status: 'succeeded', context: { screenshot_path: String(params.path) } };
        },
      }
    );
    const windowStep = (seen[0]!.steps as Array<Record<string, unknown>>)[0]!;
    expect(windowStep.op).toBe('screenshot');
    expect((windowStep.params as Record<string, unknown>).capture_mode).toBe('focused_window');

    const output: string[] = [];
    const result = await runCaptureCommand(['--camera', '--out', photoOut], (t) => output.push(t), {
      async capture(input) {
        seen.push(input);
        const step = (input.steps as Array<Record<string, unknown>>)[0]!;
        const params = step.params as Record<string, unknown>;
        safeWriteFile(String(params.path), pngHeader(640, 480));
        return { status: 'succeeded', context: { photo_path: String(params.path) } };
      },
    });
    const photoStep = (seen[1]!.steps as Array<Record<string, unknown>>)[0]!;
    expect(photoStep.op).toBe('capture_photo');
    expect(result).toMatchObject({ out: photoOut, mode: 'camera' });
    expect(output.join('\n')).toContain(`[capture] wrote ${photoOut}`);
  });

  it('rejects bad outs, unknown options, and prints usage', async () => {
    await expect(
      runCaptureCommand(['--screen', '--out', 'active/shared/tmp/x.txt'], () => {}, {
        async capture() {
          return {};
        },
      })
    ).rejects.toThrow(/unsupported file type/);
    await expect(
      runCaptureCommand(['--screen', '--out', '/tmp/evil.png'], () => {}, {
        async capture() {
          return {};
        },
      })
    ).rejects.toThrow(/inside the repository/);
    await expect(runCaptureCommand(['--bogus'], () => {})).rejects.toThrow(/Unknown option/);
    const output: string[] = [];
    await runCaptureCommand(['--help'], (t) => output.push(t));
    expect(output[0]).toBe(CAPTURE_USAGE);
  });

  it('passes a named window as an exact app and title selector', async () => {
    const out = 'active/shared/tmp/capture-named-window-test.png';
    const capture = vi.fn(async () => {
      const target = pathResolver.rootResolve(out);
      safeWriteFile(target, pngHeader(640, 480));
      return { status: 'succeeded', context: { screenshot_path: target } };
    });
    await runCaptureCommand(
      ['--window', '--app', 'com.apple.finder', '--title', 'Project Files', '--out', out],
      () => {},
      { capture }
    );
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      action: 'pipeline',
      steps: [
        {
          type: 'capture',
          op: 'screenshot',
          params: {
            capture_mode: 'focused_window',
            application: 'com.apple.finder',
            window_title: 'Project Files',
            path: pathResolver.rootResolve(out),
            export_as: 'screenshot_path',
          },
        },
      ],
    });
  });

  it('refuses incomplete targets or an unsupported platform before capture', async () => {
    const capture = vi.fn();
    for (const args of [
      ['--app', 'Finder'],
      ['--window', '--title', 'Project Files'],
      ['--window', '--app', ' '],
    ]) {
      await expect(runCaptureCommand(args, () => {}, { capture })).rejects.toThrow();
    }
    vi.mocked(isMacOS).mockReturnValueOnce(false);
    await expect(
      runCaptureCommand(['--window', '--app', 'Finder'], () => {}, { capture })
    ).rejects.toThrow('requires macOS');
    expect(capture).not.toHaveBeenCalled();
  });

  it('explains how to refine a window selection when the app is ambiguous', async () => {
    await expect(
      runCaptureCommand(['--window', '--app', 'Finder'], () => {}, {
        async capture() {
          return { status: 'failed', results: [{ error: 'window_target_ambiguous' }] };
        },
      })
    ).rejects.toThrow(/window_target_ambiguous.*--title/);
  });

  it('routes Windows named captures through the same actuator', async () => {
    vi.mocked(isMacOS).mockReturnValueOnce(false);
    vi.mocked(isWindows).mockReturnValueOnce(true);
    const capture = vi.fn(async () => ({
      status: 'failed',
      results: [{ error: 'window_target_unavailable' }],
    }));
    await expect(
      runCaptureCommand(['--window', '--app', 'notepad', '--title', 'Notes'], () => {}, { capture })
    ).rejects.toThrow('window_target_unavailable');
    expect(capture).toHaveBeenCalledOnce();
  });

  it('lists the requested app titles without taking a screenshot', async () => {
    const output: string[] = [];
    const capture = vi.fn(async () => ({
      status: 'succeeded',
      context: { window_list: ['Reports', ''] },
    }));
    await runCaptureCommand(
      ['--window', '--app', 'com.apple.finder', '--list-windows', '--json'],
      (line) => output.push(line),
      { capture }
    );
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      action: 'pipeline',
      steps: [{ type: 'capture', op: 'window_list', params: { application: 'com.apple.finder' } }],
    });
    expect(JSON.parse(output.join('\n'))).toEqual({
      application: 'com.apple.finder',
      windows: ['Reports'],
    });
  });

  it('rejects an output path when only listing windows', async () => {
    const capture = vi.fn();
    await expect(
      runCaptureCommand(
        ['--window', '--app', 'Finder', '--list-windows', '--out', 'out.png'],
        () => {},
        { capture }
      )
    ).rejects.toThrow('does not take --title or --out');
    expect(capture).not.toHaveBeenCalled();
  });

  it('escapes terminal controls in window titles and preserves exact JSON values', async () => {
    const title = 'Reports\n\u001b[2J\u009b';
    const args = ['--window', '--app', 'Finder', '--list-windows'];
    const deps = {
      async capture() {
        return { status: 'succeeded', context: { window_list: [title] } };
      },
    };
    const output: string[] = [];
    await runCaptureCommand(args, (line) => output.push(line), deps);
    await runCaptureCommand([...args, '--json'], (line) => output.push(line), deps);
    expect(output[0]).toBe('Reports\\u000a\\u001b[2J\\u009b');
    expect(output[1]).not.toContain('\u009b');
    expect(JSON.parse(output[1]).windows).toEqual([title]);
  });

  it('surfaces actuator failures and unreadable outputs as governed errors', async () => {
    await expect(
      runCaptureCommand(['--screen', '--out', 'active/shared/tmp/cap-fail.png'], () => {}, {
        async capture() {
          throw new Error('no display');
        },
      })
    ).rejects.toThrow(/system:screenshot failed: no display/);
    await expect(
      runCaptureCommand(['--camera', '--out', 'active/shared/tmp/cap-cam-fail.jpg'], () => {}, {
        async capture() {
          throw new Error('no camera');
        },
      })
    ).rejects.toThrow(/system:capture_photo failed: no camera/);
    await expect(
      runCaptureCommand(['--screen', '--out', 'active/shared/tmp/cap-missing.png'], () => {}, {
        async capture() {
          return { status: 'succeeded', context: {} };
        },
      })
    ).rejects.toThrow(/reported success but .* unreadable/);
  });

  it('renders JSON and dims explicitly', () => {
    expect(
      renderCaptureResult({ out: 'a.png', bytes: 10, mode: 'screen', warnings: ['w'] }, true)
    ).toContain('"out": "a.png"');
    expect(
      renderCaptureResult(
        { out: 'a.png', bytes: 10, width: 8, height: 6, mode: 'window', warnings: [] },
        false
      )
    ).toContain('8x6');
  });
});
