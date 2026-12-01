import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { listProfiles, addProfile, main } from './agy_profile_controller.js';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile, safeRmSync } from '@agent/core/secure-io';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('@agent/core/foundation', async (importOriginal) => {
  const foundation = await importOriginal<typeof import('@agent/core/foundation')>();
  return {
    ...foundation,
    getRegisteredEnvText: (name: string) =>
      name === 'HOME' ? fixture.home : foundation.getRegisteredEnvText(name),
  };
});
fixture.home = pathResolver.sharedTmp(`agy-profile-test-${randomUUID()}`);

afterEach(() => safeRmSync(fixture.home, { recursive: true, force: true }));

describe('agy_profile_controller', () => {
  it('lists default profile', () => {
    const profiles = listProfiles();
    expect(profiles.length).toBeGreaterThanOrEqual(1);
    expect(profiles[0].name).toBe('default');
  });

  it('rejects reserved profile name default for add', () => {
    expect(() => addProfile('default')).toThrow("'default' is reserved");
  });

  it('rejects invalid characters in profile name', () => {
    expect(() => addProfile('work;rm')).toThrow('alphanumeric');
    expect(() => addProfile('../traversal')).toThrow('alphanumeric');
  });

  it('prints help message', async () => {
    const lines: string[] = [];
    await main(['help'], (msg) => lines.push(String(msg)));
    expect(lines.join('\n')).toContain('Usage: pnpm kyberion agy profile');
    expect(lines.join('\n')).toContain('setup-host');
  });

  it('installs host helpers into the isolated profile fixture', async () => {
    const lines: string[] = [];
    await main(['setup-host'], (msg) => lines.push(String(msg)));
    expect(lines.join('\n')).toContain('Installed CLI scripts');
    const bin = path.join(fixture.home, '.local', 'bin');
    expect(safeReadFile(path.join(bin, 'agy-profile'), { encoding: 'utf8' }))
      .toContain('kyberion agy profile');
    expect(safeReadFile(path.join(bin, 'agyp.cmd'), { encoding: 'utf8' }))
      .toContain('kyberion agy profile run');
  });
});
