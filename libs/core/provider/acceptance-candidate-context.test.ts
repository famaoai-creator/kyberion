import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The real context reader over mocked stores: mission list/state, the mission
// roots, the audit chain and the tenant binding.
const store = vi.hoisted(() => ({
  entries: [] as Array<Record<string, unknown>>,
  missions: [] as Array<{ id: string; root: string; state: Record<string, unknown> | null }>,
}));
vi.mock('../governance/audit-chain.js', () => ({
  auditChain: {
    record: (input: Record<string, unknown>) => {
      const entry = {
        ...input,
        id: `AUD-${store.entries.length + 1}`,
        timestamp: new Date().toISOString(),
      };
      store.entries.push(entry);
      return entry;
    },
    loadSince: () => store.entries,
  },
}));
vi.mock('../mission/mission-state.js', async () => {
  const { pathResolver } = await import('../path-resolver.js');
  return {
    listMissionsInSearchDirs: () =>
      store.missions.map((m) => ({
        missionId: m.id,
        missionPath: path.join(pathResolver.rootDir(), m.root, m.id),
      })),
    loadState: (id: string) => store.missions.find((m) => m.id === id)?.state ?? null,
  };
});
vi.mock('../mission/mission-management-config.js', () => ({
  loadMissionManagementConfig: () => ({
    directories: {
      public: 'active/missions/public',
      confidential: 'active/missions/confidential',
      personal: 'knowledge/personal/missions',
      archive: 'active/archive/missions',
    },
  }),
}));
vi.mock('../foundation/project-scope-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../foundation/project-scope-env.js')>()),
  resolveProjectScope: () => ({}),
  isBoundTenantInvalid: () => false,
}));
vi.mock('../foundation/execution-scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../foundation/execution-scope.js')>()),
  currentExecutionScope: () => undefined,
}));

import {
  captureAcceptanceCandidate,
  readAcceptanceCandidateContext,
} from './acceptance-candidate-capture.js';
import { loadAcceptanceCandidatePolicy } from '../governance/acceptance-candidate-store.js';

const policy = loadAcceptanceCandidatePolicy();
const input = { hostSession: 'S1', host: 'claude', agentId: 'claude-code' };
const capture = (prompt: string) =>
  captureAcceptanceCandidate({ ...input, prompt }, { policy: () => policy });

const recent = () => new Date(Date.now() - 60_000).toISOString();
const mission = (
  id: string,
  status: string,
  extra: Record<string, unknown> = {},
  root = 'active/missions/public'
) => ({
  id,
  root,
  state: {
    mission_id: id,
    status,
    tier: root.includes('public') ? 'public' : 'confidential',
    outcome_contract: { verification_method: 'human_acceptance', success_criteria: ['c'] },
    history: [{ ts: recent(), event: 'VERIFY' }],
    ...extra,
  },
});

beforeEach(() => {
  store.entries = [];
  store.missions = [];
  vi.stubEnv('KYBERION_TIER', '');
});

describe('readAcceptanceCandidateContext (real reader)', () => {
  it('targets a validating mission with human_acceptance for a verdict, ahead of the session', () => {
    store.missions = [mission('MSN-D', 'validating'), mission('MSN-A', 'active')];
    const context = readAcceptanceCandidateContext('S1');
    expect(context).toMatchObject({
      target: { scope: 'mission', mission_id: 'MSN-A' },
      verdictTarget: { scope: 'mission', mission_id: 'MSN-D' },
      storeText: true,
      candidatePending: false,
    });
    expect(capture('これで完了です')).toBe('AUD-1');
    expect(store.entries[0]!.metadata).toMatchObject({
      candidate_kind: 'verdict',
      verdict: 'ok',
      target_scope: 'mission',
      mission_id: 'MSN-D',
    });
  });

  it('captures no verdict for a mission already judged, or with several waiting', () => {
    store.missions = [
      mission('MSN-D', 'completed', {
        acceptance_verdicts: [{ verdict: 'accepted', source: 'human', at: recent() }],
      }),
    ];
    expect(readAcceptanceCandidateContext('S1').verdictTarget).toBeNull();
    expect(capture('これで完了です')).toBeNull();
    store.missions = [mission('MSN-D', 'validating'), mission('MSN-E', 'distilling')];
    expect(readAcceptanceCandidateContext('S1').verdictTarget).toBeNull();
    expect(capture('やり直して')).toBeNull();
    expect(store.entries).toHaveLength(0);
  });

  it('keeps no text while an in-progress (validating) mission is not public', () => {
    store.missions = [mission('MSN-C', 'validating', {}, 'active/missions/confidential')];
    expect(readAcceptanceCandidateContext('S1').storeText).toBe(false);
    capture('管理画面で一覧が見えたら完了');
    expect(store.entries[0]!.metadata).toMatchObject({ text_withheld: true });
    expect(store.entries[0]!.metadata).not.toHaveProperty('text');
  });

  it('targets the session for a verdict after a session condition, unless a session candidate is pending', () => {
    store.entries.push({
      id: 'AUD-S',
      timestamp: recent(),
      action: 'session.acceptance_condition',
      metadata: { host_session: 'S1', condition: 'c' },
    });
    expect(readAcceptanceCandidateContext('S1').verdictTarget).toEqual({ scope: 'session' });
    expect(readAcceptanceCandidateContext('S2').verdictTarget).toBeNull();
    // A condition candidate for the session waits: "これで完了" answers it, no verdict.
    expect(capture('CSVが開けたら完了')).toBe('AUD-2');
    expect(readAcceptanceCandidateContext('S1').candidatePending).toBe(true);
    expect(capture('これで完了')).toBeNull();
    expect(store.entries).toHaveLength(2);
  });
});
