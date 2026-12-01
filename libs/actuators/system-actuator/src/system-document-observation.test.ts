import { beforeEach, describe, expect, it, vi } from 'vitest';
import { macosAutomationBridge } from '@agent/core/macos-automation-bridge';
import { pathResolver } from '@agent/core/path-resolver';
import { safeLstat } from '@agent/core/secure-io';
import { observeScopedMacOSDocument } from './system-document-observation.js';

vi.mock('@agent/core/macos-automation-bridge', () => ({
  macosAutomationBridge: { observeDocument: vi.fn() },
}));
vi.mock('@agent/core/secure-io', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/secure-io')>()),
  safeLstat: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

describe('macOS document observation admission', () => {
  const file = 'docs/OPERATOR_UX_GUIDE.md';

  it('observes the admitted regular file', () => {
    vi.mocked(safeLstat).mockReturnValueOnce({ isFile: () => true } as never);
    const observation = { status: 'observed', application: 'com.apple.TextEdit' } as const;
    vi.mocked(macosAutomationBridge.observeDocument).mockReturnValueOnce(observation);

    expect(observeScopedMacOSDocument(file)).toEqual(observation);
    expect(macosAutomationBridge.observeDocument).toHaveBeenCalledExactlyOnceWith(
      pathResolver.rootResolve(file)
    );
  });

  it.each(['../../outside-kyberion/report.pdf', 'docs/missing-report.pdf'])(
    'refuses %s before file metadata or native execution',
    (candidate) => {
      expect(() => observeScopedMacOSDocument(candidate)).toThrow();
      expect(safeLstat).not.toHaveBeenCalled();
      expect(macosAutomationBridge.observeDocument).not.toHaveBeenCalled();
    }
  );

  it('refuses a non-regular leaf before native execution', () => {
    vi.mocked(safeLstat).mockReturnValueOnce({
      isFile: () => false,
      isSymbolicLink: () => true,
    } as never);
    expect(() => observeScopedMacOSDocument(file)).toThrow(/regular file/);
    expect(macosAutomationBridge.observeDocument).not.toHaveBeenCalled();
  });
});
