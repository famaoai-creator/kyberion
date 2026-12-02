import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Harness accountability kernel D2: a missing sovereign identity starts a
 * public-tier mission in safe mode instead of stopping it; personal and
 * confidential tiers, and a missing install, still fail.
 */
const fsState = { identityPresent: false, nodeModulesPresent: true };

vi.mock('../authn/profile-root.js', () => ({
  resolveActiveProfileRoot: () => '/profile',
}));
vi.mock('./mission-prerequisite-identity.js', () => ({
  MISSION_IDENTITY_FILES: ['my-identity.json', 'my-vision.md', 'agent-identity.json'],
  probeMissionPrerequisiteIdentity: () => undefined,
}));
vi.mock('../secure-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../secure-io.js')>()),
  safeExistsSync: (target: string) => {
    if (target.startsWith('/profile/')) return fsState.identityPresent;
    if (target.endsWith('node_modules')) return fsState.nodeModulesPresent;
    return true;
  },
  safeMkdir: vi.fn(),
}));

const { checkPrerequisites, inspectMissionPrerequisites } = await import('./mission-state.js');

beforeEach(() => {
  fsState.identityPresent = false;
  fsState.nodeModulesPresent = true;
});

describe('checkPrerequisites (D2 safe mode)', () => {
  it('lets a public-tier mission start without an identity', () => {
    expect(() => checkPrerequisites({ tier: 'public' })).not.toThrow();
  });

  it('still requires onboarding for personal and confidential tiers, and by default', () => {
    expect(() => checkPrerequisites({ tier: 'confidential' })).toThrow(/Sovereign profile/u);
    expect(() => checkPrerequisites({ tier: 'personal' })).toThrow(/Sovereign profile/u);
    expect(() => checkPrerequisites()).toThrow(/Sovereign profile/u);
  });

  it('never waives a missing install, even for public work', () => {
    fsState.nodeModulesPresent = false;
    expect(() => checkPrerequisites({ tier: 'public' })).toThrow(/pnpm install/u);
  });

  it('keeps reporting the identity issue to inspectors', () => {
    expect(inspectMissionPrerequisites()).toEqual([
      expect.stringMatching(/Sovereign profile incomplete/u),
    ]);
    fsState.identityPresent = true;
    expect(inspectMissionPrerequisites()).toEqual([]);
  });
});
