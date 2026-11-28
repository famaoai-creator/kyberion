import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import * as path from 'node:path';
import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import { withExecutionContext } from '../authority.js';
import {
  rootDir,
  capabilityEntry,
  capabilityDir,
  skillDir,
  resolve,
  toRepoRelative,
  normalizeStoredPath,
  missionDir,
  projectWorkspaceDir,
  findMissionPath,
  archivedMissionDir,
  findArchivedMissionDir,
  isSafeMissionManagementPath,
  assertVolatileId,
  volatile,
  shared,
  rootResolve,
  vitestLivePath,
  VITEST_LIVE_SANDBOX_ROOT,
} from '../path-resolver.js';

describe('path-resolver core', () => {
  it('should find the project root', () => {
    const root = rootDir();
    expect(root).toBeDefined();
    expect(resolve('package.json')).toBe(path.join(root, 'package.json'));
    expect(path.isAbsolute(root)).toBe(true);
  });

  it('should resolve capability directory via actuator index', () => {
    const dir = capabilityDir('security-scanner');
    expect(dir).toContain('security-scanner');
    expect(path.isAbsolute(dir)).toBe(true);
  });

  it('should resolve built capability entry path', () => {
    const entry = capabilityEntry('system-actuator');
    expect(entry).toContain(
      path.join('dist', 'libs', 'actuators', 'system-actuator', 'src', 'index.js')
    );
    expect(path.isAbsolute(entry)).toBe(true);
  });

  it('should resolve skill directory via index or default path', () => {
    const dir = skillDir('security-scanner');
    expect(dir).toContain('security-scanner');
    expect(path.isAbsolute(dir)).toBe(true);
  });

  it('should resolve logical capability:// protocol', () => {
    const logical = 'capability://security-scanner/src/index.ts';
    const physical = resolve(logical);
    expect(physical).toContain('security-scanner');
    expect(physical.endsWith(path.join('src', 'index.ts'))).toBe(true);
    expect(path.isAbsolute(physical)).toBe(true);
  });

  it('should resolve logical skill:// protocol', () => {
    const logical = 'skill://security-scanner/src/index.ts';
    const physical = resolve(logical);
    expect(physical).toContain('security-scanner');
    expect(physical.endsWith(path.join('src', 'index.ts'))).toBe(true);
    expect(path.isAbsolute(physical)).toBe(true);
  });

  it('should handle absolute paths correctly', () => {
    const abs = '/tmp/test-path-resolver';
    expect(resolve(abs)).toBe(abs);
  });

  it('should resolve relative paths against project root', () => {
    const rel = 'knowledge/README.md';
    const physical = resolve(rel);
    expect(physical).toBe(path.join(rootDir(), rel));
  });
});

describe('path-resolver portability helpers', () => {
  it('toRepoRelative collapses an absolute path under the root to a repo-relative one', () => {
    const abs = path.join(rootDir(), 'knowledge', 'README.md');
    expect(toRepoRelative(abs)).toBe('knowledge/README.md');
  });

  it('toRepoRelative leaves a foreign absolute path unchanged', () => {
    const foreign = path.join('/', 'opt', 'somewhere-else', 'file.txt');
    expect(toRepoRelative(foreign)).toBe(foreign);
  });

  it('toRepoRelative leaves an already-relative path unchanged', () => {
    expect(toRepoRelative('knowledge/x.md')).toBe('knowledge/x.md');
  });

  it('toRepoRelative is the inverse of resolve for in-repo paths', () => {
    const rel = 'libs/core/path-resolver.ts';
    expect(toRepoRelative(resolve(rel))).toBe(rel);
  });

  it('normalizeStoredPath relativizes an in-repo absolute path and flags nothing', () => {
    const abs = path.join(rootDir(), 'scripts', 'run.ts');
    expect(normalizeStoredPath(abs)).toEqual({
      path: 'scripts/run.ts',
      foreign: false,
    });
  });

  it('normalizeStoredPath flags a foreign absolute path without rewriting it', () => {
    const foreign = path.join('/', 'opt', 'elsewhere', 'data.json');
    expect(normalizeStoredPath(foreign)).toEqual({ path: foreign, foreign: true });
  });

  it('normalizeStoredPath passes relative paths through unflagged', () => {
    expect(normalizeStoredPath('active/shared/x.json')).toEqual({
      path: 'active/shared/x.json',
      foreign: false,
    });
  });

  it('rejects flag-shaped mission ids without creating a directory', () => {
    expect(() => missionDir('--ID')).toThrow(/invalid mission id/i);
  });

  it('rejects traversal-shaped mission ids during mission lookup', () => {
    expect(() => findMissionPath('../outside')).toThrow(/invalid mission id/i);
  });

  it('accepts only repo-relative mission management paths', () => {
    expect(isSafeMissionManagementPath('active/missions/public')).toBe(true);
    expect(isSafeMissionManagementPath('../outside')).toBe(false);
    expect(isSafeMissionManagementPath('/outside')).toBe(false);
    expect(isSafeMissionManagementPath('C:\\outside')).toBe(false);
    expect(isSafeMissionManagementPath('')).toBe(false);
  });

  it('rejects tier names as tenant workspace segments', () => {
    expect(() => projectWorkspaceDir('PRJ-TEST', 'confidential', 'public')).toThrow(
      /invalid tenant slug/i
    );
  });

  it('ignores git-only mission shells but resolves a materialized mission', () => {
    withExecutionContext('mission_controller', () => {
      const missionId = `MSN-PATH-SHELL-${Date.now()}`;
      const missionPath = missionDir(missionId, 'public');
      safeMkdir(path.join(missionPath, '.git'), { recursive: true });

      try {
        expect(findMissionPath(missionId)).toBeNull();
        safeWriteFile(path.join(missionPath, 'mission-state.json'), '{}');
        expect(findMissionPath(missionId)).toBe(missionPath);
      } finally {
        safeRmSync(missionPath, { recursive: true, force: true });
      }
    });
  });
});

describe('findMissionPath tenant-partition scan', () => {
  // Hermetic: the partitions live under a fixture KYBERION_ROOT (scratch floor),
  // never under the real active/missions tree. A fresh path-resolver module is
  // loaded against that root; seeds are written through the scratch floor.
  const tenant = `scan-tenant-${process.pid}`;
  const missionId = `MSN-SCAN-${process.pid}`;
  let fixtureRoot: string;
  let scoped: typeof import('../path-resolver.js');

  beforeAll(async () => {
    fixtureRoot = shared(`tmp/vitest-path-resolver/${process.pid}-${Date.now()}`);
    withExecutionContext('mission_controller', () => {
      safeMkdir(path.join(fixtureRoot, 'knowledge/product/governance'), { recursive: true });
      safeWriteFile(path.join(fixtureRoot, 'package.json'), '{}');
      safeWriteFile(
        path.join(fixtureRoot, 'knowledge/product/governance/mission-management-config.json'),
        JSON.stringify({
          directories: {
            personal: 'knowledge/personal/missions',
            confidential: 'active/missions/confidential',
            public: 'active/missions/public',
          },
        })
      );
    });
    vi.stubEnv('KYBERION_ROOT', fixtureRoot);
    vi.stubEnv('KYBERION_TENANT', '');
    vi.resetModules();
    scoped = await import('../path-resolver.js');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    withExecutionContext('mission_controller', () =>
      safeRmSync(fixtureRoot, { recursive: true, force: true })
    );
  });

  const confidentialRoot = () => path.join(fixtureRoot, 'active/missions/confidential');
  const tenantDir = () => path.join(confidentialRoot(), tenant, missionId);
  const seedTenantMission = (withState = true) => {
    safeMkdir(tenantDir(), { recursive: true });
    if (withState) {
      safeWriteFile(
        path.join(tenantDir(), 'mission-state.json'),
        JSON.stringify({ mission_id: missionId, tier: 'confidential', tenant_slug: tenant })
      );
    }
  };
  const cleanup = (dir: string) => safeRmSync(dir, { recursive: true, force: true });

  it('resolves against the fixture root, not the real checkout', () => {
    expect(scoped.rootDir()).toBe(fixtureRoot);
  });

  it('finds a tenant-bound mission from a process with no tenant scope', () => {
    withExecutionContext('mission_controller', () => {
      seedTenantMission();
      try {
        expect(scoped.findMissionPath(missionId)).toBe(tenantDir());
      } finally {
        cleanup(tenantDir());
      }
    });
  });

  it('resolves to the stated dir when a stateless skeleton shadows it', () => {
    withExecutionContext('mission_controller', () => {
      const skeleton = path.join(confidentialRoot(), missionId);
      seedTenantMission(true);
      safeMkdir(skeleton, { recursive: true });
      safeWriteFile(path.join(skeleton, 'NOW.md'), '# now');
      try {
        expect(scoped.findMissionPath(missionId)).toBe(tenantDir());
      } finally {
        cleanup(skeleton);
        cleanup(tenantDir());
      }
    });
  });

  it('fails closed when the same id exists under two tenant partitions', () => {
    withExecutionContext('mission_controller', () => {
      const other = `scan-other-${process.pid}`;
      const otherDir = path.join(confidentialRoot(), other, missionId);
      seedTenantMission(true);
      safeMkdir(otherDir, { recursive: true });
      safeWriteFile(
        path.join(otherDir, 'mission-state.json'),
        JSON.stringify({ mission_id: missionId, tier: 'confidential', tenant_slug: other })
      );
      try {
        expect(() => scoped.findMissionPath(missionId)).toThrow(/OWNER_AMBIGUOUS/);
      } finally {
        cleanup(otherDir);
        cleanup(tenantDir());
      }
    });
  });
});

describe('archived mission layout', () => {
  const missionId = `MSN-ARCH-${process.pid}`;
  const archiveRoot = () => path.join(rootDir(), 'active/archive/missions');
  const seed = (dir: string, withState = true) => {
    safeMkdir(dir, { recursive: true });
    if (withState)
      safeWriteFile(
        path.join(dir, 'mission-state.json'),
        JSON.stringify({ mission_id: missionId })
      );
  };
  const cleanup = (target: string) => {
    try {
      safeRmSync(target, { recursive: true, force: true });
    } catch {
      // best-effort test cleanup
    }
  };

  it('computes the partitioned location and the legacy flat fallback', () => {
    expect(archivedMissionDir(missionId)).toBe(path.join(archiveRoot(), missionId));
    expect(archivedMissionDir(missionId, { tier: 'confidential', tenant: 'acme' })).toBe(
      path.join(archiveRoot(), 'confidential', 'acme', missionId)
    );
    expect(archivedMissionDir(missionId, { tier: 'public' })).toBe(
      path.join(archiveRoot(), 'public', 'shared', missionId)
    );
  });

  it('resolves partitioned, shared, and legacy archive dirs', () => {
    withExecutionContext('mission_controller', () => {
      const partitioned = path.join(archiveRoot(), 'confidential', 'acme', missionId);
      const shared = path.join(archiveRoot(), 'public', 'shared', `${missionId}-S`);
      const flat = path.join(archiveRoot(), `${missionId}-F`);
      seed(partitioned);
      seed(shared);
      seed(flat);
      try {
        expect(findArchivedMissionDir(missionId)).toBe(partitioned);
        expect(findArchivedMissionDir(`${missionId}-S`)).toBe(shared);
        expect(findArchivedMissionDir(`${missionId}-F`)).toBe(flat);
        expect(findArchivedMissionDir('MSN-NO-SUCH-ARCHIVE')).toBeUndefined();
      } finally {
        cleanup(path.join(archiveRoot(), 'confidential'));
        cleanup(path.join(archiveRoot(), 'public'));
        cleanup(flat);
      }
    });
  });

  it('fails closed when the id is archived under two partitions', () => {
    withExecutionContext('mission_controller', () => {
      const a = path.join(archiveRoot(), 'confidential', 'acme', missionId);
      const b = path.join(archiveRoot(), 'confidential', 'other-co', missionId);
      seed(a);
      seed(b);
      try {
        expect(() => findArchivedMissionDir(missionId)).toThrow(/OWNER_AMBIGUOUS/);
      } finally {
        cleanup(path.join(archiveRoot(), 'confidential'));
      }
    });
  });
});

describe('assertVolatileId', () => {
  it.each(['session-1', 'vision.s_2', 'A'])('accepts session id %j unchanged', (id) => {
    expect(assertVolatileId('session', id)).toBe(id);
  });

  it.each(['', '..', 'a/b', 'a\\b', 'a..b', '-a', 'a-', '.hidden', 'a b', 'x'.repeat(129)])(
    'rejects session id %j instead of normalizing it',
    (id) => {
      expect(() => assertVolatileId('session', id)).toThrow(/invalid session id/);
    }
  );

  it('rejects ids that volatile() would collapse onto another id', () => {
    expect(volatile('session', 'a/b')).toBe(volatile('session', 'a-b'));
    expect(() => assertVolatileId('session', 'a/b')).toThrow(/invalid session id/);
  });

  it('validates mission ids with the mission id rule', () => {
    expect(assertVolatileId('mission', 'MSN-A1')).toBe('MSN-A1');
    expect(() => assertVolatileId('mission', '../MSN')).toThrow(/invalid mission id/);
  });
});

describe('vitest live-state sandbox', () => {
  const sandbox = path.join(rootDir(), VITEST_LIVE_SANDBOX_ROOT);

  it('isolates the same worker pool across separate Vitest runs', () => {
    vi.stubEnv('VITEST_POOL_ID', '1');
    try {
      vi.stubEnv('KYBERION_VITEST_RUN_ID', 'first-run');
      const first = shared('runtime/execution-metrics/public/sample/metrics.jsonl');
      vi.stubEnv('KYBERION_VITEST_RUN_ID', 'second-run');
      const second = shared('runtime/execution-metrics/public/sample/metrics.jsonl');
      expect(first).toContain(path.join(sandbox, 'pool-1-run-first-run'));
      expect(second).toContain(path.join(sandbox, 'pool-1-run-second-run'));
      expect(first).not.toBe(second);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('routes live operational stores into the sandbox under Vitest', () => {
    for (const live of [
      shared('coordination/channels/telegram/outbox/MSG.json'),
      shared('logs/audit/audit-2026-10-06.jsonl'),
      shared('observability/ops-alerts.jsonl'),
      shared('inbox/entries.jsonl'),
      shared('runtime/intent-contract-memory.json'),
      shared('runtime/pipeline-library-runs/confidential/acme/run.jsonl'),
      shared('runtime/audit/chain-key'),
      rootResolve('active/shared/runtime/provider-cache.json'),
      rootResolve('active/shared/runtime/tenant-rate-limit-state.json'),
      rootResolve('active/shared/runtime/agent-supervisor/a2a-secret'),
      shared('runtime/current_mission_focus.json'),
      shared('runtime/external-service-registry.json'),
      shared('runtime/oauth/latest-callback.json'),
      shared('runtime/voice-loopback-receipts/req/req.receipt.json'),
      shared('runtime/background-review/nudge/session.json'),
      resolve('active/shared/runtime/mesh-hub/tenants/t/adapters/p/proposals.jsonl'),
      resolve('active/shared/observability/mesh-hub/tenants/t/adapters/p/events.jsonl'),
      rootResolve('active/shared/runtime/apple-intelligence/module-cache/x.pcm'),
      shared('runtime/history-search/history.sqlite'),
      shared('runtime/usage-ledger/confidential/acme/resource-usage.jsonl'),
      shared('last_response.json'),
      resolve('active/audit/system-ledger.jsonl'),
      rootResolve('active/shared/runtime/peer-messaging/tenants/acme/peers/p/inbox.jsonl'),
    ]) {
      expect(live.startsWith(sandbox)).toBe(true);
    }
    expect(shared('logs/audit/x.jsonl')).toMatch(
      /pool-[\w-]+[\\/]shared[\\/]logs[\\/]audit[\\/]x\.jsonl$/
    );
  });

  it('routes repo-root live stores outside active/ (work/metrics) into the sandbox', () => {
    const metricsDir = resolve('work/metrics');
    expect(metricsDir.startsWith(sandbox)).toBe(true);
    expect(metricsDir).toMatch(/pool-[\w-]+[\\/]repo[\\/]work[\\/]metrics$/);
    expect(rootResolve('work/metrics/resource-usage.jsonl').startsWith(sandbox)).toBe(true);
    expect(vitestLivePath(metricsDir)).toBe(metricsDir);
    expect(resolve('work/other/file.json')).toBe(path.join(rootDir(), 'work/other/file.json'));
  });

  it('leaves other paths alone and never re-maps a sandbox path', () => {
    const tmp = shared('tmp/scratch.json');
    expect(tmp).toBe(path.join(rootDir(), 'active/shared/tmp/scratch.json'));
    expect(shared('observability/ops-alerts.jsonl.bak').startsWith(sandbox)).toBe(false);
    const mapped = shared('inbox/entries.jsonl');
    expect(vitestLivePath(mapped)).toBe(mapped);
  });
});
