import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';

const write = vi.hoisted(() => vi.fn());
const readMission = vi.hoisted(() => vi.fn());
vi.mock('@agent/core/reasoning/model-performance-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/reasoning/model-performance-index')>()),
  recordModelRoleFeedback: write,
  resolveModelReportMissionOwner: readMission,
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
    const mission = {
      owner: { kind: 'mission', id: missionId },
      tier: 'confidential',
      tenant: 'alpha',
    };
    const input = [...args, '--mission-id', missionId];
    readMission.mockReturnValueOnce(mission);
    await main(input);
    expect(readMission).toHaveBeenCalledWith(missionId, { tenant: 'alpha', tier: 'confidential' });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ missionId }), {
      mission_id: missionId,
      tier: 'confidential',
      tenant_slug: 'alpha',
    });
    readMission.mockReturnValueOnce({ ...mission, tenant: 'other' });
    await expect(main(input)).rejects.toThrow('active tenant scope');
    readMission.mockReturnValueOnce({ ...mission, tier: 'public' });
    await expect(main(input)).rejects.toThrow('outside the active tier');
    readMission.mockReturnValueOnce({ ...mission, tier: 'personal' });
    await expect(main(input)).rejects.toThrow('outside the active tier');
    vi.stubEnv('MISSION_ID', 'MSN-DIFFERENT');
    await expect(main(input)).rejects.toThrow('active mission scope');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('previews the canonical model and actual destination with no recorded rating or write', async () => {
    vi.stubEnv('MISSION_ID', '');
    vi.stubEnv('KYBERION_TIER', 'public');
    vi.stubEnv('KYBERION_TENANT', '');
    const rating = await main([...args, '--dry-run', '--json']);
    expect(rating).toMatchObject({
      status: 'preview',
      model_id: 'openai:gpt-6-sol',
      team_role: 'implementer',
      model_in_registry: true,
      rating: 4,
      scope: { tier: 'public' },
    });
    expect(rating).not.toHaveProperty('feedback_id');
    expect(rating).not.toHaveProperty('recorded_at');
    expect(write).not.toHaveBeenCalled();
    const taskRating = await main([...args, '--task-id', 'task-42', '--dry-run']);
    expect(taskRating).toMatchObject({
      scope: { tier: 'public', task_id: 'task-42' },
      task_id: 'task-42',
    });
    await expect(main([...args, '--dry-run', '--comment', 'x'.repeat(2001)])).rejects.toThrow(
      'comment is too long'
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('validates flags and the rating before reading or writing mission data', async () => {
    await expect(main([...args, '--tier', 'personal'])).rejects.toThrow('Unknown option');
    await expect(
      main(['--dry-run', '--model-id', 'm', '--team-role', 'r', '--rating', '1.5'])
    ).rejects.toMatchObject({ details: { category: 'invalid_input' } });
    await expect(main(['--team-role', 'role'])).rejects.toThrow('Provide --model-id');
    expect(readMission).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
  it('keeps feedback output behind the shared harness boundary', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('scripts/model_feedback.ts'), { encoding: 'utf8' })
    );

    expect(source).toContain('print(feedback)');
    expect(source).not.toContain('console.log(');
  });
});
