import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { validateFileSize } from '@agent/core/secure-io';
import {
  createCliCommandHandlers,
  type CliCommandContext,
  type CliCommandDeps,
} from './cli-command-handlers.js';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('../lib/scoped-artifact-locator.js', () => ({ resolveScopedArtifactLocator: resolve }));
vi.mock('@agent/core/secure-io', async (original) => ({
  ...(await original<typeof import('@agent/core/secure-io')>()),
  validateFileSize: vi.fn(),
}));

describe('open-artifact routing', () => {
  const openArtifact = vi.fn();
  const open = createCliCommandHandlers({ openArtifact } as unknown as CliCommandDeps)[
    'open-artifact'
  ];
  const command = (firstArg: string, restArgs: string[]) =>
    open({
      command: 'open-artifact',
      firstArg,
      restArgs,
      normalizedArgs: ['open-artifact', firstArg, ...restArgs],
      args: ['open-artifact', firstArg, ...restArgs],
      actuators: [],
      locale: 'en',
      print: () => {},
      missionId: undefined,
    } satisfies CliCommandContext);

  beforeEach(() => vi.resetAllMocks());

  it('preserves path opening and passes the Finder reveal flag', async () => {
    await command('report.txt', []);
    await command('report.txt', ['--reveal']);
    expect(openArtifact.mock.calls).toEqual([
      ['report.txt', false],
      ['report.txt', true],
    ]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('dispatches an admitted artifact ID as a regular path', async () => {
    const file = pathResolver.rootResolve('docs/CLI_REFERENCE.md');
    resolve.mockReturnValueOnce({ file });
    await command('--id', ['ART-example', '--reveal']);
    expect(openArtifact).toHaveBeenCalledExactlyOnceWith(file, true);
  });

  it('never dispatches if scoped lookup fails', async () => {
    resolve.mockImplementationOnce(() => {
      throw new Error('ARTIFACT_RESULT_UNAVAILABLE');
    });
    await expect(command('--id', ['ART-other'])).rejects.toThrow('ARTIFACT_RESULT_UNAVAILABLE');
    expect(openArtifact).not.toHaveBeenCalled();
  });

  it('requires content-read admission before opening an artifact ID', async () => {
    const file = pathResolver.rootResolve('docs/CLI_REFERENCE.md');
    resolve.mockReturnValueOnce({ file });
    vi.mocked(validateFileSize).mockImplementationOnce(() => {
      throw new Error('content read denied');
    });
    await expect(command('--id', ['ART-example'])).rejects.toThrow('content read denied');
    expect(validateFileSize).toHaveBeenCalledExactlyOnceWith(file, Infinity);
    expect(openArtifact).not.toHaveBeenCalled();
  });
});
