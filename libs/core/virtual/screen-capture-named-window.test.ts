import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createScreenCaptureBridge } from './screen-capture-bridge.js';
import { pathResolver } from '../path-resolver.js';

const capture = vi.hoisted(() => ({ window: vi.fn(), screen: vi.fn(), focus: vi.fn() }));
vi.mock('../platform.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../platform.js')>()),
  platform: {
    captureNamedWindow: capture.window,
    captureScreen: capture.screen,
    captureFocusedWindow: capture.focus,
  },
}));

describe('named window capture', () => {
  const file = pathResolver.sharedTmp('test-named-window-capture.png');
  const target = { application: 'Finder', title: 'Reports', matchPolicy: 'strict' } as const;

  beforeEach(() => vi.resetAllMocks());

  it('captures only the named window', async () => {
    const result = await createScreenCaptureBridge().captureScreenshot({
      save_path: file,
      window_target: target,
    });
    expect(result).toMatchObject({ backend: 'platform', capture_mode: 'focused_window' });
    expect(capture.window).toHaveBeenCalledExactlyOnceWith(file, target);
    expect(capture.screen).not.toHaveBeenCalled();
    expect(capture.focus).not.toHaveBeenCalled();
  });

  it('propagates target failure without capturing another window or the display', async () => {
    capture.window.mockRejectedValueOnce(new Error('window_target_unavailable'));
    await expect(
      createScreenCaptureBridge().captureScreenshot({ save_path: file, window_target: target })
    ).rejects.toThrow('window_target_unavailable');
    expect(capture.screen).not.toHaveBeenCalled();
    expect(capture.focus).not.toHaveBeenCalled();
  });
});
