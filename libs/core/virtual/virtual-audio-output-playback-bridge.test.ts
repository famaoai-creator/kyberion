import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
// Device leases are covered by audio-device-lease / resource-lease tests; a
// real lease here would write fenced records into live runtime state.
vi.mock('../voice/audio-device-lease.js', () => ({
  AudioDeviceLeaseManager: class {
    acquire() {
      return { record: {}, heartbeat: () => undefined, release: () => undefined };
    }
  },
}));
vi.mock('../governance/external-operation.js', () => ({
  runExternalOperation: vi.fn(async (_input, execute) => execute()),
  assertExternalOperationBatchResumable: vi.fn(),
}));
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';

const mocks = vi.hoisted(() => {
  const createVirtualDeviceInventoryBridge = vi.fn();
  const safeExec = vi.fn();
  const safeExecResultAsync = vi.fn();
  const safeWriteFile = vi.fn();
  return { createVirtualDeviceInventoryBridge, safeExec, safeExecResultAsync, safeWriteFile };
});

vi.mock('./virtual-device-inventory-bridge.js', () => ({
  createVirtualDeviceInventoryBridge: mocks.createVirtualDeviceInventoryBridge,
}));

vi.mock('../secure-io.js', async () => {
  const actual = await vi.importActual<typeof import('../secure-io.js')>('../secure-io.js');
  return {
    ...actual,
    safeExec: mocks.safeExec,
    safeExecResultAsync: mocks.safeExecResultAsync,
    buildSafeExecEnv: vi.fn(() => ({})),
    safeMkdir: vi.fn(),
    safeWriteFile: vi.fn((filePath: string, data: string | Buffer) => {
      mocks.safeWriteFile(filePath, data);
      actual.safeWriteFile(filePath, data);
    }),
    safeRmSync: vi.fn(),
    safeCreateExclusiveFileSync: vi.fn(),
    safeExistsSync: vi.fn(() => false),
    safeReadFile: vi.fn((filePath: string) => actual.safeReadFile(filePath)),
    safeUnlink: vi.fn(),
  };
});

describe('createVirtualAudioOutputPlaybackBridge', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    // No vi.resetModules(): the module under test and the secure-io / tier-guard /
    // authority stack under it are imported once per file (the first `await
    // import`; later ones hit the module cache). Re-importing that stack per test
    // repeated its module initialisation every test (operations-hygiene-runbook §5).
    // Per-test state is the mocks and process.platform, re-armed below.
    vi.clearAllMocks();
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: 'darwin',
    });
    mocks.createVirtualDeviceInventoryBridge.mockReturnValue({
      bridge_id: 'virtual-device-inventory-bridge',
      probe: vi.fn().mockResolvedValue({
        bridge_id: 'virtual-device-inventory-bridge',
        platform: 'darwin',
        available: true,
        inventory: {
          audio_inputs: [],
          audio_outputs: [
            {
              kind: 'audio-output',
              name: 'Built-in Output',
              platform: 'darwin',
              source: 'system_profiler',
              available: true,
            },
            {
              kind: 'audio-output',
              name: 'HDMI',
              platform: 'darwin',
              source: 'system_profiler',
              available: true,
            },
          ],
          cameras: [],
          virtual_audio_devices: [],
          virtual_cameras: [],
          notes: [],
        },
      }),
    });
    mocks.safeExec.mockReturnValue('{"status":"ok"}');
  });

  afterEach(() => {
    fs.rmSync(pathResolver.sharedTmp('virtual-audio-output-boundary-test'), {
      recursive: true,
      force: true,
    });
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: originalPlatform,
    });
  });

  it('plays a tone through each selected output', async () => {
    const { createVirtualAudioOutputPlaybackBridge } =
      await import('./virtual-audio-output-playback-bridge.js');
    const bridge = createVirtualAudioOutputPlaybackBridge();
    const result = await bridge.playOnOutputs(['Built-in Output', 'HDMI']);

    expect(result.outputs.map((entry) => entry.device_name)).toEqual(['Built-in Output', 'HDMI']);
    expect(result.outputs.every((entry) => entry.status === 'played')).toBe(true);
    expect(mocks.safeExec).toHaveBeenCalledTimes(2);
    expect(mocks.safeExec.mock.calls[0]?.[0]).toBe('swift');
  });

  it('plays an existing source file through each selected output', async () => {
    const { createVirtualAudioOutputPlaybackBridge } =
      await import('./virtual-audio-output-playback-bridge.js');
    const bridge = createVirtualAudioOutputPlaybackBridge();
    const sourcePath = pathResolver.sharedTmp('virtual-audio-output-boundary-test/source.wav');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, Buffer.from('wav-fixture'));
    const result = await bridge.playOnOutputs(['Built-in Output'], {
      source_path: sourcePath,
    });

    expect(result.outputs).toHaveLength(1);
    expect(result.outputs[0]).toEqual(
      expect.objectContaining({
        device_name: 'Built-in Output',
        status: 'played',
        source_path: sourcePath,
        tone_path: sourcePath,
      })
    );
    expect(mocks.safeExec.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['--device', 'Built-in Output', '--tone-path', sourcePath])
    );
  });

  it('passes the Windows WAV source as data to native playback', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    mocks.safeExecResultAsync.mockResolvedValue({ status: 0, stdout: '' });
    const { createVirtualAudioOutputPlaybackBridge } =
      await import('./virtual-audio-output-playback-bridge.js');
    const sourcePath = pathResolver.sharedTmp("virtual-audio-output-boundary-test/音声's.wav");
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, Buffer.from('wav-fixture'));
    const result = await createVirtualAudioOutputPlaybackBridge().playOnOutputs(
      ['Built-in Output'],
      {
        source_path: sourcePath,
      }
    );
    expect(result.outputs[0]?.status).toBe('played');
    expect(mocks.safeExecResultAsync).toHaveBeenCalledWith(
      'powershell.exe',
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({ WINDOWS_DESKTOP_WAV_PATH: sourcePath }),
      })
    );
    expect(mocks.safeExec).not.toHaveBeenCalled();
  });

  it('rejects a source file outside the repository', async () => {
    const { createVirtualAudioOutputPlaybackBridge } =
      await import('./virtual-audio-output-playback-bridge.js');
    const bridge = createVirtualAudioOutputPlaybackBridge();

    await expect(
      bridge.playOnOutputs(['Built-in Output'], { source_path: '/tmp/voice-generation/req-1.wav' })
    ).rejects.toThrow('[RESOURCE_PATH_SCOPE]');
    expect(mocks.safeExec).not.toHaveBeenCalled();
  });

  it('rejects a source file that traverses a symbolic link', async () => {
    const boundaryRoot = pathResolver.sharedTmp('virtual-audio-output-boundary-test');
    const targetDir = path.join(boundaryRoot, 'target');
    const linkedDir = path.join(boundaryRoot, 'linked');
    const linkedPath = path.join(linkedDir, 'source.wav');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'source.wav'), Buffer.from('wav-fixture'));
    fs.symlinkSync(targetDir, linkedDir, originalPlatform === 'win32' ? 'junction' : 'dir');

    const { createVirtualAudioOutputPlaybackBridge } =
      await import('./virtual-audio-output-playback-bridge.js');
    const bridge = createVirtualAudioOutputPlaybackBridge();
    await expect(
      bridge.playOnOutputs(['Built-in Output'], { source_path: linkedPath })
    ).rejects.toThrow('[RESOURCE_PATH_SYMLINK]');
    expect(mocks.safeExec).not.toHaveBeenCalled();
  });

  it('plays a pcm stream by converting it to a wav temp file', async () => {
    const { createVirtualAudioOutputPlaybackBridge } =
      await import('./virtual-audio-output-playback-bridge.js');
    const bridge = createVirtualAudioOutputPlaybackBridge();
    const result = await bridge.playStream(
      (async function* () {
        yield {
          format: {
            encoding: 'pcm_s16le' as const,
            sample_rate_hz: 16000,
            channels: 1,
          },
          payload: new Uint8Array([1, 2, 3, 4]),
          ts_ms: 0,
        };
      })(),
      ['Built-in Output']
    );

    expect(result.outputs).toHaveLength(1);
    expect(result.outputs[0]).toEqual(
      expect.objectContaining({
        device_name: 'Built-in Output',
        status: 'played',
      })
    );
    expect(mocks.safeWriteFile).toHaveBeenCalled();
    expect(mocks.safeExec).toHaveBeenCalledTimes(1);
  });

  it('allows a provider-specific playback backend to be registered', async () => {
    const { createVirtualAudioOutputPlaybackBridge, registerAudioPlaybackBackend } =
      await import('./virtual-audio-output-playback-bridge.js');
    const unregister = registerAudioPlaybackBackend({
      backend: 'test-provider-output',
      platforms: ['darwin'],
      warning: 'provider test backend',
      play: ({ source_path: filePath, device_name: device }) => {
        return mocks.safeExec(
          'provider-player',
          ['--provider-device', device, '--file', filePath],
          {
            env: {},
            timeoutMs: 120000,
          }
        );
      },
    });

    try {
      const sourcePath = pathResolver.sharedTmp('virtual-audio-output-boundary-test/provider.wav');
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(sourcePath, Buffer.from('wav-fixture'));
      const result = await createVirtualAudioOutputPlaybackBridge().playOnOutputs(
        ['Built-in Output'],
        { source_path: sourcePath }
      );
      expect(result.outputs[0]).toEqual(
        expect.objectContaining({ selected_backend: 'test-provider-output', status: 'played' })
      );
      expect(mocks.safeExec.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining(['--provider-device', 'Built-in Output'])
      );
    } finally {
      unregister();
    }
  });
});
