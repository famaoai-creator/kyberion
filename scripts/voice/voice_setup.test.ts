import { describe, expect, it, vi } from 'vitest';
import {
  formatVoiceSetupReport,
  runVoiceSetupScript,
  summarizeVoiceSetupStatus,
  voiceSetupReadiness,
  voiceSetupRowSeverity,
  type VoiceSetupRow,
} from './voice_setup.js';

describe('voice setup report', () => {
  it('reports unsupported when none of the selected runtimes can be used', () => {
    expect(summarizeVoiceSetupStatus([{ status: 'unsupported' }])).toBe('unsupported');
    expect(summarizeVoiceSetupStatus([{ status: 'unsupported' }, { status: 'ready' }])).toBe(
      'ready'
    );
  });
  it('maps setup statuses onto the shared readiness scale (VOICE-03)', () => {
    expect(voiceSetupRowSeverity('ready')).toBe('ok');
    expect(voiceSetupRowSeverity('needs_install')).toBe('warn');
    expect(voiceSetupRowSeverity('unsupported')).toBe('ok');

    expect(voiceSetupReadiness([{ toolId: 'mlx_audio', status: 'ready' }]).status).toBe('ok');
    expect(
      voiceSetupReadiness([
        { toolId: 'mlx_audio', status: 'ready' },
        { toolId: 'faster_whisper', status: 'needs_install' },
      ])
    ).toEqual({
      status: 'warn',
      rows: [
        { toolId: 'mlx_audio', severity: 'ok' },
        { toolId: 'faster_whisper', severity: 'warn' },
      ],
    });
    // Nothing usable on this host is a failure of the surface.
    expect(
      voiceSetupReadiness([{ toolId: 'faster_whisper', status: 'needs_install' }]).status
    ).toBe('fail');
    expect(voiceSetupReadiness([{ toolId: 'ten_vad', status: 'unsupported' }]).status).toBe('fail');
  });

  it('formats recovery guidance without direct process output', () => {
    const row: VoiceSetupRow = {
      toolId: 'mlx_audio',
      managedEnvPath: '/tmp/voice',
      installed: false,
      installAction: 'pending',
      pythonBin: null,
      status: 'needs_install',
      detail: 'runtime unavailable',
    };

    expect(formatVoiceSetupReport([row], false)).toContain(
      'Next step: `pnpm kyberion voice setup --apply --tool mlx_audio`'
    );
    expect(formatVoiceSetupReport([row], false)).toContain(
      'Verify: `pnpm pipeline voice-health-check`'
    );
  });

  it('emits valid JSON through the canonical voice setup entrypoint', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runVoiceSetupScript(['--json', '--tool', 'mlx_audio']);

    const output = logSpy.mock.calls.flat().join('');
    const parsed = JSON.parse(output) as { status: string; rows: unknown[] };
    expect(['ready', 'needs_install', 'unsupported']).toContain(parsed.status);
    expect(parsed.rows).toHaveLength(1);
  });
});
