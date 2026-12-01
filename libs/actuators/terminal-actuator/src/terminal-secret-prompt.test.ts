import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import {
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '@agent/core/surface/operator-gate-store';
import {
  buildTerminalSecretPromptPause,
  detectSecretPrompt,
  TerminalSecretPromptTracker,
} from './terminal-secret-prompt.js';

const GATE_ROOT = 'active/shared/tmp/vitest-terminal-secret-prompt-gates';

beforeEach(() => {
  overrideOperatorGateRootForTests(GATE_ROOT);
  resetOperatorGateStoreForTests();
});

afterEach(() => {
  resetOperatorGateStoreForTests();
  overrideOperatorGateRootForTests(null);
  const root = pathResolver.rootResolve(GATE_ROOT);
  if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
});

describe('detectSecretPrompt', () => {
  it.each([
    ['Password: ', 'Password:'],
    ['[sudo] password for alice: ', '[sudo] password for alice:'],
    [
      "Enter passphrase for key '/home/a/.ssh/id_ed25519': ",
      "Enter passphrase for key '/home/a/.ssh/id_ed25519':",
    ],
    ["alice@host's password: ", "alice@host's password:"],
    ["Password for 'https://alice@github.com': ", "Password for 'https://alice@github.com':"],
    ['\u001b[1mPassword:\u001b[0m ', 'Password:'],
    ['building...\nEnter PIN: ', 'Enter PIN:'],
  ])('detects %j', (output, prompt) => {
    expect(detectSecretPrompt(output)).toEqual({ prompt });
  });

  it.each([
    [''],
    ['Password updated successfully.\n'],
    ['Password:\n'], // already answered, cursor moved on
    ['password policy: min 8 chars\n$ '],
    ['Last password change: Mon Jan 1\nuser@host % '],
    [
      'Please read the password rotation guide at https://example.com/a/very/long/path/that/goes/on/and/on/and/on/and/on/and/on/and/on/and/on/and/on/and/on/and/on/ now:',
    ],
  ])('ignores %j', (output) => {
    expect(detectSecretPrompt(output)).toBeNull();
  });
});

describe('buildTerminalSecretPromptPause', () => {
  it('projects awaiting_human_actuation with pause_kind=secret_prompt and a TTL', () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const result = buildTerminalSecretPromptPause('pty-1', 'Password:', now);
    expect(result.status).toBe('awaiting_human_actuation');
    expect(result.pause_kind).toBe('secret_prompt');
    expect(result.pause.kind).toBe('secret_prompt');
    expect(result.pause.expires_at).toBe('2026-12-01T00:10:00.000Z');
    expect(result.pause.resume_command).toContain('pty-1');
    expect(result.pause.resume_command).toContain('secret_channel_id');
    expect(result.pause.resume_command).toContain('pnpm terminal resume pty-1');
  });
});

describe('TerminalSecretPromptTracker', () => {
  it('keeps the pause across empty drain polls and clears it on new output', () => {
    const tracker = new TerminalSecretPromptTracker();
    const first = tracker.observe('s', 'Password: ');
    expect(first?.pause_kind).toBe('secret_prompt');
    // Drain-mode poll consumed the prompt; session is still waiting.
    expect(tracker.observe('s', '')?.pause_kind).toBe('secret_prompt');
    expect(tracker.observe('s', '\n')?.pause_kind).toBe('secret_prompt');
    // The command carried on: prompt answered.
    expect(tracker.observe('s', 'Reading package lists...\n')).toBeNull();
    expect(tracker.get('s')).toBeUndefined();
  });

  it('does not mint a new pause for the same repeated prompt', () => {
    const tracker = new TerminalSecretPromptTracker();
    const a = tracker.observe('s', 'Password: ', { sessionRunning: true });
    const b = tracker.observe('s', 'Password: ', { sessionRunning: true });
    expect(b).toBe(a);
  });

  it('drops the pause when the session is no longer running', () => {
    const tracker = new TerminalSecretPromptTracker();
    tracker.observe('s', 'Password: ');
    expect(tracker.observe('s', '', { sessionRunning: false })).toBeNull();
    expect(tracker.get('s')).toBeUndefined();
  });

  it('resolve() removes and returns the pause', () => {
    const tracker = new TerminalSecretPromptTracker();
    tracker.observe('s', 'Password: ');
    expect(tracker.resolve('s')?.prompt).toBe('Password:');
    expect(tracker.get('s')).toBeUndefined();
  });

  describe('resume (PTY-03)', () => {
    it('is a no-op when the session is not paused', () => {
      const tracker = new TerminalSecretPromptTracker();
      expect(tracker.resume('s', { observation: 'x', sessionRunning: true })).toMatchObject({
        resumed: false,
        was_paused: false,
        reason: 'no_active_pause',
      });
    });

    it('refuses an observation that still ends in a password prompt', () => {
      const tracker = new TerminalSecretPromptTracker();
      tracker.observe('s', 'Password: ');
      const out = tracker.resume('s', {
        observation: 'Sorry, try again.\nPassword: ',
        sessionRunning: true,
      });
      expect(out).toMatchObject({
        resumed: false,
        reason: 'prompt_still_present',
        source: 'observation',
      });
      expect(out.pause?.pause_kind).toBe('secret_prompt');
      expect(tracker.get('s')).toBeDefined();
    });

    it('accepts an observation showing the prompt is gone and clears the pause', () => {
      const tracker = new TerminalSecretPromptTracker();
      tracker.observe('s', 'Password: ');
      expect(
        tracker.resume('s', { observation: 'Reading package lists...\n$ ', sessionRunning: true })
      ).toEqual({
        resumed: true,
        was_paused: true,
        reason: 'prompt_gone',
        source: 'observation',
      });
      expect(tracker.get('s')).toBeUndefined();
    });

    it('keeps the pause when the buffer tail is empty (drained) and no observation is given', () => {
      const tracker = new TerminalSecretPromptTracker();
      tracker.observe('s', 'Password: ');
      expect(tracker.resume('s', { bufferTail: '', sessionRunning: true })).toMatchObject({
        resumed: false,
        reason: 'no_evidence',
        source: 'buffer',
      });
      expect(tracker.get('s')).toBeDefined();
    });

    it('verifies from the live buffer tail when it shows output past the prompt', () => {
      const tracker = new TerminalSecretPromptTracker();
      tracker.observe('s', 'Password: ');
      expect(tracker.resume('s', { bufferTail: 'ok\n', sessionRunning: true })).toMatchObject({
        resumed: true,
        reason: 'prompt_gone',
        source: 'buffer',
      });
    });

    it('clears the pause when the session already ended', () => {
      const tracker = new TerminalSecretPromptTracker();
      tracker.observe('s', 'Password: ');
      expect(tracker.resume('s', { sessionRunning: false })).toMatchObject({
        resumed: true,
        reason: 'session_not_running',
      });
    });
  });
});
