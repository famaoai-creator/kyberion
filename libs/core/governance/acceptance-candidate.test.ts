import { describe, expect, it } from 'vitest';
import {
  ACCEPTANCE_CANDIDATE_ACTION,
  ACCEPTANCE_CANDIDATE_RESOLVED_ACTION,
  EMPTY_ACCEPTANCE_CANDIDATE_POLICY,
  detectAcceptanceCandidate,
  pendingAcceptanceCandidate,
  projectAcceptanceCandidates,
  type AcceptanceCandidateAuditEntry,
} from './acceptance-candidate.js';
import { loadAcceptanceCandidatePolicy } from './acceptance-candidate-store.js';

const policy = loadAcceptanceCandidatePolicy();
const detect = (prompt: unknown) => detectAcceptanceCandidate(prompt, policy);

describe('acceptance candidate policy', () => {
  it('loads the shipped policy (schema-valid, not the empty fallback)', () => {
    expect(policy.version).not.toBe('fallback');
    expect(policy.condition_rules.length).toBeGreaterThan(0);
  });

  it('detects nothing with the empty fallback policy', () => {
    expect(detectAcceptanceCandidate('lgtm', EMPTY_ACCEPTANCE_CANDIDATE_POLICY)).toBeNull();
    expect(
      detectAcceptanceCandidate('テストが通ったら完了', EMPTY_ACCEPTANCE_CANDIDATE_POLICY)
    ).toBeNull();
  });
});

describe('detectAcceptanceCandidate — conditions', () => {
  it.each([
    ['テストが通ったら完了', 'テストが通ったら完了'],
    ['ログイン画面が表示できたら完了です。', 'ログイン画面が表示できたら完了です'],
    ['CSVを書き出せれば完了でお願いします', 'CSVを書き出せれば完了でお願いします'],
    ['よろしく。「保存」ボタンが動いたらOK', '「保存」ボタンが動いたらOK'],
    ['完了条件は、管理画面で一覧が見えること', '完了条件は、管理画面で一覧が見えること'],
    ['Done when the export opens in Excel.', 'Done when the export opens in Excel'],
    ['Thanks. It is done when v1.2 builds on Windows', 'It is done when v1.2 builds on Windows'],
    ['ＯＫの基準:\n画面が開いたら完了', '画面が開いたら完了'],
  ])('%s', (prompt, text) => {
    expect(detect(prompt)).toEqual({ kind: 'condition', text });
  });

  it.each([
    ['a question', 'テストが通ったら完了でいいですか？'],
    ['a question (en)', 'Done when the tests pass?'],
    ['a question particle', 'テストが通ったら完了ですか'],
    ['quoted phrase', '「テストが通ったら完了」という書き方について'],
    ['quoted phrase (en)', 'The doc says "done when tests pass" somewhere'],
    ['mid-sentence mention', 'テストが通ったら完了にしたいけど、まだ決めてない'],
    ['mid-sentence mention (en)', 'We should define done when we meet tomorrow'],
    ['a code block', '```\nテストが通ったら完了\n```'],
    ['inline code', 'set `done when` in the config'],
    ['a slash command', '/ky-review done when tests pass'],
    ['injected tag', '<command-name>done when tests pass</command-name>'],
    ['a marker with nothing to frame', 'たら完了'],
    [
      'an ordinary request ("i want … to work" is not a condition)',
      'I want the login page to work',
    ],
  ])('ignores %s', (_label, prompt) => {
    expect(detect(prompt)).toBeNull();
  });

  it('ignores a long prompt even when it ends with a condition', () => {
    const long = `${'背景の説明です。'.repeat(60)}テストが通ったら完了`;
    expect(long.length).toBeGreaterThan(policy.max_condition_prompt_chars);
    expect(detect(long)).toBeNull();
  });

  it('ignores a condition sentence longer than the candidate cap', () => {
    const sentence = `${'あ'.repeat(policy.max_candidate_text_chars)}が動いたら完了`;
    expect(detect(sentence)).toBeNull();
  });

  it('ignores non-strings and empty prompts', () => {
    expect(detect(undefined)).toBeNull();
    expect(detect('')).toBeNull();
    expect(detect('   ')).toBeNull();
  });
});

describe('detectAcceptanceCandidate — verdicts', () => {
  it.each([
    ['LGTM!', 'ok'],
    ['Looks good, ship it', 'ok'],
    ['これで完了です', 'ok'],
    ['完成でＯＫ', 'ok'],
    ['ok with tweaks', 'tweak'],
    ['やり直して', 'redo'],
    ['redo this please', 'redo'],
    ['やり直してください', null],
    ['却下', 'no'],
    ['not acceptable', 'no'],
  ])('%s', (prompt, verdict) => {
    expect(detect(prompt)).toEqual(verdict ? { kind: 'verdict', verdict } : null);
  });

  it.each([
    ['a verdict word inside a request', 'ok, but change the title to Q3'],
    ['a question', 'OK?'],
    ['a quoted verdict', '「OK」'],
    ['a longer prompt', 'no, I meant the other file in the docs folder'],
    ['a merely related word', 'okay so next we look at the billing module'],
    ['a long prompt', `lgtm ${'please continue with the plan '.repeat(3)}`],
    ['a bare acknowledgement', 'OK'],
    ['a polite acknowledgement', 'ＯＫです'],
    ['"okay"', 'okay'],
    ['"great"', 'great'],
    ['"no thanks" (thanks is not stripped)', 'no thanks'],
    ['a bare "no"', 'no'],
    ['"nope"', 'nope'],
    ['"大丈夫"', '大丈夫'],
    ['"大丈夫です"', '大丈夫です'],
    ['"いい"', 'いい'],
    ['"いいです"', 'いいです'],
    ['"LGTM, thanks" (thanks is not stripped)', 'LGTM, thanks'],
  ])('ignores %s', (_label, prompt) => {
    expect(detect(prompt)).toBeNull();
  });
});

describe('verdict phrase normalization', () => {
  it('splits policy phrases the same way as prompts, so punctuation in either side never matters', () => {
    const custom = {
      ...policy,
      verdict_phrases: { ok: ['looks good, ship it'], tweak: [], redo: [], no: [] },
    };
    for (const prompt of ['looks good ship it', 'Looks good, ship it!', 'looks good. ship it'])
      expect(detectAcceptanceCandidate(prompt, custom)).toEqual({ kind: 'verdict', verdict: 'ok' });
    expect(detect('looks good ship it')).toEqual({ kind: 'verdict', verdict: 'ok' });
  });
});

describe('projectAcceptanceCandidates', () => {
  const now = new Date('2026-12-05T10:00:00.000Z');
  const row = (
    id: string,
    at: string,
    extra: Record<string, unknown> = {}
  ): AcceptanceCandidateAuditEntry => ({
    id,
    agentId: 'claude-code',
    timestamp: at,
    action: ACCEPTANCE_CANDIDATE_ACTION,
    metadata: {
      candidate_kind: 'condition',
      text: `t-${id}`,
      host_session: 'S1',
      host: 'claude',
      target_scope: 'session',
      expires_at: new Date(Date.parse(at) + 30 * 60_000).toISOString(),
      ...extra,
    },
  });
  const resolved = (id: string, resolution: string): AcceptanceCandidateAuditEntry => ({
    id: `R-${id}`,
    timestamp: '2026-12-05T09:59:00.000Z',
    action: ACCEPTANCE_CANDIDATE_RESOLVED_ACTION,
    metadata: { candidate_id: id, resolution },
  });

  it('pends only the newest unresolved, unexpired candidate of a host session', () => {
    const entries = [
      row('A', '2026-12-05T09:40:00.000Z'),
      row('B', '2026-12-05T09:50:00.000Z'),
      row('C', '2026-12-05T09:55:00.000Z', { host_session: 'S2' }),
    ];
    const list = projectAcceptanceCandidates(entries, now);
    expect(list.map((c) => [c.id, c.status])).toEqual([
      ['A', 'superseded'],
      ['B', 'pending'],
      ['C', 'pending'],
    ]);
    expect(pendingAcceptanceCandidate(entries, 'S1', now)?.id).toBe('B');
    expect(pendingAcceptanceCandidate(entries, 'S9', now)).toBeNull();
    expect(pendingAcceptanceCandidate(entries, '', now)).toBeNull();
  });

  it('supersedes per kind: a verdict never replaces the condition it answers', () => {
    const entries = [
      row('C', '2026-12-05T09:50:00.000Z'),
      row('V', '2026-12-05T09:55:00.000Z', { candidate_kind: 'verdict', verdict: 'ok' }),
    ];
    expect(projectAcceptanceCandidates(entries, now).map((c) => [c.id, c.status])).toEqual([
      ['C', 'pending'],
      ['V', 'pending'],
    ]);
  });

  it('counts only rows written by the prompt hook (best-effort provenance)', () => {
    const forged = { ...row('F', '2026-12-05T09:50:00.000Z'), agentId: 'agent' };
    const missing = { ...row('M', '2026-12-05T09:51:00.000Z', { host_session: 'S2' }) };
    delete (missing as { agentId?: string }).agentId;
    expect(projectAcceptanceCandidates([forged, missing], now)).toEqual([]);
    const devin = { ...row('D', '2026-12-05T09:52:00.000Z'), agentId: 'devin-cli' };
    expect(projectAcceptanceCandidates([devin], now).map((c) => c.id)).toEqual(['D']);
  });

  it('expires a candidate after its window: silence is not acceptance', () => {
    const entries = [row('A', '2026-12-05T09:00:00.000Z')];
    expect(projectAcceptanceCandidates(entries, now)[0]!.status).toBe('expired');
    expect(pendingAcceptanceCandidate(entries, 'S1', now)).toBeNull();
  });

  it('resolves a candidate once (the first resolution wins)', () => {
    const entries = [
      row('A', '2026-12-05T09:50:00.000Z'),
      resolved('A', 'confirmed'),
      resolved('A', 'rejected'),
    ];
    expect(projectAcceptanceCandidates(entries, now)[0]!.status).toBe('confirmed');
    expect(pendingAcceptanceCandidate(entries, 'S1', now)).toBeNull();
  });

  it('reads the target, withheld text and verdicts; skips tenant-bound and malformed rows', () => {
    const entries: AcceptanceCandidateAuditEntry[] = [
      row('M', '2026-12-05T09:50:00.000Z', {
        text: undefined,
        text_withheld: true,
        target_scope: 'mission',
        mission_id: 'MSN-X',
      }),
      row('V', '2026-12-05T09:51:00.000Z', {
        host_session: 'S3',
        candidate_kind: 'verdict',
        verdict: 'redo',
      }),
      { ...row('T', '2026-12-05T09:52:00.000Z', { host_session: 'S4' }), tenantSlug: 'acme' },
      row('Bad', '2026-12-05T09:53:00.000Z', { host_session: 'S5', candidate_kind: 'verdict' }),
    ];
    const list = projectAcceptanceCandidates(entries, now);
    expect(list.map((c) => c.id)).toEqual(['M', 'V']);
    expect(list[0]).toMatchObject({
      text: null,
      text_withheld: true,
      target: { scope: 'mission', mission_id: 'MSN-X' },
    });
    expect(list[1]).toMatchObject({ kind: 'verdict', verdict: 'redo', text: null });
  });
});
