import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isMacOS } from '@agent/core/platform';
import { osAutomationBridge } from '@agent/core/os-automation-bridge';
import { pathResolver } from '@agent/core/path-resolver';
import { revealLocalArtifact } from './cli-artifact-reveal.js';

vi.mock('@agent/core/platform', async (original) => ({
  ...(await original<typeof import('@agent/core/platform')>()),
  isMacOS: vi.fn(() => true),
}));
vi.mock('@agent/core/os-automation-bridge', async (original) => {
  const actual = await original<typeof import('@agent/core/os-automation-bridge')>();
  return {
    ...actual,
    osAutomationBridge: { ...actual.osAutomationBridge, revealFinderPath: vi.fn() },
  };
});

const { revealFinderPath } = osAutomationBridge;

describe('reveal local artifact', () => {
  const root = pathResolver.rootDir();

  beforeEach(() => vi.clearAllMocks());

  it('reveals the authorized local artifact through the Finder adapter', () => {
    revealLocalArtifact(root, 'docs/CLI_REFERENCE.md');
    expect(revealFinderPath).toHaveBeenCalledExactlyOnceWith(
      pathResolver.rootResolve('docs/CLI_REFERENCE.md')
    );
  });

  it.each(['../../outside.txt', 'docs/__missing-artifact-fixture__.pdf'])(
    'rejects %s without calling Finder',
    (target) => {
      expect(() => revealLocalArtifact(root, target)).toThrow();
      expect(revealFinderPath).not.toHaveBeenCalled();
    }
  );

  it('reports when Finder reveal is unavailable on this platform', () => {
    vi.mocked(isMacOS).mockReturnValueOnce(false);
    expect(() => revealLocalArtifact(root, 'docs/CLI_REFERENCE.md')).toThrow('requires macOS');
    expect(revealFinderPath).not.toHaveBeenCalled();
  });
});
