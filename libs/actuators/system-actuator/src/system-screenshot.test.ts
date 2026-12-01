import { describe, expect, it, vi } from 'vitest';
import { safeRmSync } from '@agent/core/secure-io';
import { captureAndRedactSystemScreenshot } from './system-screenshot.js';
import { systemDisplayHelpers } from './system-display-helpers.js';

const capture = vi.hoisted(() => vi.fn());
const redact = vi.hoisted(() => vi.fn());
vi.mock('@agent/core/virtual/screen-capture-bridge', () => ({
  createScreenCaptureBridge: () => ({ captureScreenshot: capture }),
}));
vi.mock('@agent/core/virtual/screen-frame-redaction', () => ({ redactScreenCaptureFile: redact }));
vi.mock('@agent/core/secure-io', async (original) => ({
  ...(await original<typeof import('@agent/core/secure-io')>()),
  safeRmSync: vi.fn(),
}));
vi.mock('@agent/core/platform', async (original) => ({
  ...(await original<typeof import('@agent/core/platform')>()),
  isMacOS: () => true,
}));

describe('targeted screenshot boundaries', () => {
  it.each([
    [' ', undefined],
    ['Finder', ' '],
    [undefined, ''],
  ])('rejects explicit blank selectors before capture', (app, title) => {
    expect(() => systemDisplayHelpers.namedMacOSWindowTarget(app, title, 'strict')).toThrow(
      'window_target_selector_empty'
    );
  });

  it('removes the raw capture even when the capture operation fails', async () => {
    capture.mockRejectedValueOnce(new Error('window_image_unavailable'));
    await expect(captureAndRedactSystemScreenshot('raw.png', 'output.png', {})).rejects.toThrow(
      'window_image_unavailable'
    );
    expect(safeRmSync).toHaveBeenCalledExactlyOnceWith('raw.png', { force: true });
    expect(redact).not.toHaveBeenCalled();
  });
});
