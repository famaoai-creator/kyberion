import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import {
  overrideSealedMaterialKeyForTests,
  overrideSealedMaterialRootForTests,
  sealMaterial,
} from '@agent/core/secret/sealed-material';
import {
  overrideSecretSideChannelRootForTests,
  takeSecretSideChannel,
  writeSecretSideChannel,
} from '@agent/core/secret/secret-side-channel';
import { TERMINAL_SECRET_CHANNEL_PURPOSE } from './terminal-secret-prompt.js';
import {
  hasSealedPtyWriteSource,
  TERMINAL_SEALED_MATERIAL_TARGET,
  writeSealedToPty,
} from './terminal-secret-write.js';

const CHANNEL_ROOT = 'active/shared/tmp/vitest-terminal-secret-channel';
const MATERIAL_ROOT = 'active/shared/tmp/vitest-terminal-sealed-material';
const SECRET = 'hunter2-never-in-output';

function harness(writable = true) {
  const writes: Array<{ sessionId: string; data: string }> = [];
  const audits: Array<{ operation: string; result: string; reason?: string }> = [];
  return {
    writes,
    audits,
    deps: {
      isWritable: vi.fn(() => writable),
      write: vi.fn((sessionId: string, data: string) => {
        writes.push({ sessionId, data });
        return true;
      }),
      audit: vi.fn((entry: { operation: string; result: string; reason?: string }) => {
        audits.push(entry);
      }),
    },
  };
}

describe('writeSealedToPty (PTY-02)', () => {
  beforeEach(() => {
    overrideSecretSideChannelRootForTests(CHANNEL_ROOT);
    overrideSealedMaterialRootForTests(MATERIAL_ROOT);
    overrideSealedMaterialKeyForTests(randomBytes(32));
  });

  afterEach(() => {
    overrideSecretSideChannelRootForTests(null);
    overrideSealedMaterialRootForTests(null);
    overrideSealedMaterialKeyForTests(null);
    for (const root of [CHANNEL_ROOT, MATERIAL_ROOT]) {
      const abs = pathResolver.rootResolve(root);
      if (safeExistsSync(abs)) safeRmSync(abs, { recursive: true, force: true });
    }
  });

  it('types a side-channel value + Enter into the PTY and keeps it out of result and audit', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: TERMINAL_SECRET_CHANNEL_PURPOSE,
      value: SECRET,
    });
    const h = harness();
    const result = writeSealedToPty({ sessionId: 'pty-1', secret_channel_id: channel_id }, h.deps);

    expect(result).toMatchObject({
      success: true,
      sealed: true,
      secret_source: { kind: 'side_channel', id: channel_id },
    });
    expect(h.writes).toEqual([{ sessionId: 'pty-1', data: `${SECRET}\r` }]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(h.audits)).not.toContain(SECRET);
    expect(h.audits).toEqual([
      { operation: `session=pty-1 source=side_channel:${channel_id}`, result: 'completed' },
    ]);
    // take-once: the channel is spent.
    expect(() => takeSecretSideChannel(channel_id)).toThrow(/NOT_FOUND/);
  });

  it('honours submit:false (no Enter)', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: TERMINAL_SECRET_CHANNEL_PURPOSE,
      value: SECRET,
    });
    const h = harness();
    writeSealedToPty({ sessionId: 'pty-1', secret_channel_id: channel_id, submit: false }, h.deps);
    expect(h.writes[0].data).toBe(SECRET);
  });

  it('uses the session-specific submit sequence (pipe fallback needs LF)', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: TERMINAL_SECRET_CHANNEL_PURPOSE,
      value: SECRET,
    });
    const h = harness();
    writeSealedToPty(
      { sessionId: 'pipe-1', secret_channel_id: channel_id },
      { ...h.deps, submitSequence: () => '\n' }
    );
    expect(h.writes[0].data).toBe(`${SECRET}\n`);
  });

  it('types a sealed-material handle value without exposing it', () => {
    const view = sealMaterial({
      plaintext: SECRET,
      scope: { target: TERMINAL_SEALED_MATERIAL_TARGET },
      created_by: 'test',
    });
    const h = harness();
    const result = writeSealedToPty(
      { sessionId: 'pty-2', secret_handle_id: view.handle_id },
      h.deps
    );
    expect(result.success).toBe(true);
    expect(h.writes).toEqual([{ sessionId: 'pty-2', data: `${SECRET}\r` }]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(h.audits)).not.toContain(SECRET);
  });

  it('refuses a handle sealed for a different target', () => {
    const view = sealMaterial({
      plaintext: SECRET,
      scope: { target: 'https://example.com' },
      created_by: 'test',
    });
    const h = harness();
    const result = writeSealedToPty(
      { sessionId: 'pty-2', secret_handle_id: view.handle_id },
      h.deps
    );
    expect(result).toMatchObject({ success: false, status: 'failed' });
    expect(result.error).toMatch(/SEALED_MATERIAL_SCOPE/);
    expect(h.writes).toEqual([]);
  });

  it('does not burn the side-channel secret when the session cannot receive it', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: TERMINAL_SECRET_CHANNEL_PURPOSE,
      value: SECRET,
    });
    const gone = harness(false);
    const result = writeSealedToPty(
      { sessionId: 'dead', secret_channel_id: channel_id },
      gone.deps
    );
    expect(result).toMatchObject({ success: false, status: 'failed' });
    expect(gone.writes).toEqual([]);
    expect(gone.audits[0]).toMatchObject({ result: 'failed' });
    // Still available for a live session.
    const live = harness();
    expect(
      writeSealedToPty({ sessionId: 'pty-1', secret_channel_id: channel_id }, live.deps).success
    ).toBe(true);
  });

  it('rejects a side-channel entry staged for another purpose', () => {
    const { channel_id } = writeSecretSideChannel({ purpose: 'fill_ref', value: SECRET });
    const h = harness();
    const result = writeSealedToPty({ sessionId: 'pty-1', secret_channel_id: channel_id }, h.deps);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/SECRET_SIDE_CHANNEL_PURPOSE/);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(h.writes).toEqual([]);
  });

  it('rejects both sources at once and detects sealed sources', () => {
    const h = harness();
    expect(() =>
      writeSealedToPty({ sessionId: 's', secret_channel_id: 'a', secret_handle_id: 'b' }, h.deps)
    ).toThrow(/not both/);
    expect(hasSealedPtyWriteSource({})).toBe(false);
    expect(hasSealedPtyWriteSource({ secret_channel_id: 'SCH-x' })).toBe(true);
  });
});
