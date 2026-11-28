import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';

const write = vi.hoisted(() => vi.fn());
const readMission = vi.hoisted(() => vi.fn());
vi.mock('@agent/core/reasoning/model-performance-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/reasoning/model-performance-index')>()),
  recordModelRoleFeedback: write,
}));
vi.mock('@agent/core/mission/mission-state', () => ({
  loadMissionStateIncludingArchive: readMission,
}));
import { main } from './model_feedback.js';

describe('model feedback entrypoint', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });
  const args = ['--model-id', 'gpt-6-sol', '--team-role', 'implementer', '--rating', '4'];

  it('uses the activated tenant for standalone user ratings', async () => {
    vi.stubEnv('KYBERION_TENANT', 'alpha');
    vi.stubEnv('KYBERION_TIER', 'confidential');
    vi.stubEnv('MISSION_ID', '');
    await main(args);
    expect(readMission).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ rating: 4, source: 'user' }),
      expect.objectContaining({ tenant_slug: 'alpha', tier: 'confidential' })
    );
  });

  it('binds explicit feedback to the mission and rejects a different tenant or lower tier', async () => {
    vi.stubEnv('KYBERION_TENANT', 'alpha');
    vi.stubEnv('KYBERION_TIER', 'confidential');
    vi.stubEnv('MISSION_ID', '');
    const missionId = 'MSN-SCOPED';
    const mission = { mission_id: missionId, tier: 'confidential', tenant_slug: 'alpha' };
    const input = [...args, '--mission-id', missionId];
    readMission.mockReturnValueOnce(mission);
    await main(input);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ missionId }), mission);
    readMission.mockReturnValueOnce({ ...mission, tenant_slug: 'other' });
    await expect(main(input)).rejects.toThrow('active tenant scope');
    readMission.mockReturnValueOnce({ ...mission, tier: 'public' });
    await expect(main(input)).rejects.toThrow('outside the active tier');
    readMission.mockReturnValueOnce({ ...mission, tier: 'personal' });
    await expect(main(input)).rejects.toThrow('outside the active tier');
    vi.stubEnv('MISSION_ID', 'MSN-DIFFERENT');
    await expect(main(input)).rejects.toThrow('active mission scope');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps feedback output behind the shared harness boundary', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('scripts/model_feedback.ts'), { encoding: 'utf8' })
    );

    expect(source).toContain('print(feedback)');
    expect(source).not.toContain('console.log(');
  });
});
