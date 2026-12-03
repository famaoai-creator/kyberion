import { describe, expect, it, vi } from 'vitest';

const focus = vi.hoisted(() => vi.fn());
vi.mock('../platform-facts.js', async (original) => ({
  ...(await original<typeof import('../platform-facts.js')>()),
  hostNodePlatform: () => 'win32',
}));
vi.mock('./os-automation-bridge.js', () => ({
  osAutomationBridge: { detectFocusedInput: focus, listChromeTabs: () => [] },
}));
vi.mock('./screen-capture-bridge.js', () => ({
  createScreenCaptureBridge: () => ({
    probe: async () => ({ available: true, backend: 'platform' }),
  }),
}));

import { probeDesktopObservationReadiness } from './desktop-observation-readiness.js';

describe('Windows desktop readiness', () => {
  it('keeps screen readiness when there is no observable app or focused control', async () => {
    focus.mockReturnValue({ application: '', windowTitle: '', role: '' });
    await expect(probeDesktopObservationReadiness()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source_id: 'active_window', available: false }),
        expect.objectContaining({ source_id: 'focused_input', available: false }),
        expect.objectContaining({ source_id: 'screen_frame', available: true }),
      ])
    );
  });

  it('does not require an editable control to report the focused source', async () => {
    focus.mockReturnValue({ application: 'notepad', windowTitle: 'Report', role: 'Button' });
    await expect(probeDesktopObservationReadiness()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source_id: 'active_window', available: true }),
        expect.objectContaining({ source_id: 'focused_input', available: true }),
      ])
    );
  });
});
