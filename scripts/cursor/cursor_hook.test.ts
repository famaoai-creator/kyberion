import { describe, expect, it } from 'vitest';
import { handleCursorHookEvent, parseCursorHookPayload } from './cursor_hook.js';

describe('cursor hook entry', () => {
  it('handles only beforeShellExecution', () => {
    expect(handleCursorHookEvent('afterShellExecution', { command: 'x' })).toBeUndefined();
    expect(handleCursorHookEvent('', {})).toBeUndefined();
    expect(handleCursorHookEvent('beforeShellExecution', { command: 'git status' })).toMatchObject({
      permission: 'deny',
    });
  });

  it('parses payload objects and rejects malformed JSON', () => {
    expect(parseCursorHookPayload('')).toEqual({});
    expect(parseCursorHookPayload('{"command":"x"}')).toEqual({ command: 'x' });
    expect(parseCursorHookPayload('[1]')).toEqual({});
    expect(() => parseCursorHookPayload('{')).toThrow();
  });
});
