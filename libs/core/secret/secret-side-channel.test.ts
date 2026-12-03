import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeRmSync } from '../secure-io.js';
import {
  overrideSecretSideChannelRootForTests,
  sweepSecretSideChannel,
  takeSecretSideChannel,
  writeSecretSideChannel,
} from './secret-side-channel.js';

const TEST_ROOT = 'active/shared/tmp/vitest-secret-side-channel';

describe('secret-side-channel (SEC-03)', () => {
  beforeEach(() => {
    overrideSecretSideChannelRootForTests(TEST_ROOT);
  });

  afterEach(() => {
    overrideSecretSideChannelRootForTests(null);
    const root = pathResolver.rootResolve(TEST_ROOT);
    if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
  });

  it('writes once, takes once, and sweeps expired leftovers', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: 'fill_ref',
      value: 'pw',
      ttl_ms: 60_000,
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(
      takeSecretSideChannel(channel_id, 'fill_ref', new Date('2026-12-01T00:00:30.000Z'))
    ).toBe('pw');
    expect(() => takeSecretSideChannel(channel_id, 'fill_ref')).toThrow(
      /SECRET_SIDE_CHANNEL_NOT_FOUND/
    );

    writeSecretSideChannel({
      purpose: 'pty_write',
      value: 'stale',
      ttl_ms: 1_000,
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(sweepSecretSideChannel(new Date('2026-12-01T00:00:02.000Z'))).toBe(1);
  });

  it('keeps the channel after a wrong-purpose take so a later correct take still works', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: 'fill_ref',
      value: 'still-here',
      ttl_ms: 60_000,
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(() =>
      takeSecretSideChannel(channel_id, 'pty_write', new Date('2026-12-01T00:00:10.000Z'))
    ).toThrow(/SECRET_SIDE_CHANNEL_PURPOSE/);
    expect(
      takeSecretSideChannel(channel_id, 'fill_ref', new Date('2026-12-01T00:00:20.000Z'))
    ).toBe('still-here');
  });
});
