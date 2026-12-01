import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __test__ } from '../platform.js';
import { safeExecResult } from '../secure-io.js';
import { resolveMacOSCaptureWindowId } from '../virtual/macos-native-automation.js';

vi.mock('../secure-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../secure-io.js')>()),
  safeExecResult: vi.fn(),
}));
vi.mock('../virtual/macos-native-automation.js', () => ({
  resolveMacOSCaptureWindowId: vi.fn(),
}));

describe('macOS platform named capture', () => {
  const driver = new __test__.MacOSDriver();
  const target = { application: 'Finder', title: 'Reports', matchPolicy: 'strict' } as const;

  beforeEach(() => vi.resetAllMocks());

  it('passes exactly the resolved window ID to the OS capture tool', async () => {
    vi.mocked(resolveMacOSCaptureWindowId).mockReturnValueOnce(73);
    vi.mocked(safeExecResult).mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
    await driver.captureNamedWindow('capture.png', target);
    expect(safeExecResult).toHaveBeenCalledExactlyOnceWith('screencapture', [
      '-l',
      '73',
      '-x',
      '-t',
      'png',
      'capture.png',
    ]);
  });

  it('returns an explicit error when the OS rejects an identified window', async () => {
    vi.mocked(resolveMacOSCaptureWindowId).mockReturnValueOnce(73);
    vi.mocked(safeExecResult).mockReturnValueOnce({ status: 1, stdout: '', stderr: 'private' });
    await expect(driver.captureNamedWindow('capture.png', target)).rejects.toThrow(
      /^window_image_unavailable$/
    );
    expect(safeExecResult).toHaveBeenCalledTimes(1);
  });
});
