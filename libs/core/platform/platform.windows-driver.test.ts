import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  safeExecResultAsync: vi.fn(),
  safeWriteFile: vi.fn(),
}));

vi.mock('../secure-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../secure-io.js')>()),
  ...mocks,
}));

import { __test__ } from '../platform.js';
import { powerShellStdinArgs } from '../virtual/windows-powershell.js';

const driver = new __test__.WindowsDriver();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.safeExecResultAsync.mockResolvedValue({ status: 0, stdout: '' });
});

describe('Windows native desktop operations', () => {
  it('captures the focused region and writes PNG bytes through the file boundary', async () => {
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    mocks.safeExecResultAsync.mockResolvedValue({ status: 0, stdout: bytes.toString('base64') });
    await driver.captureFocusedWindow('focused.png');
    expect(mocks.safeExecResultAsync).toHaveBeenCalledWith(
      'powershell.exe',
      powerShellStdinArgs(),
      expect.objectContaining({
        env: expect.objectContaining({
          WINDOWS_DESKTOP_CAPTURE_MODE: 'focused_window',
          WINDOWS_DESKTOP_CAPTURE_FORMAT: 'png',
        }),
      })
    );
    expect(mocks.safeWriteFile).toHaveBeenCalledWith('focused.png', bytes);
  });

  it('leaves the destination untouched on corrupt output or native failure', async () => {
    mocks.safeExecResultAsync.mockResolvedValueOnce({ status: 0, stdout: 'bad' });
    await expect(driver.captureScreen('desktop.jpg')).rejects.toThrow('invalid image data');
    mocks.safeExecResultAsync.mockResolvedValueOnce({ status: 1, stdout: '' });
    await expect(driver.captureFocusedWindow('focused.png')).rejects.toThrow('exit 1');
    mocks.safeExecResultAsync.mockResolvedValueOnce({ status: 0, stdout: 'no_foreground_window' });
    await expect(driver.captureFocusedWindow('focused.png')).rejects.toThrow(
      'No foreground window'
    );
    expect(mocks.safeExecResultAsync).toHaveBeenCalledTimes(3);
    expect(mocks.safeWriteFile).not.toHaveBeenCalled();
  });

  it('passes the named selector as data and never retries with a desktop capture', async () => {
    const title = "レポート '2026'";
    mocks.safeExecResultAsync.mockResolvedValue({ status: 0, stdout: 'window_target_ambiguous' });
    await expect(
      driver.captureNamedWindow('named.png', {
        application: 'Microsoft Edge',
        title,
        matchPolicy: 'strict',
      })
    ).rejects.toThrow(/^window_target_ambiguous$/);
    expect(mocks.safeExecResultAsync).toHaveBeenCalledOnce();
    const call = mocks.safeExecResultAsync.mock.calls[0][2];
    expect(call.env.WINDOWS_DESKTOP_CAPTURE_MODE).toBe('named_window');
    expect(JSON.parse(call.env.WINDOWS_DESKTOP_CAPTURE_TARGET)).toEqual({
      application: 'msedge',
      title,
      matchPolicy: 'strict',
    });
    expect(call.input).not.toContain(title);
    expect(mocks.safeWriteFile).not.toHaveBeenCalled();
  });

  it('preserves Unicode application names and lists them in one native invocation', async () => {
    mocks.safeExecResultAsync.mockResolvedValue({ status: 0, stdout: 'notepad\r\n日本語\r\n' });
    await expect(driver.listRunningApps()).resolves.toEqual(['notepad', '日本語']);
    expect(mocks.safeExecResultAsync).toHaveBeenCalledTimes(1);
  });

  it('passes speech and paths as data to fixed scripts', async () => {
    const message = "日本語 ' test";
    const filePath = "C:\\音声\\it's.wav";
    await driver.speak(message);
    await driver.playSound(filePath);
    const speech = mocks.safeExecResultAsync.mock.calls[0][2];
    const audio = mocks.safeExecResultAsync.mock.calls[1][2];
    expect(JSON.parse(speech.env.WINDOWS_DESKTOP_SPEAK_REQUEST)).toEqual({ text: message });
    expect(audio.env.WINDOWS_DESKTOP_WAV_PATH).toBe(filePath);
    expect(speech.input).not.toContain(message);
    expect(audio.input).not.toContain(filePath);
  });
});
