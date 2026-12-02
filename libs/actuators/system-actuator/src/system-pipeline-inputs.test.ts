import { describe, expect, it } from 'vitest';
import { handleAction } from './index.js';

describe('System pipeline input validation', () => {
  it('window_focus: rejects an unknown match_policy instead of passing it through', async () => {
    const result = await handleAction({
      action: 'pipeline',
      steps: [
        {
          type: 'apply',
          op: 'window_focus',
          params: { application: 'chrome', window_title: 'Docs', match_policy: 'regex' },
        },
      ],
    } as Parameters<typeof handleAction>[0]);

    expect(result.status).toBe('failed');
    expect(result.results[0].error).toMatch(/match_policy must be strict, prefix or contains/);
  });

  it('open_url: refuses a file:// URL outside the repository', async () => {
    const result = await handleAction({
      action: 'pipeline',
      steps: [{ type: 'apply', op: 'open_url', params: { url: 'file:///etc/passwd' } }],
    } as Parameters<typeof handleAction>[0]);

    expect(result.status).toBe('failed');
    expect(result.results[0].error).toMatch(/(?:repo|repository) root/);
  });

  it('regex_extract: requires export_as instead of writing ctx["undefined"]', async () => {
    const result = await handleAction({
      action: 'pipeline',
      context: { last_capture: 'v=42' },
      steps: [{ type: 'transform', op: 'regex_extract', params: { pattern: 'v=(\\d+)' } }],
    } as Parameters<typeof handleAction>[0]);

    expect(result.status).toBe('failed');
    expect(result.results[0].error).toMatch(/requires export_as/);
  });

  it('rejects a non-text export_as context key', async () => {
    const result = await handleAction({
      action: 'pipeline',
      steps: [{ type: 'apply', op: 'clipboard_write', params: { text: 'x', export_as: { k: 1 } } }],
    } as Parameters<typeof handleAction>[0]);

    expect(result.status).toBe('failed');
    expect(result.results[0].error).toMatch(/export_as must be a context key string/);
  });
});
