import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => ({ entries: [] as Array<Record<string, unknown>> }));
vi.mock('../governance/audit-chain.js', () => ({
  auditChain: {
    record: (input: Record<string, unknown>) => {
      const entry = {
        ...input,
        id: `AUD-${recorded.entries.length + 1}`,
        timestamp: new Date().toISOString(),
      };
      recorded.entries.push(entry);
      return entry;
    },
    loadSince: () => recorded.entries,
  },
}));

import { captureAcceptanceCandidate } from './acceptance-candidate-capture.js';
import { pendingAcceptanceCandidate } from '../governance/acceptance-candidate.js';
import {
  findAcceptanceCandidate,
  loadAcceptanceCandidatePolicy,
} from '../governance/acceptance-candidate-store.js';

const policy = loadAcceptanceCandidatePolicy();
const base = { hostSession: 'S1', host: 'claude', agentId: 'claude-code' };
const publicMission = () => ({
  target: { scope: 'mission' as const, mission_id: 'MSN-PUB' },
  storeText: true,
  verdictTarget: { scope: 'mission' as const, mission_id: 'MSN-PUB' },
  candidatePending: false,
});

beforeEach(() => {
  recorded.entries = [];
});

describe('captureAcceptanceCandidate', () => {
  it('records only the candidate text — never the prompt — as unconfirmed and relayed', () => {
    const prompt = '前置きの説明です。管理画面で一覧が見えたら完了';
    const id = captureAcceptanceCandidate(
      { ...base, prompt },
      { policy: () => policy, context: publicMission, metadata: { stamp: 1 } }
    );
    expect(id).toBe('AUD-1');
    const meta = recorded.entries[0]!.metadata;
    expect(recorded.entries[0]!.action).toBe('acceptance_candidate');
    expect(meta).toMatchObject({
      candidate_kind: 'condition',
      text: '管理画面で一覧が見えたら完了',
      text_withheld: false,
      host_session: 'S1',
      target_scope: 'mission',
      mission_id: 'MSN-PUB',
      status: 'unconfirmed',
      decided_by: 'relayed',
      stamp: 1,
    });
    expect(JSON.stringify(recorded.entries[0])).not.toContain('前置き');
    expect(findAcceptanceCandidate('AUD-1')).toMatchObject({ status: 'pending' });
  });

  it('stores no text when the target is not public (kind and target only)', () => {
    captureAcceptanceCandidate(
      { ...base, prompt: '請求書が出力できたら完了' },
      {
        policy: () => policy,
        context: () => ({
          target: { scope: 'mission', mission_id: 'MSN-CONF' },
          storeText: false,
          verdictTarget: null,
          candidatePending: false,
        }),
      }
    );
    const entry = recorded.entries[0]!;
    expect(entry.metadata).toMatchObject({
      candidate_kind: 'condition',
      text_withheld: true,
      mission_id: 'MSN-CONF',
    });
    expect(entry.metadata).not.toHaveProperty('text');
    expect(JSON.stringify(entry)).not.toContain('請求書');
  });

  it('records a verdict with its word and a session target when the session awaits one', () => {
    captureAcceptanceCandidate(
      { ...base, prompt: 'やり直して' },
      {
        policy: () => policy,
        context: () => ({
          target: { scope: 'session' },
          storeText: true,
          verdictTarget: { scope: 'session' },
          candidatePending: false,
        }),
      }
    );
    expect(recorded.entries[0]!.metadata).toMatchObject({
      candidate_kind: 'verdict',
      verdict: 'redo',
      target_scope: 'session',
    });
    expect(recorded.entries[0]!.metadata).not.toHaveProperty('mission_id');
  });

  it('captures no verdict when nothing waits for one', () => {
    expect(
      captureAcceptanceCandidate(
        { ...base, prompt: 'やり直して' },
        { policy: () => policy, context: () => ({ ...publicMission(), verdictTarget: null }) }
      )
    ).toBeNull();
    expect(recorded.entries).toHaveLength(0);
  });

  it('keeps the condition confirmable when the person answers the question with OK (M1)', () => {
    // The real pending computation over what the hook recorded so far.
    const context = (hostSession: string) => ({
      ...publicMission(),
      candidatePending:
        pendingAcceptanceCandidate(recorded.entries as never, hostSession, new Date()) !== null,
    });
    const deps = { policy: () => policy, context, metadata: {} };
    const conditionId = captureAcceptanceCandidate(
      { ...base, prompt: '管理画面で一覧が見えたら完了' },
      deps
    );
    expect(conditionId).toBe('AUD-1');
    expect(captureAcceptanceCandidate({ ...base, prompt: 'LGTM' }, deps)).toBeNull();
    expect(captureAcceptanceCandidate({ ...base, prompt: 'これで完了です' }, deps)).toBeNull();
    expect(recorded.entries).toHaveLength(1);
    expect(findAcceptanceCandidate('AUD-1')).toMatchObject({
      kind: 'condition',
      status: 'pending',
    });
  });

  it('records nothing for an ordinary prompt or without a host session', () => {
    expect(
      captureAcceptanceCandidate(
        { ...base, prompt: 'Refactor the parser please' },
        { policy: () => policy, context: publicMission }
      )
    ).toBeNull();
    expect(
      captureAcceptanceCandidate(
        { ...base, hostSession: '', prompt: 'LGTM' },
        { policy: () => policy, context: publicMission }
      )
    ).toBeNull();
    expect(recorded.entries).toHaveLength(0);
  });

  it('never throws: a failing policy, context or audit write leaves the prompt alone', () => {
    const boom = () => {
      throw new Error('boom');
    };
    expect(captureAcceptanceCandidate({ ...base, prompt: 'LGTM' }, { policy: boom })).toBeNull();
    expect(
      captureAcceptanceCandidate(
        { ...base, prompt: 'LGTM' },
        { policy: () => policy, context: boom }
      )
    ).toBeNull();
    expect(
      captureAcceptanceCandidate(
        { ...base, prompt: 'LGTM' },
        { policy: () => policy, context: publicMission, record: boom as never }
      )
    ).toBeNull();
  });
});
