import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as owners from '../governance/owner-scope.js';
import { type MissionState } from '../mission/mission-types.js';
import * as stateReader from '../mission/mission-state-reader.js';
import { pathResolver } from '../path-resolver.js';
import { resolveModelReportMissionOwner } from './model-performance-scope.js';

vi.mock('../governance/owner-scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../governance/owner-scope.js')>()),
  boundTenant: vi.fn(() => 'alpha'),
  resolveOwnerScope: vi.fn(),
}));
vi.mock('../mission/mission-state-reader.js', () => ({ loadMissionStateAtPath: vi.fn() }));

const id = 'MSN-REPORT-ARCHIVE';
const owner = { kind: 'mission' as const, id };
const hint = { tier: 'public' as const, tenant: 'alpha' };
const archivedDir = pathResolver.archivedMissionDir(id, hint);
const flat = pathResolver.archivedMissionDir(id);
const active = pathResolver.missionDir(id, 'public', 'alpha');
const base = {
  mission_id: id,
  tier: 'public',
  status: 'archived',
  tenant_slug: 'alpha',
  organization_id: 'org-a',
  relationships: { project: { project_id: 'project-a' } },
} as MissionState;
const states = new Map<string, MissionState>();
beforeEach(() => {
  states.clear();
  vi.mocked(owners.resolveOwnerScope).mockImplementation(() => {
    throw new owners.OwnerScopeError({
      code: 'OWNER_NOT_FOUND',
      owner,
      what: '',
      why: '',
      remedy: '',
    });
  });
  vi.mocked(stateReader.loadMissionStateAtPath)
    .mockReset()
    .mockImplementation((file) => states.get(path.dirname(file)) ?? null);
});

describe('model report mission scope', () => {
  it.each([archivedDir, flat])('resolves archived scope from readable state at %s', (dir) => {
    states.set(dir, base);
    expect(resolveModelReportMissionOwner(id.toLowerCase(), hint)).toMatchObject({
      owner,
      dir,
      ...hint,
      organization_id: 'org-a',
      project_id: 'project-a',
      archived: true,
    });
  });
  it('rejects a hidden or inconsistent archive and never scans another tenant directory', () => {
    const other = pathResolver.archivedMissionDir(id, { ...hint, tenant: 'beta' });
    states.set(other, { ...base, tenant_slug: 'beta' });
    expect(() => resolveModelReportMissionOwner(id, { ...hint, tenant: 'beta' })).toThrow(
      'OWNER_NOT_FOUND'
    );
    for (const delta of [
      { mission_id: 'MSN-OTHER' },
      { tier: 'confidential' as const },
      { tenant_slug: 'beta' },
      { tenant_id: 'beta' },
      { status: 'active' as const },
    ]) {
      states.set(archivedDir, { ...base, ...delta });
      expect(() => resolveModelReportMissionOwner(id, hint)).toThrow('OWNER_NOT_FOUND');
    }
    expect(stateReader.loadMissionStateAtPath).not.toHaveBeenCalledWith(
      path.join(other, 'mission-state.json')
    );
  });
  it('denies duplicate visible archive or active records and rechecks active content access', () => {
    states.set(flat, base);
    states.set(archivedDir, base);
    expect(() => resolveModelReportMissionOwner(id, hint)).toThrow('OWNER_AMBIGUOUS');
    states.delete(flat);
    vi.mocked(owners.resolveOwnerScope).mockReturnValue({ owner, dir: active, ...hint });
    expect(() => resolveModelReportMissionOwner(id, hint)).toThrow('OWNER_NOT_FOUND');
    states.set(active, { ...base, status: 'active' });
    expect(() => resolveModelReportMissionOwner(id, hint)).toThrow('OWNER_AMBIGUOUS');
    states.delete(archivedDir);
    expect(resolveModelReportMissionOwner(id, hint)).toMatchObject({ owner, dir: active, ...hint });
  });
  it('preserves active authority failures instead of looking for a fallback', () => {
    states.set(flat, base);
    vi.mocked(owners.resolveOwnerScope).mockImplementation(() => {
      throw new owners.OwnerScopeError({
        code: 'SCOPE_CONTRADICTS_OWNER',
        owner,
        what: '',
        why: '',
        remedy: '',
      });
    });
    expect(() => resolveModelReportMissionOwner(id, hint)).toThrow('SCOPE_CONTRADICTS_OWNER');
    expect(stateReader.loadMissionStateAtPath).not.toHaveBeenCalled();
  });
});
